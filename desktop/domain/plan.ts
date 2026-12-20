import { randomUUID } from 'node:crypto'
import type { Episode, GroupChoice, MediaRow, Operation, Plan, SeriesDetails } from '../shared/model.ts'
import type { Workspace } from '../filesystem/workspace.ts'
import { joinRelative, sameFile } from '../filesystem/workspace.ts'
import { keyFor, parseFilename, videoExtension } from './filename.ts'

export function sanitizeComponent(raw: string): string {
    const value = raw.normalize('NFD').replace(/\p{M}+/gu, '').replace(/[:/\\]/gu, ' ')
        .replace(/[<>"|?*\u0000-\u001f]/gu, '').replace(/\s+/gu, ' ').trim().replace(/[. ]+$/u, '') || 'untitled'
    return /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/iu.test(value)
        ? value.replace(/^[^.]+/u, name => name + '_') : value
}

const pad = (value: number) => String(value).padStart(2, '0')

export function nameDestination(identity: SeriesDetails['identity'], episodes: Episode[], extension: string): string {
    if (identity.kind === 'movie') return sanitizeComponent(identity.title + (identity.year ? ` (${identity.year})` : '')) + extension
    const first = episodes[0]
    if (!first) throw new Error('EPISODE_UNASSIGNED')
    const numbers = episodes.map(episode => 'E' + pad(episode.number)).join('')
    const titles = episodes.map(episode => episode.title).filter(Boolean).join(' + ')
    const file = sanitizeComponent(`${identity.title} - S${pad(first.season)}${numbers}${titles ? ' - ' + titles : ''}`)
    const folder = first.season === 0 ? 'Specials' : 'Season ' + pad(first.season)
    return [sanitizeComponent(identity.title), folder, file + extension].join('/')
}

interface EpisodeIndex {
    byPosition: Map<string, Episode>
    byDate: Map<string, Episode>
    byId: Map<number, Episode>
}

function indexEpisodes(episodes: Episode[]): EpisodeIndex {
    const byPosition = new Map<string, Episode>()
    const byDate = new Map<string, Episode>()
    const duplicateDates = new Set<string>()
    const byId = new Map<number, Episode>()
    for (const episode of episodes) {
        byPosition.set(`${episode.season}:${episode.number}`, episode)
        byId.set(episode.id, episode)
        if (episode.date) {
            if (byDate.has(episode.date) || duplicateDates.has(episode.date)) {
                duplicateDates.add(episode.date)
                byDate.delete(episode.date)
            } else byDate.set(episode.date, episode)
        }
    }
    return { byPosition, byDate, byId }
}

function matchEpisodes(row: MediaRow, choice: GroupChoice, index: EpisodeIndex): Episode[] {
    if (row.manualEpisode) {
        const episode = index.byId.get(row.manualEpisode)
        return episode ? [episode] : []
    }
    if (row.airDate) {
        const episode = index.byDate.get(row.airDate)
        return episode ? [episode] : []
    }
    const season = choice.order === 'absolute' && row.season !== 0 ? 1 : row.season
    const numbers = choice.order === 'absolute' && row.absolute !== null ? [row.absolute] : row.episodes
    const found = numbers.map(number => index.byPosition.get(`${season}:${number}`))
    return found.every(episode => episode !== undefined) ? found : []
}

export async function makePlan(
    workspace: Workspace, rows: MediaRow[], choices: GroupChoice[], omitted: string[],
    getDetails: (choice: GroupChoice) => Promise<SeriesDetails>,
): Promise<Plan> {
    const excluded: Plan['excluded'] = []
    const operations: Operation[] = []
    const skipped = new Set(omitted)
    const matches = new Map<string, { choice: GroupChoice; details: SeriesDetails; index: EpisodeIndex }>()
    const chosenGroups = new Map(choices.map(choice => [choice.group, choice]))
    const byDestination = new Map<string, Operation>()
    const byMedia = new Map<string, Operation>()
    const directories = new Map<string, Promise<string[]>>()
    const listing = (directory: string) => {
        let cached = directories.get(directory)
        if (!cached) {
            cached = workspace.inspect(directory).then(info => info
                ? workspace.list(directory).then(entries => entries.filter(item => item.type === 'file').map(item => item.name))
                : [])
            directories.set(directory, cached)
        }
        return cached
    }
    for (const row of rows) {
        const choice = chosenGroups.get(row.group)
        if (row.ignored || skipped.has(row.path) || !choice) {
            excluded.push({ path: row.path, reason: row.ignored || skipped.has(row.path) ? 'SKIPPED' : 'TMDB_UNASSIGNED' })
            continue
        }
        let match = matches.get(row.group)
        if (!match) {
            const details = await getDetails(choice)
            match = { choice, details, index: indexEpisodes(details.episodes) }
            matches.set(row.group, match)
        }
        const { identity } = match.details
        const episodes = identity.kind === 'series' ? matchEpisodes(row, match.choice, match.index) : []
        if (identity.kind === 'series' && !episodes.length) {
            excluded.push({ path: row.path, reason: 'EPISODE_UNASSIGNED' })
            continue
        }
        const destination = nameDestination(identity, episodes, row.extension)
        if (row.path === destination) {
            excluded.push({ path: row.path, reason: 'ALREADY_SORTED' })
            continue
        }
        const operation: Operation = { source: row.path, destination, size: row.size, modified: row.modified, fileId: row.fileId, issue: null }
        operations.push(operation)
        const destKey = destination.normalize('NFC').toLowerCase()
        const previousDestination = byDestination.get(destKey)
        byDestination.set(destKey, operation)
        const keys = identity.kind === 'movie' ? [`movie:${identity.id}`] : episodes.map(episode => `series:${identity.id}:${episode.id}`)
        const previousMedia = keys.map(key => byMedia.get(key)).find(Boolean)
        for (const key of keys) byMedia.set(key, operation)
        if (previousDestination) {
            previousDestination.issue ??= 'DUPLICATE_DESTINATION'
            operation.issue = 'DUPLICATE_DESTINATION'
            previousDestination.competingPath = row.path
            operation.competingPath = previousDestination.source
        } else if (previousMedia) {
            previousMedia.issue ??= 'DUPLICATE_MEDIA'
            operation.issue = 'DUPLICATE_MEDIA'
            previousMedia.competingPath = row.path
            operation.competingPath = previousMedia.source
        }
        if (workspace.absolute(destination).length > 259 || destination.split('/').some(part => Buffer.byteLength(part) > 255)) {
            operation.issue = 'PATH_TOO_LONG'
            continue
        }
        try {
            const [sourceInfo, destinationInfo] = await Promise.all([workspace.inspect(row.path), workspace.inspect(destination)])
            if (!sameFile(sourceInfo, operation)) operation.issue = 'SOURCE_CHANGED'
            else if (destinationInfo) {
                operation.issue = destinationInfo.type === 'file' ? 'DESTINATION_FILE_EXISTS' : 'UNSAFE_PATH'
                if (destinationInfo.type === 'file') operation.competingPath = destination
            }
            else {
                const directory = destination.split('/').slice(0, -1).join('/')
                const competingName = (await listing(directory)).find(name => {
                    if (!videoExtension.test(name)) return false
                    const existing = joinRelative(directory, name)
                    if (existing === row.path) return false
                    if (existing.normalize('NFC').toLowerCase() === destKey) return true
                    const parsed = parseFilename(name)
                    if (keyFor(parsed.title) !== keyFor(identity.title)) return false
                    return identity.kind === 'movie' ? parsed.kind === 'movie' && parsed.year === identity.year
                        : episodes.some(episode => parsed.season === episode.season && parsed.episodes.includes(episode.number))
                })
                if (competingName && !operation.issue) {
                    operation.issue = 'MEDIA_ALREADY_IN_LIBRARY'
                    operation.competingPath = joinRelative(directory, competingName)
                }
            }
        } catch { operation.issue = 'UNSAFE_PATH' }
    }
    return { id: randomUUID(), operations: await addFolderCleanup(workspace, operations), excluded }
}

const duplicateConflicts = new Set(['DUPLICATE_DESTINATION', 'DUPLICATE_MEDIA', 'MEDIA_ALREADY_IN_LIBRARY', 'DESTINATION_FILE_EXISTS'])

export async function resolveConflict(
    workspace: Workspace, plan: Plan, source: string, resolution: 'replace' | 'delete', localTrash: boolean,
): Promise<Plan> {
    const operation = plan.operations.find(item => item.source === source)
    if (!operation?.issue || !duplicateConflicts.has(operation.issue) || !operation.competingPath) throw new Error('PLAN_BLOCKED')
    const id = randomUUID()
    const operations = plan.operations.filter(item => item.action !== 'remove-folder' && item.action !== 'rename-folder').map(item => ({ ...item }))
    const copy = operations.find(item => item.source === source)!
    const competingPath = operation.competingPath
    const competing = operations.find(item => item.source === competingPath)
    const excluded = [...plan.excluded]
    if (resolution === 'delete') {
        copy.action = localTrash ? 'trash' : 'delete'
        copy.destination = ''
        copy.issue = null
        // A planned competing file still goes through a fresh plan when skipped.
        // Leave its existing conflict visible if more than one rival remains.
        const otherRivals = operations.some(item => item !== copy && item !== competing && item.competingPath === competingPath)
        if (!otherRivals && competing?.competingPath === source && competing.issue === operation.issue) {
            competing.issue = null
            delete competing.competingPath
        }
    } else if (resolution === 'replace' && operation.issue === 'DUPLICATE_DESTINATION' && competing?.issue === operation.issue) {
        operations.splice(operations.indexOf(competing), 1)
        excluded.push({ path: competingPath, reason: 'SKIPPED' })
        copy.issue = null
    } else if (resolution === 'replace' && operation.issue === 'DESTINATION_FILE_EXISTS') {
        const current = await workspace.inspect(competingPath)
        if (current?.type !== 'file' || competing) throw new Error('FILE_CONFLICT')
        const backup = `.episort-backups/${id}/${copy.destination}`
        if (workspace.absolute(backup).length > 259) throw new Error('PATH_TOO_LONG')
        operations.splice(operations.indexOf(copy), 0, {
            source: competingPath, destination: backup, action: 'backup', size: current.size, modified: current.modified,
            fileId: current.id, issue: null,
        })
        copy.issue = null
    } else throw new Error('PLAN_BLOCKED')
    if (resolution !== 'delete') delete copy.competingPath
    const destinations = new Map<string, Operation>()
    for (const entry of operations) {
        if (!entry.destination) continue
        const key = entry.destination.normalize('NFC').toLowerCase()
        const previous = destinations.get(key)
        if (previous) {
            entry.issue = previous.issue = 'DUPLICATE_DESTINATION'
            entry.competingPath = previous.source
            previous.competingPath = entry.source
        }
        destinations.set(key, entry)
    }
    return { id, operations: await addFolderCleanup(workspace, operations), excluded }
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
    const protectedPath = (source: string) => !source || retained.some(path => path === source || path.startsWith(source + '/'))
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
            const info = await workspace.inspect(parent)
            if (info?.type !== 'folder' || await workspace.inspect(destination)) continue
            const children = await workspace.folderContents(parent, removed)
            if (!children.length) continue
            if ([destination, ...children.map(child => joinRelative(destination, child))].some(path => workspace.absolute(path).length > 259)) continue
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
