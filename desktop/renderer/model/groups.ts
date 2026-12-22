import type { Candidate, GroupChoice, MediaRow } from '../../shared/model.ts'
import { choiceForRow } from '../../domain/episode-match.ts'
import { kindIsGuess, videoExtension } from '../../domain/filename.ts'
import { isIgnored, needsReview } from './rows.ts'
import type { MatchState, Preview } from './rows.ts'
import { fileName } from './paths.ts'

/**
 * error: TMDB did not answer; choice: several TMDB results fit; none: TMDB found nothing; review: matched but some
 * files have no episode or share a destination; searching: TMDB is still looking; ready: every file has its new name.
 */
export type CardState = 'error' | 'choice' | 'none' | 'review' | 'searching' | 'ready'

export interface GroupCard {
    id: string
    title: string
    kind: MediaRow['kind']
    year: number | null
    identity: Candidate | null
    poster: string | null
    files: number
    /** Files of the group that still need a look (no episode, shared destination). */
    review: number
    seasons: number[]
    state: CardState
    candidates: Candidate[]
    error: string | null
    sample: string
    /** Without a TMDB title, the kind is only a guess from the name: it is asked, never stated. */
    guess?: boolean
    /** Detected groups shown as this one line because they resolved to the same TMDB title (see mergeSameTitle). */
    members?: string[]
}

const severity: Record<CardState, number> = { error: 0, choice: 1, none: 2, review: 3, searching: 4, ready: 5 }
export const needsAction = (state: CardState) => severity[state] <= severity.review

/** One card per detected group: what TMDB found for it and what is left to do, the groups that need the user first. */
export function groupCards(
    rows: readonly MediaRow[], previews: ReadonlyMap<string, Preview>, choices: ReadonlyMap<string, GroupChoice>,
    matches: ReadonlyMap<string, MatchState>, matching: boolean,
): { cards: GroupCard[]; needs: number; ignored: number } {
    const groups = new Map<string, { rows: MediaRow[]; chosen: number; review: number; seasons: Set<number>; identity: Candidate | null }>()
    let ignored = 0
    for (const row of rows) {
        if (isIgnored(row)) { ignored++; continue }
        let group = groups.get(row.group)
        if (!group) { group = { rows: [], chosen: 0, review: 0, seasons: new Set(), identity: null }; groups.set(row.group, group) }
        group.rows.push(row)
        const choice = choiceForRow(choices, row)
        if (choice) { group.chosen++; group.identity ??= choice.identity }
        const preview = previews.get(row.path)
        if (preview && needsReview(preview.status) && preview.status !== 'choice' && preview.status !== 'none') group.review++
        const season = preview?.episodes[0]?.season ?? row.season
        if (season !== null && (choice?.identity.kind ?? row.kind) === 'series') group.seasons.add(season)
    }
    const cards: GroupCard[] = []
    for (const [id, group] of groups) {
        const first = group.rows[0]!
        const match = matches.get(id)
        const identity = group.identity ?? (match?.status === 'matched' ? match.candidate : null)
        let state: CardState
        if (group.chosen === group.rows.length || choices.has(id)) state = group.review ? 'review' : 'ready'
        else if (match?.status === 'error') state = 'error'
        else if (match?.status === 'choice' && match.candidates.length) state = 'choice'
        else if (match?.status === 'none' || (match?.status === 'choice' && !match.candidates.length)) state = 'none'
        // Without a TMDB identity a group cannot be sorted: it is only "searching" while a lookup really runs.
        else state = match?.status === 'searching' || (matching && (!match || match.status === 'matched')) ? 'searching' : 'none'
        cards.push({
            id, title: identity?.title || first.title || fileName(first.path).replace(videoExtension, ''), kind: identity?.kind ?? first.kind, // A file name shown as the title already carries its year.
            year: identity ? identity.year ?? first.year : first.title ? first.year : null,
            identity, poster: identity?.poster ?? null, files: group.rows.length, review: group.review,
            seasons: [...group.seasons].sort((a, b) => a - b), state, candidates: match?.candidates ?? [], error: match?.error ?? null,
            sample: first.path, guess: !identity && kindIsGuess(first),
        })
    }
    cards.sort((a, b) => severity[a.state] - severity[b.state] || a.title.localeCompare(b.title, undefined, { sensitivity: 'base', numeric: true }))
    return { cards, needs: cards.filter(card => needsAction(card.state)).length, ignored }
}

/**
 * Detected groups that resolved to the same TMDB title ("The.Office.US.S02E01" and "The.Office.S02E02" once both are
 * The Office (2005)) are one series in the library: the validation list shows them as one line, files and seasons
 * added up, and its actions apply to every member. Groups without a settled title are never merged.
 */
export function mergeSameTitle(cards: readonly GroupCard[]): GroupCard[] {
    const merged: GroupCard[] = []
    const byIdentity = new Map<string, GroupCard>()
    for (const card of cards) {
        const key = card.identity && (card.state === 'ready' || card.state === 'review') ? `${card.identity.kind}:${card.identity.id}` : null
        const existing = key ? byIdentity.get(key) : undefined
        if (!key || !existing) {
            const copy = { ...card, members: [card.id] }
            if (key) byIdentity.set(key, copy)
            merged.push(copy)
            continue
        }
        existing.members!.push(card.id)
        existing.files += card.files
        existing.review += card.review
        existing.seasons = [...new Set([...existing.seasons, ...card.seasons])].sort((a, b) => a - b)
        if (severity[card.state] < severity[existing.state]) existing.state = card.state
    }
    return merged
}

/** "S01", "S01 à S03" style ranges are built by the screen; this keeps the numbers compact: [1,2,3,5] -> "1-3, 5". */
export function seasonRanges(seasons: readonly number[]): string {
    const parts: string[] = []
    for (let index = 0; index < seasons.length; index++) {
        const start = seasons[index]!
        let end = start
        while (seasons[index + 1] === end + 1) end = seasons[++index]!
        parts.push(start === end ? String(start) : `${start}-${end}`)
    }
    return parts.join(', ')
}

/** The answers a question shows: the best ones, always with a film and a series when TMDB found both. */
export function offeredCandidates(candidates: readonly Candidate[], limit = 3): Candidate[] {
    const offered = candidates.slice(0, limit)
    const other = candidates.slice(limit).find(candidate => offered.every(item => item.kind !== candidate.kind))
    return other ? [...offered.slice(0, limit - 1), other] : offered
}

export interface QuestionQueue {
    /** The group to ask about now, or null when every question is answered or passed. */
    current: GroupCard | null
    /** 1-based position of the current question among every question asked so far. */
    index: number
    total: number
    /** Questions still without an answer, passed ones included: the badge of the Sort item in the sidebar. */
    open: number
    /** Questions passed and still unanswered: their files stay where they are unless answered. */
    passed: GroupCard[]
    /** Every group asked so far plus the new ones, in asking order (for noteAsked). */
    order: string[]
}

/**
 * One question at a time. Groups needing the user are asked in the order they first came; an answered group leaves
 * the queue but keeps its place in the count, so "2 of 5" never jumps back. A group whose answer raised a new
 * question (a chosen series with files left without an episode) is asked again at its own place.
 */
export function questionQueue(cards: readonly GroupCard[], asked: readonly string[], passed: ReadonlySet<string>): QuestionQueue {
    const open = new Map(cards.filter(card => needsAction(card.state)).map(card => [card.id, card]))
    const known = new Set(asked)
    const order = [...asked, ...[...open.keys()].filter(id => !known.has(id))]
    const position = order.findIndex(id => open.has(id) && !passed.has(id))
    return {
        current: position < 0 ? null : open.get(order[position]!)!,
        index: position + 1, total: order.length, order, open: order.filter(id => open.has(id)).length,
        passed: order.filter(id => open.has(id) && passed.has(id)).map(id => open.get(id)!),
    }
}

export interface LeftOut {
    id: string
    title: string
    files: number
}

/** Groups with files the user left out (not the extras Episort never sorts), so they can be put back. */
export function leftOutGroups(rows: readonly MediaRow[]): LeftOut[] {
    const groups = new Map<string, LeftOut>()
    for (const row of rows) {
        if (!row.ignored || row.kind === 'extra') continue
        const group = groups.get(row.group)
        if (group) group.files++
        else groups.set(row.group, { id: row.group, title: row.title || fileName(row.path), files: 1 })
    }
    return [...groups.values()].sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base', numeric: true }))
}
