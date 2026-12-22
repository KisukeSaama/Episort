import { useEffect, useState } from 'react'
import type { Candidate } from '../../shared/model.ts'
import { api } from '../api.ts'

export interface SeriesCounts { seasons: number; episodes: number | null }

/** What a candidate's TMDB page adds to a search result: series counts and the French overview. */
export interface CandidateFacts { counts: SeriesCounts | null; overviewFr: string | null }

const known = new Map<string, Promise<CandidateFacts | null>>()
const keyOf = (candidate: Pick<Candidate, 'kind' | 'id'>) => `${candidate.kind}:${candidate.id}`

/** The counts a candidate already carries (a series' own TMDB page), or null. */
export function countsOf(candidate: Pick<Candidate, 'seasons' | 'episodes'>): SeriesCounts | null {
    return candidate.seasons ? { seasons: candidate.seasons, episodes: candidate.episodes ?? null } : null
}

/**
 * Seasons and episodes of the series a question offers, from their TMDB pages: search results do not carry them.
 * The workspace host keeps those pages, so the answer the user picks then opens without waiting. Films and failed
 * lookups give nothing, and nothing is shown for them.
 */
export function useCandidateFacts(candidates: readonly Candidate[], language: 'fr' | 'en'): ReadonlyMap<string, CandidateFacts> {
    const [facts, setFacts] = useState<ReadonlyMap<string, CandidateFacts>>(new Map())
    // A series' page brings its counts; a film's page is only worth a request for its French overview.
    const wanted = candidates.filter(candidate => candidate.kind === 'series' || language === 'fr')
    const signature = wanted.map(keyOf).join(',')
    useEffect(() => {
        let current = true
        for (const candidate of wanted) {
            const key = keyOf(candidate)
            const own = countsOf(candidate)
            let loading = known.get(key)
            if (!loading) {
                loading = own && candidate.overviews ? Promise.resolve(factsOf(candidate))
                    : api.details(candidate, 'aired', '').then(details => factsOf(details.identity), () => null)
                known.set(key, loading)
                // A failure is not remembered: the next question may ask again.
                void loading.then(found => { if (!found && known.get(key) === loading) known.delete(key) })
            }
            void loading.then(found => { if (current && found) setFacts(map => new Map(map).set(key, found)) })
        }
        return () => { current = false }
    }, [signature])
    return facts
}

function factsOf(candidate: Candidate): CandidateFacts {
    return { counts: countsOf(candidate), overviewFr: candidate.overviews?.fr ?? null }
}

/** The overview in the interface language when TMDB translates it, else TMDB's English one. */
export function overviewIn(candidate: Candidate, language: 'fr' | 'en', facts?: CandidateFacts | null): string {
    return (language === 'fr' ? candidate.overviews?.fr ?? facts?.overviewFr : null) || candidate.overview
}

export const seriesCountKey = keyOf
