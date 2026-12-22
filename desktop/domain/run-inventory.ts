import type { MediaRow, RunEntry } from '../shared/model.ts'

export function completedSources(run: RunEntry): (path: string) => boolean {
    const completed = new Set(run.completed)
    const movedFolders = run.operations
        .filter(operation => (operation.action === 'rename-folder' || operation.action === 'remove-folder') && completed.has(operation.source))
        .map(operation => operation.source + '/')
    return path => completed.has(path) || movedFolders.some(folder => path.startsWith(folder))
}

export function remainingScanRows(rows: MediaRow[], run: RunEntry): MediaRow[] {
    if (!run.completed.length) return rows
    const processed = completedSources(run)
    return rows.filter(row => !processed(row.path))
}
