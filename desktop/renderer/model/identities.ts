import type { Candidate, GroupChoice, MediaRow } from '../../shared/model.ts'
import { choiceForRow } from '../../domain/episode-match.ts'
import { kindIsGuess } from '../../domain/filename.ts'
import { cleanTmdbQuery, findCandidates } from '../../tmdb/relevance.ts'
import type { MatchState, MatchStatus } from './rows.ts'

export interface IdentityGroup {
    id: string
    title: string
    kind: MediaRow['kind']
    year: number | null
    files: number
    sample: string
    /** The kind is only a guess from the name: films and series are both searched. */
    guess?: boolean
}

/** Groups needing a TMDB identity: every non ignored row, except rows matched one by one. */
export function identityGroups(rows: readonly MediaRow[], choices: ReadonlyMap<string, GroupChoice>): IdentityGroup[] {
    const groups = new Map<string, IdentityGroup>()
    for (const row of rows) {
        if (row.ignored || row.kind === 'extra') continue
        const choice = choiceForRow(choices, row)
        if (choice && choice.group !== row.group) continue
        const existing = groups.get(row.group)
        if (existing) existing.files++
        else groups.set(row.group, { id: row.group, title: row.title, kind: row.kind, year: row.year, files: 1, sample: row.path, guess: kindIsGuess(row) })
    }
    return [...groups.values()]
}

export function groupStatus(group: IdentityGroup, choices: ReadonlyMap<string, GroupChoice>, matches: ReadonlyMap<string, MatchState>): MatchStatus {
    if (choices.has(group.id)) return 'matched'
    const match = matches.get(group.id)
    if (!match) return 'pending'
    return match.status === 'matched' ? 'choice' : match.status
}

export interface LookupOutcome {
    state: MatchState
    automatic: Candidate | null
}

type Search = (query: string, kind: 'series' | 'movie' | 'both', year: number | null) => Promise<Candidate[]>

/** Same strategy as the scan lookup (findCandidates). */
export async function lookupGroup(group: Pick<IdentityGroup, 'title' | 'kind' | 'year' | 'sample' | 'guess'>, search: Search): Promise<LookupOutcome> {
    const query = cleanTmdbQuery(group.title || group.sample.split('/').at(-1) || '')
    if (!query) return { state: { status: 'none', candidate: null, candidates: [], confidence: null, error: null }, automatic: null }
    const ranked = await findCandidates(query, group.kind, group.year, group.guess ? group.sample.split('/').at(-1)! : null, (words, kind) => search(words, kind, null))
    const best = ranked[0]
    const list = ranked.map(item => item.candidate)
    const candidate = best && best.score >= .65 ? best.candidate : null
    return {
        state: { status: list.length ? 'choice' : 'none', candidate, candidates: list, confidence: best?.score ?? null, error: null },
        automatic: best?.automatic ? best.candidate : null,
    }
}

/** Runs tasks with a small concurrency; a failing task never stops the others. */
export async function runPool<T>(items: readonly T[], limit: number, task: (item: T) => Promise<void>): Promise<void> {
    let cursor = 0
    const worker = async () => {
        for (let item = items[cursor++]; item !== undefined; item = items[cursor++]) {
            try { await task(item) } catch { /* Each task records its own failure. */ }
        }
    }
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
}
