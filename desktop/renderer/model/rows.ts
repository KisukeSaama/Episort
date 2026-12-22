import type { Candidate, Episode, GroupChoice, MediaRow, ScanMatch, SeriesDetails } from '../../shared/model.ts'
import { matchesTokens, normalizeText, queryTokens } from './table-filter.ts'
import { sortRows } from './table-sort.ts'
import { choiceForRow, indexEpisodes, matchEpisodes, nameDestination } from '../../domain/episode-match.ts'
import type { EpisodeIndex } from '../../domain/episode-match.ts'
import { groupFor } from '../../domain/filename.ts'
import { fileName } from './paths.ts'

export type MatchStatus = 'pending' | 'searching' | 'matched' | 'choice' | 'none' | 'error'

export interface MatchState {
    status: MatchStatus
    candidate: Candidate | null
    candidates: Candidate[]
    confidence: number | null
    error: string | null
}

export function matchFromScan(match: ScanMatch): MatchState {
    return {
        status: match.error ? 'error' : match.automatic && match.details ? 'matched' : match.candidates.length ? 'choice' : 'none',
        candidate: match.candidate, candidates: match.candidates, confidence: match.confidence, error: match.error,
    }
}

/** No status says ready without a TMDB identity: a file without one cannot be sorted. */
export type RowStatus = 'tmdb' | 'review' | 'choice' | 'none' | 'ignored' | 'pattern' | 'conflict' | 'type' | 'matching'

export interface Preview {
    proposed: string
    status: RowStatus
    candidate: Candidate | null
    episodes: Episode[]
    alerts: string[]
}

export const isIgnored = (row: MediaRow) => row.ignored || row.kind === 'extra'

function draftName(row: MediaRow): string {
    if (!row.title || row.kind === 'unknown' || row.kind === 'extra') return ''
    const episodes = row.season === null ? [] : row.episodes.map(number => ({ season: row.season!, number, title: row.episodeTitle }))
    if (row.kind === 'series' && !episodes.length) return ''
    return fileName(nameDestination({ title: row.title, kind: row.kind, year: row.year }, episodes, row.extension))
}

/** One pass over the rows; recomputed only when rows, choices, details or matches change. */
export function computePreviews(
    rows: readonly MediaRow[], choices: ReadonlyMap<string, GroupChoice>,
    details: ReadonlyMap<string, SeriesDetails>, matches: ReadonlyMap<string, MatchState>,
): Map<string, Preview> {
    const indexes = new Map<SeriesDetails, EpisodeIndex>()
    const destinations = new Map<string, string[]>()
    const result = new Map<string, Preview>()
    for (const row of rows) {
        const choice = choiceForRow(choices, row)
        const detail = choice ? details.get(choice.group) : undefined
        let index = detail ? indexes.get(detail) : undefined
        if (detail && !index) { index = indexEpisodes(detail.episodes); indexes.set(detail, index) }
        const mark = matches.get(row.group)
        const candidate = choice?.identity ?? mark?.candidate ?? null
        const episodes = choice && index && choice.identity.kind === 'series' ? matchEpisodes(row, choice, index) : []
        const resolved = choice && (choice.identity.kind === 'movie' || episodes.length > 0) ? choice.identity : null
        const destination = resolved ? nameDestination(resolved, episodes, row.extension, choice?.order) : ''
        if (destination && !isIgnored(row)) {
            const key = destination.normalize('NFC').toLowerCase()
            const list = destinations.get(key)
            if (list) list.push(row.path)
            else destinations.set(key, [row.path])
        }
        const proposed = resolved ? fileName(destination) : draftName(row)
        const alerts = row.warnings.filter(warning => warning !== 'NO_EPISODE_TITLE')
        if (!resolved && mark?.status === 'error' && !mark.error?.startsWith('TMDB_HTTP_429')) alerts.push('tmdbFailed')
        const status: RowStatus = isIgnored(row) ? 'ignored' : resolved ? 'tmdb' : mark?.status === 'searching' ? 'matching'
            : choice ? 'pattern' : mark?.status === 'choice' && mark.candidates.length > 1 ? 'choice' : row.kind === 'unknown' ? 'type' : !proposed ? 'pattern'
                : mark?.status === 'none' ? 'none' : candidate || mark?.error || row.confidence < .6 ? 'review' : 'matching'
        result.set(row.path, { proposed, status, candidate, episodes, alerts: isIgnored(row) ? [] : alerts })
    }
    for (const paths of destinations.values()) {
        if (paths.length < 2) continue
        for (const path of paths) result.get(path)!.status = 'conflict'
    }
    return result
}

export interface RowMetrics {
    files: number
    review: number
    matched: number
    ignored: number
}

export const needsReview = (status: RowStatus) => status === 'review' || status === 'choice' || status === 'none' || status === 'pattern' || status === 'conflict' || status === 'type'

export function computeMetrics(rows: readonly MediaRow[], previews: ReadonlyMap<string, Preview>): RowMetrics {
    const metrics = { files: rows.length, review: 0, matched: 0, ignored: 0 }
    for (const row of rows) {
        const status = previews.get(row.path)?.status
        if (status === 'ignored') metrics.ignored++
        else if (status === 'tmdb') metrics.matched++
        else if (status && needsReview(status)) metrics.review++
    }
    return metrics
}

export type KindFilter = 'all' | 'series' | 'movie' | 'unknown'
export type StatusFilter = 'all' | 'review' | 'matched' | 'warnings' | 'conflict' | 'ignored'

export interface RowFilter {
    query: string
    kind: KindFilter
    status: StatusFilter
    /** Only the files of this group (opened from its card), or null. */
    group?: string | null
}

export function filterRows(
    rows: readonly MediaRow[], previews: ReadonlyMap<string, Preview>, choices: ReadonlyMap<string, GroupChoice>, filter: RowFilter,
): MediaRow[] {
    // Every word must appear, without regard to case or accents ("shogun" finds "Shōgun").
    const tokens = queryTokens(filter.query)
    if (!tokens.length && filter.kind === 'all' && filter.status === 'all' && !filter.group) return rows as MediaRow[]
    return rows.filter(row => {
        if (filter.group && row.group !== filter.group) return false
        const preview = previews.get(row.path)
        if (!preview) return false
        const status = preview.status
        if (filter.status === 'review' && !needsReview(status)) return false
        if (filter.status === 'matched' && status !== 'tmdb') return false
        if (filter.status === 'warnings' && !preview.alerts.length) return false
        if (filter.status === 'conflict' && status !== 'conflict') return false
        if (filter.status === 'ignored' && status !== 'ignored') return false
        if (filter.kind !== 'all') {
            const kind = choiceForRow(choices, row)?.identity.kind ?? row.kind
            if (kind !== filter.kind || isIgnored(row)) return false
        }
        return !tokens.length || matchesTokens(normalizeText(`${row.path}\u0000${row.title}\u0000${row.episodeTitle ?? ''}\u0000${preview.proposed}\u0000${preview.candidate?.title ?? ''}`), tokens)
    })
}

/** Problems first, then files being looked up, then matched ones, ignored files last: the order a check needs. */
export function statusRank(status: RowStatus): number {
    if (needsReview(status)) return status === 'conflict' ? 0 : 1
    return status === 'matching' ? 2 : status === 'tmdb' ? 3 : 4
}

/**
 * The files table's own order: whole series or films together (a block), those with something to do first, then by
 * season and episode; ignored files last. Ranks come from a snapshot taken once the lookup has ended, and titles from
 * the file names, so rows never move under the pointer while TMDB answers. Stable for equal rows.
 */
export function attentionOrder(rows: readonly MediaRow[], ranks: ReadonlyMap<string, number>): MediaRow[] {
    return sortRows(rows, [{ column: 'rank', direction: 'asc' }, { column: 'title', direction: 'asc' }, { column: 'group', direction: 'asc' }, { column: 'season', direction: 'asc' },
        { column: 'episode', direction: 'asc' }, { column: 'name', direction: 'asc' }], {
        rank: row => ranks.get(row.path) ?? 0,
        title: row => row.title || null,
        group: row => row.group,
        season: row => row.season,
        episode: row => row.episodes[0] ?? null,
        name: row => row.path,
    })
}

/** Ranks of the rows, for the order above: the worst status of their block. Taken when no row is still being looked up. */
export function attentionRanks(rows: readonly MediaRow[], previews: ReadonlyMap<string, Preview>): Map<string, number> | null {
    const blocks = new Map<string, number>()
    for (const row of rows) {
        const status = previews.get(row.path)?.status
        if (!status || status === 'matching') return null
        if (status !== 'ignored') blocks.set(row.group, Math.min(blocks.get(row.group) ?? statusRank(status), statusRank(status)))
    }
    return new Map(rows.map(row => [row.path, previews.get(row.path)!.status === 'ignored' ? statusRank('ignored') : blocks.get(row.group)!]))
}

/** Applies patches to rows, keeping the edited copy of each row and its recomputed group. */
export function patchRows(
    rows: readonly MediaRow[], edits: ReadonlyMap<string, MediaRow>, patches: ReadonlyMap<string, Partial<MediaRow>>,
): { rows: MediaRow[]; edits: Map<string, MediaRow> } {
    const nextEdits = new Map(edits)
    let changed = false
    const next = rows.map(row => {
        const patch = patches.get(row.path)
        if (!patch) return row
        const original = nextEdits.get(row.path) ?? row
        const update: MediaRow = { ...original, ...patch }
        update.group = groupFor(update)
        if (update.group !== original.group && patch.manualEpisode === undefined && original.manualEpisode) update.manualEpisode = 0
        nextEdits.set(update.path, update)
        changed = true
        return update
    })
    return changed ? { rows: next, edits: nextEdits } : { rows: rows as MediaRow[], edits: edits as Map<string, MediaRow> }
}

export function orderText(season: number | null, episodes: readonly number[]): string {
    const pad = (value: number) => value.toString().padStart(2, '0')
    return season === null || !episodes.length ? '' : `S${pad(season)}${episodes.map(episode => 'E' + pad(episode)).join('-')}`
}

/** Parses "1, 2" or "1 2" into episode numbers; null when the text is not a list of numbers. */
export function parseEpisodes(text: string): number[] | null {
    const value = text.trim()
    if (!value) return []
    if (!/^\d{1,4}(?:\s*[,\s]\s*\d{1,4})*$/u.test(value)) return null
    return [...new Set(value.split(/[,\s]+/u).filter(Boolean).map(Number))]
}

const two = (value: number) => String(value).padStart(2, '0')

/** "S01E05" or "S01E05-E06", as the new file name will write it. */
export function episodeCode(episodes: readonly Pick<Episode, 'season' | 'number'>[]): string {
    const first = episodes[0]
    if (!first) return ''
    const last = episodes.at(-1)!
    return `S${two(first.season)}E${two(first.number)}` + (episodes.length > 1 ? `-E${two(last.number)}` : '')
}
