import type { RunEntry, RunSummary } from '../../shared/model.ts'
import { matchesTokens, normalizeText, queryTokens } from './table-filter.ts'
import type { MessageKey } from '../i18n/messages.ts'
import { tallyRun } from '../../shared/tally.ts'
import { lastSegment } from './paths.ts'

/** A history list item (summary) or a whole run (historyRun, execute result). */
export type HistoryItem = RunEntry | RunSummary

/** Operation counts of either shape. `removals` counts completed removals, `placed` the files filed into the library. */
export function counts(entry: HistoryItem): { total: number; done: number; removals: number; skipped: number; placed: number; trashed: number; deleted: number } {
    if ('total' in entry) {
        return { total: entry.total, done: entry.done, removals: entry.removals, skipped: entry.skipped, placed: entry.placed, trashed: entry.trashed, deleted: entry.removals - entry.trashed }
    }
    const tally = tallyRun(entry.operations, entry.completed)
    return { total: entry.operations.length, done: entry.completed.length, removals: tally.trashed + tally.deleted, skipped: entry.skipped?.length ?? 0, ...tally }
}

export type EntryStatus = 'finished' | 'failed' | 'running' | 'undone' | 'partlyUndone' | 'resumed' | 'scan' | 'scanFailed'

export function isScan(entry: HistoryItem): boolean {
    return entry.summary === 'SCAN_COMPLETED' || entry.summary === 'SCAN_FAILED'
}

export function entryStatus(entry: HistoryItem): EntryStatus {
    if (entry.summary === 'SCAN_COMPLETED') return 'scan'
    if (entry.summary === 'SCAN_FAILED') return 'scanFailed'
    // A stopped sort that a later resume finished is done, not failed.
    if ((entry.status === 'failed' || entry.status === 'running') && entry.resumedBy) return 'resumed'
    if (entry.status === 'finished' && entry.partiallyUndone) return 'partlyUndone'
    return entry.status
}

export const statusTone: Record<EntryStatus, 'success' | 'danger' | 'warning' | 'neutral'> = {
    finished: 'success', failed: 'danger', running: 'warning', undone: 'neutral', partlyUndone: 'warning', resumed: 'success', scan: 'neutral', scanFailed: 'danger',
}

/** The folder a history entry concerns, from its subject or its recorded workspace scope. */
export function entryFolder(entry: HistoryItem): string {
    if (entry.subject) return lastSegment(entry.subject)
    try {
        const scope: unknown = JSON.parse(entry.workspace)
        if (Array.isArray(scope) && typeof scope[1] === 'string') return lastSegment(scope[1])
    } catch { /* Older entries carry the workspace as text. */ }
    return lastSegment(entry.workspace)
}

export function entryTitle(entry: HistoryItem): { key: MessageKey; params: Record<string, string | number> } {
    const folder = entryFolder(entry) || '-'
    const { total: count, done, placed: sorted } = counts(entry)
    if (entry.undoes) {
        return entry.status === 'finished' ? { key: 'history.event.restore', params: { count: done || count } }
            : { key: 'history.event.restoreFailed', params: { done, count } }
    }
    switch (entryStatus(entry)) {
        case 'scan': return { key: 'history.event.scan', params: { folder } }
        case 'scanFailed': return { key: 'history.event.scanFailed', params: { folder } }
        case 'failed': return { key: 'history.event.failed', params: { done, count } }
        case 'running': return { key: 'history.event.running', params: { done, count } }
        case 'resumed': return { key: 'history.event.run', params: { count: sorted } }
        case 'undone': return { key: 'history.event.undone', params: { count } }
        default: return count ? { key: 'history.event.run', params: { count: sorted } } : { key: 'history.event.empty', params: {} }
    }
}

/**
 * The extra copies a finished sort removed, said apart from the files it sorted ("2 extra copies sent to the trash");
 * null when it removed none.
 */
export function entryRemovals(entry: HistoryItem): { key: MessageKey; params: { count: number } } | null {
    if (entry.undoes || isScan(entry)) return null
    const { trashed, deleted } = counts(entry)
    if (trashed > 0) return { key: 'result.trashed', params: { count: trashed } }
    if (deleted > 0) return { key: 'result.deleted', params: { count: deleted } }
    return null
}

export type RestoreBlock = 'undone' | 'disconnected' | 'deletions' | 'nothing' | null

/** Why the entry cannot be restored, or null when it can. */
export function restoreBlock(entry: HistoryItem, connected: boolean, deletionsRestorable: boolean): RestoreBlock {
    if (isScan(entry)) return 'nothing'
    if (entry.status === 'undone') return 'undone'
    const { done, removals } = counts(entry)
    if (!done && !entry.pending) return 'nothing'
    if (!deletionsRestorable && removals > 0) return 'deletions'
    if (!connected) return 'disconnected'
    return null
}

export function canResume(entry: HistoryItem): boolean {
    return !isScan(entry) && !entry.resumedBy && (entry.status === 'failed' || entry.status === 'running') && counts(entry).total > 0
}

export interface HistoryFilter {
    query: string
    status: EntryStatus | 'all'
    analyses: boolean
}

export function filterHistory<Item extends HistoryItem>(entries: readonly Item[], filter: HistoryFilter): Item[] {
    // Every word must appear, without regard to case or accents.
    const tokens = queryTokens(filter.query)
    return entries.filter(entry => {
        if (!filter.analyses && isScan(entry)) return false
        if (filter.status !== 'all' && entryStatus(entry) !== filter.status) return false
        if (!tokens.length) return true
        const operations = 'operations' in entry ? entry.operations.map(item => `${item.source}\u0000${item.destination}`).join('\u0000') : ''
        return matchesTokens(normalizeText(`${entryFolder(entry)}\u0000${entry.subject ?? ''}\u0000${operations}`), tokens)
    })
}

export function historyMetrics(entries: readonly HistoryItem[]) {
    const metrics = { runs: 0, finished: 0, failed: 0, undone: 0 }
    for (const entry of entries) {
        if (isScan(entry)) continue
        metrics.runs++
        const status = entryStatus(entry)
        if (status === 'finished' || status === 'resumed' || status === 'partlyUndone') metrics.finished++
        else if (status === 'failed' || status === 'running') metrics.failed++
        else if (entry.status === 'undone') metrics.undone++
    }
    return metrics
}

/**
 * What a run put in the library (or took back out of it for a restore): series folders and film names, the most
 * files first. Empty when the run moved nothing.
 */
export function librarySubjects(run: RunEntry): string[] {
    const done = new Set(run.completed)
    const counts = new Map<string, number>()
    for (const operation of run.operations) {
        if (operation.action || !done.has(operation.source)) continue
        const path = run.undoes ? operation.source : operation.destination
        const parts = path.split('/').filter(Boolean)
        const name = parts.length > 1 ? parts[0]! : (parts[0] ?? '').replace(/\.[^.]+$/u, '')
        if (name) counts.set(name, (counts.get(name) ?? 0) + 1)
    }
    return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name]) => name)
}
