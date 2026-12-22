import { randomUUID } from 'node:crypto'
import type { ConflictAnswer, GroupChoice, MediaRow, Operation, Plan, PlanRemoval, SeriesDetails } from '../shared/model.ts'
import type { FileInfo, Workspace } from '../filesystem/workspace.ts'
import { joinRelative, sameFile } from '../filesystem/workspace.ts'
import { pathFits } from '../filesystem/folder-path.ts'
import { keyFor, parseFilename, videoExtension } from './filename.ts'
import { choiceForRow, indexEpisodes, matchEpisodes, nameDestination } from './episode-match.ts'
import type { EpisodeIndex } from './episode-match.ts'
import { libraryLookups, nameEpisodes } from './naming.ts'
import type { LibraryLookup } from './naming.ts'

export interface PlanOptions {
    /** Reports checked files, at most every 80 ms and once at the end. */
    onProgress?: (done: number, total: number) => void
    /** Files checked at the same time on the workspace. */
    concurrency?: number
    signal?: AbortSignal
}

interface PendingCheck {
    operation: Operation
    row: MediaRow
    identity: SeriesDetails['identity']
    /** Folders where a copy of the same media may already sit, the destination folder first. */
    lookups: LibraryLookup[]
    destinationKey: string
}

/** The volume part of a local file id (`device:inode`), or null when it is unknown (SFTP, some filesystems). */
function deviceOf(info: FileInfo | null, remote: boolean): string | null {
    if (remote || !info?.id) return null
    const separator = info.id.indexOf(':')
    return separator > 0 ? info.id.slice(0, separator) : null
}

export async function makePlan(
    workspace: Workspace, rows: MediaRow[], choices: GroupChoice[], omitted: string[],
    getDetails: (choice: GroupChoice) => Promise<SeriesDetails>, options: PlanOptions = {},
): Promise<Plan> {
    // Verified folders and listings are reused for this plan only; execution checks everything again.
    const view = workspace.snapshot()
    const excluded: Plan['excluded'] = []
    const operations: Operation[] = []
    const skipped = new Set(omitted)
    const matches = new Map<string, { choice: GroupChoice; details: SeriesDetails; index: EpisodeIndex }>()
    const chosenGroups = new Map(choices.map(choice => [choice.group, choice]))
    const byDestination = new Map<string, Operation>()
    const byMedia = new Map<string, Operation>()
    const failedDetails = new Map<string, string>()
    const checks: PendingCheck[] = []
    // The library goes into the destination folder of the analysis; without one, into the workspace itself.
    const library = workspace.library
    const libraryDevice = deviceOf(await view.inspect(library).catch(() => null), workspace.remote)
    for (const row of rows) {
        options.signal?.throwIfAborted()
        const choice = choiceForRow(chosenGroups, row)
        if (row.ignored || skipped.has(row.path) || !choice) {
            excluded.push({ path: row.path, reason: row.ignored || skipped.has(row.path) ? 'SKIPPED' : 'TMDB_UNASSIGNED' })
            continue
        }
        const matchKey = JSON.stringify([choice.identity.kind, choice.identity.id, choice.order, choice.episodeGroup])
        const failure = failedDetails.get(matchKey)
        if (failure) {
            excluded.push({ path: row.path, reason: failure })
            continue
        }
        let match = matches.get(matchKey)
        if (!match) {
            let details: SeriesDetails
            try { details = await getDetails(choice) } catch (error) {
                if (error instanceof Error && error.name === 'AbortError') throw error
                // One series failing at TMDB must not cost the other groups their plan.
                const reason = error instanceof Error && /^(?:TMDB|JANUS)_[A-Z\d_]+$/u.test(error.message) ? error.message : 'TMDB_DETAILS_FAILED'
                failedDetails.set(matchKey, reason)
                excluded.push({ path: row.path, reason })
                continue
            }
            match = { choice, details, index: indexEpisodes(details.episodes) }
            matches.set(matchKey, match)
        }
        const { identity } = match.details
        if (identity.kind === 'series' && match.details.orderUnavailable) {
            excluded.push({ path: row.path, reason: 'EPISODE_ORDER_UNAVAILABLE' })
            continue
        }
        const episodes = identity.kind === 'series' ? matchEpisodes(row, match.choice, match.index) : []
        if (identity.kind === 'series' && !episodes.length) {
            excluded.push({ path: row.path, reason: 'EPISODE_UNASSIGNED' })
            continue
        }
        const fits = (target: string) => pathFits(view.absolute(joinRelative(library, target)), view.remote)
        const destination = joinRelative(library, nameDestination(identity, episodes, row.extension, match.choice.order, fits))
        // A file already under its full name stays, even where a new name would be shortened.
        if (row.path === destination || row.path === joinRelative(library, nameDestination(identity, episodes, row.extension, match.choice.order))) {
            excluded.push({ path: row.path, reason: 'ALREADY_SORTED' })
            continue
        }
        const operation: Operation = { source: row.path, destination, size: row.size, modified: row.modified, fileId: row.fileId, issue: null }
        const still = episodes[0]?.still
        if (still) operation.still = still
        operations.push(operation)
        const destinationKey = destination.normalize('NFC').toLowerCase()
        const previousDestination = byDestination.get(destinationKey)
        byDestination.set(destinationKey, operation)
        // A duplicate holds the very same episodes. S01E02E03 and S01E02 only overlap: removing either would lose an episode.
        const mediaKey = identity.kind === 'movie' ? `movie:${identity.id}`
            : `series:${identity.id}:` + [...new Set(episodes.map(episode => episode.id))].sort((a, b) => a - b).join(',')
        const previousMedia = byMedia.get(mediaKey)
        byMedia.set(mediaKey, operation)
        // One question per duplicate, carried by the extra copy; the first copy stays a plain move.
        if (previousDestination) {
            operation.issue = 'DUPLICATE_DESTINATION'
            operation.competingPath = previousDestination.source
        } else if (previousMedia) {
            operation.issue = 'DUPLICATE_MEDIA'
            operation.competingPath = previousMedia.source
        }
        // Episodes that do not follow each other cannot share one name: only the first is named, and the user reviews the file.
        if (identity.kind === 'series' && !nameEpisodes(episodes, match.choice.order).contiguous) {
            operation.issue = 'EPISODES_NOT_CONTIGUOUS'
            delete operation.competingPath
        }
        if (!pathFits(view.absolute(destination), view.remote)) {
            operation.issue = 'PATH_TOO_LONG'
            continue
        }
        const lookups = libraryLookups(identity, episodes, match.choice.order, library)
        checks.push({ operation, row, identity, lookups, destinationKey })
    }
    // Each check only changes its own operation, so they can overlap without changing the result.
    const listings = new Map<string, Promise<string[]>>()
    const filesIn = (directory: string) => {
        let known = listings.get(directory)
        if (!known) {
            known = view.inspect(directory).then(info => info
                ? view.list(directory).then(entries => entries.filter(item => item.type === 'file').map(item => item.name))
                : [])
            listings.set(directory, known)
        }
        return known
    }
    const concurrency = Math.max(1, options.concurrency ?? 16)
    // Read the folders first, side by side: rows of one folder would otherwise all wait for the same round trip.
    const folders = new Set(checks.flatMap(({ operation, lookups }) => [parentOf(operation.source), parentOf(operation.destination), ...lookups.map(item => item.directory)]))
    await eachConcurrently([...folders], concurrency, async folder => {
        options.signal?.throwIfAborted()
        await view.inspect(folder).then(info => info?.type === 'folder' ? view.list(folder) : null).catch(() => null)
    })
    let done = 0
    let lastUpdate = 0
    await eachConcurrently(checks, concurrency, async check => {
        options.signal?.throwIfAborted()
        await checkOnDisk(view, check, filesIn, libraryDevice)
        done++
        const now = performance.now()
        if (options.onProgress && now - lastUpdate >= 80) {
            lastUpdate = now
            options.onProgress(done, checks.length)
        }
    })
    options.onProgress?.(checks.length, checks.length)
    return { id: randomUUID(), operations: await addFolderCleanup(view, withAnswers(operations)), excluded }
}

async function checkOnDisk(
    workspace: Workspace, check: PendingCheck, filesIn: (directory: string) => Promise<string[]>, libraryDevice: string | null,
): Promise<void> {
    const { operation, row, identity, lookups, destinationKey } = check
    const destination = operation.destination
    try {
        if (!workspace.within(row.path) || !workspace.within(destination)) {
            operation.issue = 'OUTSIDE_SELECTION'
            return
        }
        if (await unsupportedTwin(workspace, destination)) {
            // Sorting next to it would create a second folder for the same show: the user renames the folder first.
            operation.issue = 'FOLDER_NAME_UNSUPPORTED'
            return
        }
        const [sourceInfo, destinationInfo] = await Promise.all([workspace.inspect(row.path), workspace.inspect(destination)])
        const sourceDevice = deviceOf(sourceInfo, workspace.remote)
        if (!sameFile(sourceInfo, operation)) operation.issue = 'SOURCE_CHANGED'
        // Moving to another disk would be a copy: the step is refused, and the user leaves it out or picks another destination.
        else if (libraryDevice && sourceDevice && sourceDevice !== libraryDevice) operation.issue = 'CROSS_VOLUME'
        else if (destinationInfo && sameEntry(workspace, row.path, sourceInfo, destination, destinationInfo)) {
            // Only the case of the name changes: a plain rename of the same file.
        } else if (destinationInfo) {
            if (destinationInfo.type !== 'file') operation.issue = 'UNSAFE_PATH'
            else if (!operation.issue) {
                operation.issue = 'DESTINATION_FILE_EXISTS'
                operation.competingPath = destination
            }
        }
        else {
            // The target folder, then the layouts of earlier versions: a library sorted before never gets a second copy.
            const target = destination.split('/').slice(0, -1).join('/')
            for (const lookup of lookups) {
                const directory = lookup.directory
                const names = directory === target ? await filesIn(directory) : await filesIn(directory).catch(() => [])
                const competingName = names.find(name => {
                    if (!videoExtension.test(name)) return false
                    const existing = joinRelative(directory, name)
                    if (workspace.pathKey(existing) === workspace.pathKey(row.path)) return false
                    if (existing.normalize('NFC').toLowerCase() === destinationKey) return true
                    const parsed = parseFilename(name)
                    if (keyFor(parsed.title) !== keyFor(identity.title)) return false
                    // A year in the name tells two series of the same title apart; names of earlier versions have none.
                    if (identity.kind === 'movie') return parsed.kind === 'movie' && parsed.year === identity.year
                    if (parsed.year !== null && identity.year !== null && parsed.year !== identity.year) return false
                    return parsed.season === lookup.season && sameNumbers(parsed.episodes, lookup.numbers)
                })
                if (competingName) {
                    if (!operation.issue) {
                        operation.issue = 'MEDIA_ALREADY_IN_LIBRARY'
                        operation.competingPath = joinRelative(directory, competingName)
                    }
                    break
                }
            }
        }
    } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') throw error
        operation.issue = 'UNSAFE_PATH'
    }
}

/**
 * Whether a folder on the way to `destination` exists under a spelling this system cannot open safely, such as
 * "Show S.H.I.E.L.D." on Windows, which drops the trailing dot: the destination would then be a second folder beside it.
 */
async function unsupportedTwin(workspace: Workspace, destination: string): Promise<boolean> {
    const segments = destination.split('/').slice(0, -1)
    const key = (value: string) => value.normalize('NFC').toLowerCase()
    // Folders above the destination folder are not part of the library: they are not read.
    const start = workspace.library ? workspace.library.split('/').length : 0
    for (let index = start; index < segments.length; index++) {
        const parent = segments.slice(0, index).join('/')
        const listing = await workspace.listing(parent).catch(() => null)
        if (!listing) return false
        const wanted = key(segments[index]!)
        if (listing.skipped.some(path => {
            const name = path.split('/').at(-1)!
            return name !== segments[index] && key(name.replace(/[. ]+$/u, '')) === wanted
        })) return true
        if (!listing.entries.some(entry => entry.type === 'folder' && key(entry.name) === wanted)) return false
    }
    return false
}

/** Whether a file named with `numbers` holds exactly the `wanted` episodes, all of them and no other. */
function sameNumbers(numbers: readonly number[], wanted: readonly number[]): boolean {
    const found = new Set(numbers)
    const expected = new Set(wanted)
    return expected.size === found.size && [...expected].every(number => found.has(number))
}

/** Runs the task for every item with at most `limit` running at once; the first failure stops the rest. */
async function eachConcurrently<T>(items: readonly T[], limit: number, task: (item: T) => Promise<void>): Promise<void> {
    let next = 0
    let failed = false
    const worker = async () => {
        while (!failed && next < items.length) {
            const item = items[next++]!
            try { await task(item) } catch (error) { failed = true; throw error }
        }
    }
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
}

function sameEntry(workspace: Workspace, source: string, sourceInfo: FileInfo | null, destination: string, destinationInfo: FileInfo): boolean {
    return workspace.pathKey(source) === workspace.pathKey(destination) && sourceInfo?.type === 'file' && destinationInfo.type === 'file'
        && sourceInfo.id !== null && sourceInfo.id === destinationInfo.id
}

const duplicateAnswers: ConflictAnswer[] = ['keep', 'delete', 'ignore']

/** Every duplicate question offers the same three answers; anything else has none. */
function withAnswers(operations: Operation[]): Operation[] {
    for (const operation of operations) {
        if (operation.issue && duplicateConflicts.has(operation.issue) && operation.competingPath) operation.answers = [...duplicateAnswers]
        else delete operation.answers
    }
    return operations
}

const duplicateConflicts = new Set(['DUPLICATE_DESTINATION', 'DUPLICATE_MEDIA', 'MEDIA_ALREADY_IN_LIBRARY', 'DESTINATION_FILE_EXISTS'])

/**
 * How a copy the user sets aside leaves the folder of `workspace`: to the system trash locally, deleted on an SFTP
 * server, and moved to `.episort-backups` beside the library on a network share, where Windows has no recycle bin
 * (the shell would delete it for good). A backup is restorable from History like any move.
 */
export function removalOf(workspace: Pick<Workspace, 'remote' | 'network'>): PlanRemoval {
    return workspace.remote ? 'delete' : workspace.network ? 'backup' : 'trash'
}

/**
 * Applies the user's answer to one duplicate question.
 * keep: this copy is sorted; the other copy is removed (see removalOf), or moved to a backup folder when it already
 * sits at the destination. delete: this copy is removed. ignore: this copy is left in place.
 * 'replace' is the former name of keep. Removals run before every move so the copy they rely on is still there.
 * `how`: true for the trash, false to delete (older callers), or the PlanRemoval itself.
 */
export async function resolveConflict(
    workspace: Workspace, plan: Plan, source: string, resolution: ConflictAnswer, how: boolean | PlanRemoval,
): Promise<Plan> {
    const operation = plan.operations.find(item => item.source === source && item.action !== 'remove-folder' && item.action !== 'rename-folder')
    const answer = resolution === 'replace' ? 'keep' : resolution
    if (!operation?.issue || !duplicateConflicts.has(operation.issue) || !operation.competingPath
        || !duplicateAnswers.includes(answer)) throw new Error('PLAN_BLOCKED')
    const id = randomUUID()
    const operations = plan.operations.filter(item => item.action !== 'remove-folder' && item.action !== 'rename-folder').map(item => ({ ...item }))
    const copy = operations.find(item => item.source === source)!
    const competingPath = operation.competingPath
    const competing = operations.find(item => item.source === competingPath && !item.action)
    const excluded = [...plan.excluded]
    const removal: PlanRemoval = how === true ? 'trash' : how === false ? 'delete' : how
    // Backups stay in the destination folder, beside the library, under the path the copy had there.
    const library = workspace.library
    const backupOf = (relative: string) => {
        const inside = library && relative.startsWith(library + '/') ? relative.slice(library.length + 1) : relative
        const backup = joinRelative(library, `.episort-backups/${id}/${inside}`)
        if (!pathFits(workspace.absolute(backup), workspace.remote)) throw new Error('PATH_TOO_LONG')
        return backup
    }
    /** The step that sets `relative` aside: a removal, or a move into the backups on a share. */
    const setAside = (relative: string) => removal === 'backup'
        ? { action: 'backup' as const, destination: backupOf(relative) }
        : { action: removal, destination: '' }
    /** Asks `item` about `other`, the copy it now competes with. */
    const askAbout = (item: Operation, other: string) => {
        const rival = operations.find(entry => entry.source === other && !entry.action)
        item.competingPath = other
        item.issue = rival ? workspace.pathKey(rival.destination) === workspace.pathKey(item.destination) ? 'DUPLICATE_DESTINATION' : 'DUPLICATE_MEDIA'
            : workspace.pathKey(other) === workspace.pathKey(item.destination) ? 'DESTINATION_FILE_EXISTS'
                : excluded.some(entry => entry.path === other && entry.reason === 'SKIPPED') ? 'DUPLICATE_MEDIA' : 'MEDIA_ALREADY_IN_LIBRARY'
    }
    /**
     * `gone` leaves the comparison and `survivor` stays: open questions about `gone` are now about `survivor`, and the
     * removals that relied on `gone` rely on `survivor`. Otherwise a copy is removed twice, or relies on a removed one.
     */
    const succeed = (gone: string, survivor: string) => {
        for (const item of operations) {
            if (item.source === gone || item.competingPath !== gone) continue
            if (item.source === survivor) {
                if (item.issue && duplicateConflicts.has(item.issue)) item.issue = null
                delete item.competingPath
            } else if (item.action) item.competingPath = survivor
            else if (item.issue && duplicateConflicts.has(item.issue)) askAbout(item, survivor)
        }
    }
    const [own, other] = await Promise.all([workspace.inspect(source), workspace.inspect(competingPath)])
    // Removing a copy needs another, distinct copy. Two spellings or links of one file are never duplicates.
    if (answer !== 'ignore' && (other?.type !== 'file' || own?.type !== 'file' || workspace.pathKey(source) === workspace.pathKey(competingPath)
        || (own.id !== null && own.id === other.id))) throw new Error('FILE_CONFLICT')
    if (answer === 'ignore') {
        operations.splice(operations.indexOf(copy), 1)
        excluded.push({ path: source, reason: 'SKIPPED' })
        succeed(source, competingPath)
    } else if (answer === 'delete') {
        Object.assign(copy, { ...setAside(copy.source), issue: null })
        succeed(source, competingPath)
    } else if (operation.issue === 'DESTINATION_FILE_EXISTS') {
        if (competing) throw new Error('FILE_CONFLICT')
        const backup = backupOf(copy.destination)
        operations.splice(operations.indexOf(copy), 0, {
            source: competingPath, destination: backup, action: 'backup', size: other!.size, modified: other!.modified,
            fileId: other!.id, issue: null,
        })
        copy.issue = null
        delete copy.competingPath
        succeed(competingPath, source)
    } else {
        // The other copy may itself have an open question, against a copy already in the library: this copy takes it over.
        const inherited = competing?.issue && duplicateConflicts.has(competing.issue) && competing.competingPath !== source ? competing.competingPath : undefined
        const aside = setAside(competingPath)
        if (competing) {
            Object.assign(competing, { ...aside, issue: null, competingPath: source })
        } else {
            operations.push({
                source: competingPath, ...aside, size: other!.size, modified: other!.modified,
                fileId: other!.id, issue: null, competingPath: source,
            })
        }
        copy.issue = null
        delete copy.competingPath
        // Other copies of the same media now compare against the copy that is kept.
        succeed(competingPath, source)
        if (inherited) askAbout(copy, inherited)
        const destination = await workspace.inspect(copy.destination)
        // A copy set aside, by a removal or a backup, frees the destination.
        if (destination && !operations.some(item => item.action && workspace.pathKey(item.source) === workspace.pathKey(copy.destination))) {
            copy.issue = destination.type === 'file' ? 'DESTINATION_FILE_EXISTS' : 'UNSAFE_PATH'
            if (destination.type === 'file') copy.competingPath = copy.destination
        }
    }
    const destinations = new Map<string, Operation>()
    for (const entry of operations) {
        if (!entry.destination) continue
        const key = entry.destination.normalize('NFC').toLowerCase()
        const previous = destinations.get(key)
        if (previous && !entry.issue) {
            entry.issue = 'DUPLICATE_DESTINATION'
            entry.competingPath = previous.source
        }
        if (!previous) destinations.set(key, entry)
    }
    // Copies set aside (removed, or backed up on a share) go first, so they free their place before any move.
    const asideFirst = (item: Operation) => item.action === 'trash' || item.action === 'delete' || (item.action === 'backup' && !!item.competingPath)
    const ordered = [...operations.filter(asideFirst), ...operations.filter(item => !asideFirst(item))]
    return { id, operations: await addFolderCleanup(workspace.snapshot(), withAnswers(ordered)), excluded }
}

function parentOf(relative: string): string {
    const separator = relative.lastIndexOf('/')
    return separator < 0 ? '' : relative.slice(0, separator)
}

async function addFolderCleanup(workspace: Workspace, operations: Operation[]): Promise<Operation[]> {
    if (operations.some(operation => operation.issue)) return operations
    const media = operations.filter(operation => !operation.action || operation.action === 'trash' || operation.action === 'delete')
    const removed = new Set(media.map(operation => operation.source))
    const retained = operations.map(operation => operation.destination).filter(Boolean)
    const candidates = [...new Set(media.map(operation => parentOf(operation.source)))].filter(Boolean)
        .sort((a, b) => b.split('/').length - a.split('/').length || a.localeCompare(b))
    const folders: Operation[] = []
    const renamed = new Set<string>()
    const key = (value: string) => workspace.pathKey(value)
    // Every destination and each folder above it: those folders must stay.
    const kept = new Set<string>()
    for (const path of retained) {
        for (let current = key(path); !kept.has(current); current = parentOf(current)) {
            kept.add(current)
            if (!current.includes('/')) break
        }
    }
    // Only selected folders are cleaned up, and never the destination folder nor a folder above it.
    const protectedPath = (source: string) => !source || kept.has(key(source)) || workspace.holdsLibrary(source)
        || !workspace.folderStepAllowed({ action: 'remove-folder', source, destination: '' })
    async function removeEmpty(source: string): Promise<boolean> {
        if (protectedPath(source) || removed.has(source)) return false
        const info = await workspace.inspect(source)
        if (info?.type !== 'folder' || (await workspace.folderContents(source, removed)).length) return false
        removed.add(source)
        folders.push({ source, destination: '', action: 'remove-folder', children: [], issue: null, size: 0, modified: info.modified, fileId: info.id })
        return true
    }
    for (const source of candidates) {
        if (protectedPath(source) || removed.has(source)) continue
        try {
            if (await removeEmpty(source)) {
                for (let parent = parentOf(source); parent && await removeEmpty(parent); parent = parentOf(parent)) {
                    // Walk upward while each parent becomes empty.
                }
                continue
            }
            const parent = parentOf(source)
            if (protectedPath(parent) || renamed.has(parent) || removed.has(parent)) continue
            const name = parent.split('/').at(-1)!
            if (name.startsWith('[TRI]')) continue
            const destination = joinRelative(parentOf(parent), '[TRI]' + name)
            if (!workspace.folderStepAllowed({ action: 'rename-folder', source: parent, destination })) continue
            const info = await workspace.inspect(parent)
            if (info?.type !== 'folder' || await workspace.inspect(destination)) continue
            const children = await workspace.folderContents(parent, removed)
            if (!children.length) continue
            if ([destination, ...children.map(child => joinRelative(destination, child))].some(path => !pathFits(workspace.absolute(path), workspace.remote))) continue
            renamed.add(parent)
            folders.push({ source: parent, destination, action: 'rename-folder', children, issue: null, size: 0, modified: info.modified, fileId: info.id })
        } catch {
            // Unreadable folders stay outside the cleanup part of the plan.
        }
    }
    const removals = folders.filter(operation => operation.action === 'remove-folder')
    const renames = folders.filter(operation => operation.action === 'rename-folder').filter(operation =>
        !folders.some(other => other !== operation && other.action === 'rename-folder' && operation.source.startsWith(other.source + '/')),
    )
    // Keep tree snapshots current after discovering additional empty siblings.
    const safeRenames: Operation[] = []
    for (const rename of renames) {
        if (removed.has(rename.source)) continue
        try {
            rename.children = await workspace.folderContents(rename.source, removed)
            safeRenames.push(rename)
        } catch { /* Leave a folder alone when its exact contents cannot be checked. */ }
    }
    return [...operations, ...removals, ...safeRenames]
}
