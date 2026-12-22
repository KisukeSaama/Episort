import type { Operation } from './model.ts'

/** What a run did to the files: copies placed in the library, extra copies sent to the trash or deleted from the server. */
export interface RunTally {
    placed: number
    trashed: number
    deleted: number
}

/**
 * Counts the completed steps of a run. Only plain moves and renames place a file in the library; removals, backups
 * of a replaced copy and folder steps are counted apart or not at all.
 */
export function tallyRun(operations: readonly Pick<Operation, 'source' | 'action' | 'children'>[], completed: Iterable<string>): RunTally {
    const done = completed instanceof Set ? completed as ReadonlySet<string> : new Set(completed)
    const tally: RunTally = { placed: 0, trashed: 0, deleted: 0 }
    for (const operation of operations) {
        if (!done.has(operation.source)) continue
        if (operation.action === 'trash') tally.trashed++
        else if (operation.action === 'delete') tally.deleted++
        else if (!operation.action && !operation.children) tally.placed++
    }
    return tally
}
