// The plan as one table: every step in execution order, then the files left out, with what can be done to each and
// the quick filters a long plan needs. Sorting the table never changes the order the sort runs in.

import type { Operation, Plan } from '../../shared/model.ts'
import { operationKind } from './plan.ts'
import type { OperationKind } from './plan.ts'
import { filterByQuery } from './table-filter.ts'

export interface PlanRow {
    key: string
    operation: Operation | null
    /** A file left out of the plan, with why. */
    excluded: { path: string; reason: string } | null
    /** What the row is: the step's kind, or "skipped" for a file left out. */
    kind: OperationKind | 'skipped'
}

export function planRows(plan: Plan): PlanRow[] {
    const rows: PlanRow[] = plan.operations.map(operation => ({
        key: `o\u0000${operation.source}\u0000${operation.action ?? ''}\u0000${operation.destination}`, operation, excluded: null, kind: operationKind(operation),
    }))
    for (const item of plan.excluded) rows.push({ key: `x\u0000${item.path}`, operation: null, excluded: item, kind: 'skipped' })
    return rows
}

export function rowSource(row: PlanRow): string {
    return row.operation?.source ?? row.excluded!.path
}

/** A step the user may leave out from the table: a file move or rename, without a problem waiting for an answer. */
export function canLeaveOut(row: PlanRow): boolean {
    const operation = row.operation
    return !!operation && !operation.issue && !operation.action
}

/** A file left out by the user (not by a rule of the plan) can be put back. */
export function canPutBack(row: PlanRow, skipped: ReadonlySet<string>): boolean {
    return !!row.excluded && (skipped.has(row.excluded.path) || row.excluded.reason === 'SKIPPED')
}

/** Problems first, then removals, then the rest: what a check of the plan should see first. */
export function statusRank(row: PlanRow): number {
    if (row.operation?.issue) return 0
    switch (row.kind) {
        case 'trash': case 'delete': return 1
        case 'backup': return 2
        case 'skipped': return 3
        case 'move': case 'rename': return 4
        default: return 5
    }
}

export type PlanChip = 'issues' | 'skipped' | OperationKind

/** Counts behind the quick filters: problems, files left out and each kind of step present. */
export function planChipCounts(rows: readonly PlanRow[]): Map<PlanChip, number> {
    const counts = new Map<PlanChip, number>()
    const add = (chip: PlanChip) => counts.set(chip, (counts.get(chip) ?? 0) + 1)
    for (const row of rows) {
        if (row.operation?.issue) add('issues')
        add(row.kind)
    }
    return counts
}

function inChip(row: PlanRow, chip: PlanChip): boolean {
    return chip === 'issues' ? !!row.operation?.issue : row.kind === chip
}

/** Rows matching every word of the query and, when chips are on, at least one of them. */
export function filterPlanRows(rows: readonly PlanRow[], query: string, chips: ReadonlySet<PlanChip>, label: (row: PlanRow) => string): PlanRow[] {
    const chosen = chips.size ? rows.filter(row => [...chips].some(chip => inChip(row, chip))) : rows
    return filterByQuery(chosen, query, row => `${rowSource(row)}\u0000${row.operation?.destination ?? ''}\u0000${label(row)}`)
}
