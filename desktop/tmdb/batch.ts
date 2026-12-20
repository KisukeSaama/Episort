import type { Candidate, MediaRow, ScanMatch, SeriesDetails } from '../shared/model.ts'
import type { TmdbClient } from './client.ts'
import { cleanTmdbQuery, rankCandidates } from './relevance.ts'

export async function matchInventory(
    rows: MediaRow[], client: TmdbClient, signal: AbortSignal, progress: (done: number, total: number) => void,
): Promise<ScanMatch[]> {
    const groups = new Map<string, MediaRow>()
    for (const row of rows) if (!row.ignored && !groups.has(row.group)) groups.set(row.group, row)
    const entries = [...groups.values()]
    const searches = new Map<string, Promise<Candidate[]>>()
    const series = new Map<number, Promise<SeriesDetails>>()
    const results: ScanMatch[] = []
    let cursor = 0
    let done = 0
    let quotaFailure: string | null = null
    const search = (query: string, type: 'series' | 'movie') => {
        const key = type + ':' + query.toLowerCase()
        const result = searches.get(key) ?? client.search(query, type, null, signal)
        searches.set(key, result)
        return result
    }

    async function worker() {
        for (let row = entries[cursor++]; row; row = entries[cursor++]) {
            signal.throwIfAborted()
            const result: ScanMatch = { group: row.group, candidate: null, candidates: [], automatic: false, confidence: null, details: null, error: null }
            try {
                result.error = quotaFailure
                const query = quotaFailure ? '' : cleanTmdbQuery(row.title || row.path.split('/').at(-1) || '')
                if (query) {
                    if (row.kind === 'series' || row.kind === 'movie') {
                        result.candidates = await search(query, row.kind)
                        if (!result.candidates.length) result.candidates = await search(query, row.kind === 'series' ? 'movie' : 'series')
                    } else {
                        result.candidates = (await Promise.all([search(query, 'series'), search(query, 'movie')])).flat()
                    }
                    const ranked = rankCandidates(result.candidates, query, row.kind, row.year)
                    result.candidates = ranked.map(item => item.candidate)
                    const best = ranked[0]
                    if (best && best.score >= .65) {
                        result.candidate = best.candidate
                        result.confidence = best.score
                        if (best.automatic) {
                            if (best.candidate.kind === 'movie') {
                                result.details = { identity: best.candidate, groups: [], episodes: [] }
                            } else {
                                const id = best.candidate.id
                                const details = series.get(id) ?? client.details(best.candidate, 'aired', '', signal)
                                series.set(id, details)
                                result.details = await details
                            }
                            result.automatic = true
                        }
                    }
                }
            } catch (error) {
                signal.throwIfAborted()
                const message = error instanceof Error ? error.message : ''
                result.error = /^(?:JANUS_|TMDB_)/u.test(message) ? message : 'OPERATION_FAILED'
                if (result.error.startsWith('TMDB_HTTP_429')) quotaFailure = result.error
            }
            results.push(result)
            progress(++done, entries.length)
        }
    }

    if (entries.length) progress(0, entries.length)
    await Promise.all(Array.from({ length: Math.min(4, entries.length) }, worker))
    return results
}
