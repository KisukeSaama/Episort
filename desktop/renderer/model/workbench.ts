import type { GroupChoice, MediaRow, SeriesDetails } from '../../shared/model.ts'
import { choiceForRow, fileChoiceKey } from '../../domain/episode-match.ts'
import { isIgnored, needsReview, patchRows } from './rows.ts'
import type { Preview, RowFilter } from './rows.ts'

// The analysis as a workbench: counters that filter, edits that follow the checked rows, and what survives a new reading.

export type CounterId = 'total' | 'series' | 'movie' | 'unknown' | 'matched' | 'review' | 'conflict' | 'warnings' | 'ignored'
export const counterIds: readonly CounterId[] = ['total', 'series', 'movie', 'unknown', 'matched', 'review', 'conflict', 'warnings', 'ignored']

const effectiveKind = (row: MediaRow, choices: ReadonlyMap<string, GroupChoice>) => choiceForRow(choices, row)?.identity.kind ?? row.kind

/** How many files each counter stands for: exactly the rows its filter shows. */
export function computeCounters(rows: readonly MediaRow[], previews: ReadonlyMap<string, Preview>, choices: ReadonlyMap<string, GroupChoice>): Record<CounterId, number> {
    const counts: Record<CounterId, number> = { total: rows.length, series: 0, movie: 0, unknown: 0, matched: 0, review: 0, conflict: 0, warnings: 0, ignored: 0 }
    for (const row of rows) {
        const preview = previews.get(row.path)
        if (!preview) continue
        if (preview.alerts.length) counts.warnings++
        if (preview.status === 'ignored') { counts.ignored++; continue }
        const kind = effectiveKind(row, choices)
        if (kind === 'series' || kind === 'movie' || kind === 'unknown') counts[kind]++
        if (preview.status === 'tmdb') counts.matched++
        else if (preview.status === 'conflict') { counts.conflict++; counts.review++ }
        else if (needsReview(preview.status)) counts.review++
    }
    return counts
}

export function counterFilter(id: CounterId): Pick<RowFilter, 'kind' | 'status'> {
    if (id === 'total') return { kind: 'all', status: 'all' }
    if (id === 'series' || id === 'movie' || id === 'unknown') return { kind: id, status: 'all' }
    return { kind: 'all', status: id }
}

export function activeCounter(filter: Pick<RowFilter, 'kind' | 'status'>): CounterId {
    return filter.status !== 'all' ? filter.status : filter.kind !== 'all' ? filter.kind : 'total'
}

/** The files an edit in a row changes: every checked file when that row is one of them, else the row alone. */
export function editTargets(rows: readonly MediaRow[], checked: ReadonlySet<string>, path: string): string[] {
    if (!checked.has(path) || checked.size < 2) return [path]
    return rows.filter(row => checked.has(row.path) && !isIgnored(row)).map(row => row.path)
}

/** Files of each kind that would be sorted: Plex and Jellyfin want them in separate folders. */
export function mixedKinds(rows: readonly MediaRow[], choices: ReadonlyMap<string, GroupChoice>): { series: string[]; movie: string[] } | null {
    const series: string[] = []
    const movie: string[] = []
    for (const row of rows) {
        if (isIgnored(row)) continue
        const kind = effectiveKind(row, choices)
        if (kind === 'series') series.push(row.path)
        else if (kind === 'movie') movie.push(row.path)
    }
    return series.length && movie.length ? { series, movie } : null
}

/** The user's work on an analysis, kept while the selection grows and is read again. */
export interface Carried {
    folder: string
    edits: ReadonlyMap<string, MediaRow>
    choices: ReadonlyMap<string, GroupChoice>
    details: ReadonlyMap<string, SeriesDetails>
}

const slashes = (path: string) => path.replaceAll('\\', '/').replace(/\/+$/u, '')

/**
 * Puts edits and chosen identities back on freshly read rows. Rows are named relative to the analysed folder, which
 * moves up when a folder from elsewhere is added: files are recognised by their absolute path. Files gone are dropped.
 */
export function restoreCarried(rows: readonly MediaRow[], folder: string, carried: Carried): {
    rows: MediaRow[]; edits: Map<string, MediaRow>; choices: Map<string, GroupChoice>; details: Map<string, SeriesDetails>
} {
    const before = slashes(carried.folder)
    const now = slashes(folder)
    const current = new Map(rows.map(row => [`${now}/${row.path}`, row.path]))
    const moved = (path: string) => current.get(`${before}/${path}`)
    const patches = new Map<string, Partial<MediaRow>>()
    for (const [path, edit] of carried.edits) {
        const target = moved(path)
        if (!target) continue
        const { title, kind, season, episodes, year, episodeTitle, absolute, airDate, ignored } = edit
        patches.set(target, { title, kind, season, episodes, year, episodeTitle, absolute, airDate, ignored,
            ...(edit.manualEpisode !== undefined ? { manualEpisode: edit.manualEpisode } : {}) })
    }
    const next = patchRows(rows, new Map(), patches)
    const groups = new Set(next.rows.map(row => row.group))
    const fileKeys = new Map<string, string>()
    for (const [absolute, path] of current) if (absolute.startsWith(before + '/')) fileKeys.set(fileChoiceKey(absolute.slice(before.length + 1)), fileChoiceKey(path))
    const choices = new Map<string, GroupChoice>()
    const details = new Map<string, SeriesDetails>()
    for (const [key, choice] of carried.choices) {
        const target = fileKeys.get(key) ?? (groups.has(key) ? key : null)
        if (!target) continue
        choices.set(target, { ...choice, group: target })
        const known = carried.details.get(key)
        if (known) details.set(target, known)
    }
    return { rows: next.rows, edits: next.edits, choices, details }
}
