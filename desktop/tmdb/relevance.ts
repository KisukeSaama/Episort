import type { Candidate, MediaKind } from '../shared/model.ts'
import { keepOpeningNumber } from '../domain/filename.ts'

const yearSuffix = /[\s(\[]+((?:19|20)\d{2})[\s)\]]*$/u
const roman: Record<string, number> = { ii: 2, iii: 3, iv: 4, vi: 6, vii: 7, viii: 8, ix: 9 }
const stop = /^(?:s\d{1,2}(?:e\d{1,3})?|e\d{1,3}|(?:19|20)\d{2}|720p|1080p|2160p|4320p|4k|8k|bluray|bdrip|brrip|webrip|webdl|web|hdtv|dvdrip|x264|x265|h264|h265|hevc|av1|multi|multilang|vf|vf2|vff|vfi|vostfr|aac|ac3|eac3|dts|truehd|atmos|hdr|hdr10|hdr10plus|dolby|vision|remux|proper|repack|internal)$/iu

/** A title to search. Digits alone are a title ("1923", "24"); a TMDB number is written "tmdb:123". */
export function cleanTmdbQuery(value: string): string {
    const raw = value.trim().replace(/\.(?:avi|mp4|mkv|mov|wmv|m4v)$/iu, '')
    if (/^(?:tmdb|id)\s*[:#-]?\s*\d+$/iu.test(raw) || /^https?:\/\//iu.test(raw)) return raw
    const normalized = keepOpeningNumber(raw).replace(/[._]+/gu, ' ').replace(/[([{].*?[)\]}]/gu, ' ')
        .replace(/[()[\]{}-]+/gu, ' ').replace(/\s+/gu, ' ').trim()
    const words = normalized.split(' ')
    const end = words.findIndex(word => stop.test(word.replace(/^[^a-z\d]+|[^a-z\d]+$/giu, '')))
    return end > 0 ? words.slice(0, end).join(' ') : normalized
}

function normalizedTitle(title: string): string {
    return title.replace(yearSuffix, '').normalize('NFD').replace(/\p{M}/gu, '')
        .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/([aeiouy])\1+/gu, '$1')
}

function sequel(title: string): number {
    if (!title.includes(' ')) return 1
    const suffix = title.split(' ').at(-1) ?? ''
    const number = /^\d{1,2}$/u.test(suffix) ? Number(suffix) : roman[suffix] ?? 1
    return number >= 2 && number <= 20 ? number : 1
}

function similarity(left: string, right: string): number {
    if (!left || !right) return 0
    if (left === right) return 1
    const costs = Array.from({ length: right.length + 1 }, (_, index) => index)
    for (let i = 1; i <= left.length; i++) {
        let diagonal = costs[0]!
        costs[0] = i
        for (let j = 1; j <= right.length; j++) {
            const above = costs[j]!
            costs[j] = Math.min(costs[j - 1]! + 1, above + 1, diagonal + Number(left[i - 1] !== right[j - 1]))
            diagonal = above
        }
    }
    const score = 1 - costs[right.length]! / Math.max(left.length, right.length)
    if (sequel(left) !== sequel(right)) return Math.min(score, .62)
    if (left.includes(right) || right.includes(left)) {
        const ratio = Math.min(left.length, right.length) / Math.max(left.length, right.length)
        return Math.max(score, ratio >= .8 ? .9 : .72)
    }
    return score
}

export function rankCandidates(pool: Candidate[], title: string, kind: MediaKind, year: number | null) {
    const query = normalizedTitle(title)
    const names = (candidate: Candidate) => [normalizedTitle(candidate.title), normalizedTitle(candidate.original)]
    return pool.map((candidate, rank) => {
        const [canonical, alias] = names(candidate)
        const base = Math.max(similarity(query, canonical!), Math.min(.98, similarity(query, alias!)))
        const typeBoost = kind === 'unknown' || kind === candidate.kind ? .05 : -.1
        const delta = year && candidate.year ? Math.abs(year - candidate.year) : null
        const yearBoost = delta === null ? 0 : delta === 0 ? .06 : delta === 1 ? .02 : -.15
        const score = Math.max(0, Math.min(1, base + typeBoost + Math.max(0, .04 - rank * .01) + yearBoost))
        // A namesake leaves the choice to the user, unless the name's year is this candidate's and not the other's
        // (an entry without a first air date is not of that year either).
        const ambiguous = !!query && names(candidate).includes(query) && pool.some(other =>
            (other.id !== candidate.id || other.kind !== candidate.kind) && names(other).includes(query)
            && !(year && candidate.year === year && other.year !== year))
        return { candidate, score, sameYear: !!year && candidate.year === year, automatic: score >= .85 && !ambiguous && (kind === candidate.kind || kind === 'unknown') }
    }).sort((a, b) => b.score - a.score || Number(b.sameYear) - Number(a.sameYear))
        .map(({ sameYear: _sameYear, ...ranked }) => ranked)
}

/**
 * TMDB's answers for a detected title, best first. The detected kind is searched first and the other one when it gives
 * nothing. When that kind is only a guess and no title fits for certain, films and series are offered together and the
 * user picks: nothing is then matched automatically. `guessedFrom` is then the file name, whose number belongs to the
 * film's title ("Apollo 13"); null when the kind is certain.
 */
export async function findCandidates(
    query: string, kind: MediaKind, year: number | null, guessedFrom: string | null, search: (query: string, kind: Candidate['kind']) => Promise<Candidate[]>,
): Promise<ReturnType<typeof rankCandidates>> {
    if (kind !== 'series' && kind !== 'movie') {
        return rankCandidates((await Promise.all([search(query, 'series'), search(query, 'movie')])).flat(), query, kind, year)
    }
    const own = await search(query, kind)
    const ranked = rankCandidates(own, query, kind, year)
    const best = ranked[0]
    // A guess is only settled alone when the year in the name, if any, agrees: "Area 51 (2015)" is not the series "Area".
    if (best && (guessedFrom === null || (best.automatic && (!year || best.candidate.year === year)))) return ranked
    const otherKind = kind === 'series' ? 'movie' : 'series'
    if (guessedFrom === null) return rankCandidates(await search(query, otherKind), query, kind, year)
    let words = cleanTmdbQuery(guessedFrom) || query
    let other = await search(words, otherKind)
    if (!other.length && words !== query) other = await search(words = query, otherKind)
    return [...rankCandidates(other, words, 'unknown', year), ...rankCandidates(own, query, 'unknown', year)]
        .sort((a, b) => b.score - a.score).map(item => ({ ...item, automatic: false }))
}
