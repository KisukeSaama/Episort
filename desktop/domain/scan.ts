import { randomUUID } from 'node:crypto'
import type { MediaRow, ScanProgress, ScanResult } from '../shared/model.ts'
import { joinRelative } from '../filesystem/workspace.ts'
import type { Workspace } from '../filesystem/workspace.ts'
import { filenameContext, keyFor, parseInFolder, videoExtension } from './filename.ts'

export function groupFor(row: Pick<MediaRow, 'kind' | 'title' | 'year' | 'path'>): string {
    const title = keyFor(row.title)
    return title ? JSON.stringify([row.kind, title, row.kind === 'movie' ? row.year : null])
        : JSON.stringify([row.kind, row.path])
}

export interface ScanSource {
    path: string
    folder: boolean
}

export async function scanWorkspace(
    workspace: Workspace, folder: string, files: readonly string[], signal: AbortSignal,
    notify: (progress: ScanProgress) => void, parallel = 1, selection: readonly ScanSource[] = [],
): Promise<ScanResult> {
    const rows: MediaRow[] = []
    const warnings: string[] = []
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
    let directories = 0
    let lastUpdate = 0
    const fullDirectories = new Set<string>()
    const seen = new Set<string>()
    while (stack.length) {
        signal.throwIfAborted()
        const { directory, selected, required } = stack.pop()!
        if (fullDirectories.has(directory)) continue
        if (!selected) fullDirectories.add(directory)
        const entries = await workspace.list(directory).catch((error: unknown) => {
            if (required) throw error
            warnings.push(directory)
            return []
        })
        directories++
        const candidates = []
        for (const entry of entries) {
            const relative = joinRelative(directory, entry.name)
            if (entry.type === 'folder' && !selected && relative !== '.episort-backups') stack.push({ directory: relative, selected: null, required: false })
            if (entry.type === 'file' && !seen.has(relative) && videoExtension.test(entry.name) && (!selected || selected.has(entry.name))) {
                candidates.push({ relative, name: entry.name })
            }
        }
        const folderParts = workspace.absolute(directory).split(/[/\\]/u)
        const context = filenameContext(folderParts.at(-1) ?? '', folderParts.at(-2) ?? '')
        for (let offset = 0; offset < candidates.length; offset += parallel) {
            signal.throwIfAborted()
            const batch = candidates.slice(offset, offset + parallel)
            const stats = await Promise.all(batch.map(candidate => workspace.fs.info(workspace.absolute(candidate.relative)).catch(() => null)))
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
    signal.throwIfAborted()
    if ([...requiredFiles].some(file => !seen.has(file))) throw new Error('LINK_SELECTION_UNAVAILABLE')
    const collator = new Intl.Collator('en', { numeric: true })
    rows.sort((a, b) => collator.compare(a.path, b.path) || (a.path < b.path ? -1 : 1))
    notify({ directories, files: rows.length })
    return { id: randomUUID(), rows, warnings: warnings.sort() }
}
