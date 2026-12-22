import { randomUUID } from 'node:crypto'
import type { MediaRow, ScanProgress, ScanResult } from '../shared/model.ts'
import { joinRelative } from '../filesystem/workspace.ts'
import type { Workspace } from '../filesystem/workspace.ts'
import { filenameContext, groupFor, parseInFolder, videoExtension } from './filename.ts'

export interface ScanSource {
    path: string
    folder: boolean
}

/** The snapshot remembers the root as present: ask the disk again. */
async function rootPresent(workspace: Workspace): Promise<void> {
    // A share that stopped answering is not a folder that went away: the analysis stays, the scan can start again.
    if (workspace.network && !await workspace.reachable()) throw new Error('SHARE_DISCONNECTED')
    const info = await workspace.fs.info(workspace.root).catch(() => null)
    if (info?.type !== 'folder') throw new Error('WORKSPACE_UNAVAILABLE')
}

export async function scanWorkspace(
    workspace: Workspace, folder: string, files: readonly string[], signal: AbortSignal,
    notify: (progress: ScanProgress) => void, parallel = 1, selection: readonly ScanSource[] = [],
): Promise<ScanResult> {
    const live = workspace
    // Each folder on the way is verified once for the whole scan.
    workspace = workspace.snapshot()
    const rows: MediaRow[] = []
    const warnings: string[] = []
    // Spell every requested path as it is on disk so case variants cannot list one file twice.
    const spelled = async (relative: string) => workspace.caseInsensitive ? await workspace.canonical(relative).catch(() => null) ?? relative : relative
    folder = await spelled(folder)
    files = await Promise.all(files.map(async name => (await spelled(joinRelative(folder, name))).split('/').at(-1)!))
    selection = await Promise.all(selection.map(async source => ({ ...source, path: await spelled(source.path) })))
    const stack: { directory: string; selected: Set<string> | null; required: boolean }[] = []
    const requiredFiles = new Set(files.map(name => joinRelative(folder, name)))
    if (selection.length) {
        const byFolder = new Map<string, Set<string>>()
        for (const source of selection) {
            if (source.folder) stack.push({ directory: source.path, selected: null, required: true })
            else {
                requiredFiles.add(source.path)
                const fragments = source.path.split('/')
                const name = fragments.pop()!
                const parent = fragments.join('/')
                const set = byFolder.get(parent) ?? new Set<string>()
                set.add(name)
                byFolder.set(parent, set)
            }
        }
        for (const [directory, selected] of byFolder) stack.push({ directory, selected, required: true })
    } else stack.push({ directory: folder, selected: files.length ? new Set(files) : null, required: true })
    // Copies set aside by earlier runs are not media to sort.
    const backups = joinRelative(workspace.library, '.episort-backups')
    const rootParts = workspace.root.split(workspace.remote ? '/' : /[/\\]/u).filter(Boolean)
    let directories = 0
    let lastUpdate = 0
    const fullDirectories = new Set<string>()
    const seen = new Set<string>()
    /** Files already taken by one folder visit, so two visits of one folder never list a file twice. */
    const claimed = new Set<string>()
    const visit = async ({ directory, selected, required }: typeof stack[number]): Promise<void> => {
        signal.throwIfAborted()
        if (fullDirectories.has(directory)) return
        if (!selected) fullDirectories.add(directory)
        const { entries, skipped } = await workspace.listing(directory).catch((error: unknown) => {
            if (required) throw error
            warnings.push(directory)
            return { entries: [], skipped: [] }
        })
        warnings.push(...skipped)
        directories++
        const candidates = []
        for (const entry of entries) {
            const relative = joinRelative(directory, entry.name)
            if (entry.type === 'folder' && !selected && relative !== backups) stack.push({ directory: relative, selected: null, required: false })
            if (entry.type === 'file' && !claimed.has(relative) && videoExtension.test(entry.name) && (!selected || selected.has(entry.name))) {
                claimed.add(relative)
                candidates.push({ relative, name: entry.name, info: entry.info })
            }
        }
        const folderParts = [...rootParts, ...directory ? directory.split('/') : []]
        const context = filenameContext(folderParts.at(-1) ?? '', folderParts.at(-2) ?? '')
        for (let offset = 0; offset < candidates.length; offset += parallel) {
            signal.throwIfAborted()
            const batch = candidates.slice(offset, offset + parallel)
            // SFTP listings carry the attributes already; local listings only know the type.
            const stats = await Promise.all(batch.map(candidate => candidate.info
                ?? (async () => workspace.fs.info(workspace.absolute(candidate.relative)))().catch(() => null)))
            for (const [index, { relative, name }] of batch.entries()) {
                const stat = stats[index]
                if (stat?.type !== 'file') { warnings.push(relative); continue }
                seen.add(relative)
                const { tags: _tags, ...pattern } = parseInFolder(name, context)
                rows.push({
                    ...pattern, path: relative, size: stat.size, modified: stat.modified, fileId: stat.id,
                    extension: name.slice(name.lastIndexOf('.')), group: groupFor({ ...pattern, path: relative }),
                    ignored: pattern.kind === 'extra',
                })
            }
            const now = performance.now()
            if (now - lastUpdate >= 80) {
                notify({ directories, files: rows.length })
                lastUpdate = now
            }
        }
    }
    // A few folders are read at the same time so a remote round trip per folder does not add up.
    const folderWorkers = Math.max(1, Math.min(4, parallel))
    await new Promise<void>((resolve, reject) => {
        let active = 0
        let failed = false
        const pump = () => {
            if (failed) return
            if (!stack.length && !active) { resolve(); return }
            while (active < folderWorkers && stack.length) {
                active++
                visit(stack.pop()!).then(() => { active--; pump() }, (error: unknown) => { failed = true; reject(error) })
            }
        }
        pump()
    }).catch(async (error: unknown) => {
        await rootPresent(live)
        throw error
    })
    signal.throwIfAborted()
    // Folders that could not be read are warnings, unless the whole workspace went away during the scan.
    await rootPresent(live)
    if ([...requiredFiles].some(file => !seen.has(file))) throw new Error('LINK_SELECTION_UNAVAILABLE')
    const collator = new Intl.Collator('en', { numeric: true })
    rows.sort((a, b) => collator.compare(a.path, b.path) || (a.path < b.path ? -1 : 1))
    notify({ directories, files: rows.length })
    return { id: randomUUID(), rows, warnings: warnings.sort() }
}
