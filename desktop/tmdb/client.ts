import { setTimeout as delay } from 'node:timers/promises'
import type { Candidate, Episode, EpisodeGroup, Order, SeriesDetails } from '../shared/model.ts'
import { cleanTmdbQuery, rankCandidates } from './relevance.ts'

export interface JanusConfiguration {
    url: string
    applicationId: string
    callerKey: string
}

type JsonObject = Record<string, unknown>
const obj = (value: unknown): JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {}
const list = (value: unknown): JsonObject[] => Array.isArray(value) ? value.filter(item => item && typeof item === 'object').map(obj) : []
const int = (value: unknown): number | null => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
const str = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
const language = 'language=en-US'
const orders = [null, 'aired', 'absolute', 'dvd', 'digital', 'storyArc', 'production', 'tv'] as const
const orderOf = (value: JsonObject): number => int(value.order) ?? 0
const maxQuotaWait = 60_000
const maxAttempts = 3

/** A TMDB image URL of the given size, or null unless `path` is a plain image path. */
function image(path: unknown, size: 'w300' | 'w342' | 'w780'): string | null {
    const value = str(path)
    return /^\/[a-z\d_.-]+$/iu.test(value) ? `https://image.tmdb.org/t/p/${size}${value}` : null
}

/** The French overview from a details page's `translations`, for a French interface; names stay English for Plex. */
function frenchOverview(item: JsonObject): Pick<Candidate, 'overviews'> {
    const french = list(obj(item.translations).translations).find(entry => entry.iso_639_1 === 'fr')
    const text = str(obj(french?.data).overview).trim()
    return text ? { overviews: { fr: text.slice(0, 5000) } } : {}
}

function candidate(item: JsonObject, kind: Candidate['kind']): Candidate | null {
    const id = int(item.id)
    if (!id) return null
    const original = str(kind === 'series' ? item.original_name : item.original_title)
    const title = str(kind === 'series' ? item.name : item.title) || original
    if (!title) return null
    const date = str(kind === 'series' ? item.first_air_date : item.release_date)
    return {
        id, kind, title, original, year: /^\d{4}-/u.test(date) ? Number(date.slice(0, 4)) : null,
        overview: str(item.overview),
        ...frenchOverview(item),
        poster: image(item.poster_path, 'w342'), backdrop: image(item.backdrop_path, 'w780'),
        // Only a series' own page carries its counts (not a search result): absent means unknown, never zero.
        ...(kind === 'series' && int(item.number_of_seasons) ? { seasons: int(item.number_of_seasons)! } : {}),
        ...(kind === 'series' && int(item.number_of_episodes) ? { episodes: int(item.number_of_episodes)! } : {}),
    }
}

function episode(item: JsonObject, season: number | null, number: number | null, withAired = false): Episode[] {
    const id = int(item.id)
    const airedSeason = int(item.season_number)
    const airedNumber = int(item.episode_number)
    return id !== null && season !== null && number !== null
        ? [{
            id, season, number, title: str(item.name) || 'Untitled episode', date: str(item.air_date) || null,
            still: image(item.still_path, 'w300'),
            ...(withAired && airedSeason !== null && airedNumber !== null ? { aired: { season: airedSeason, number: airedNumber } } : {}),
        }] : []
}

const specialsName = /^(?:specials?|extras?|bonus(?:es)?|sp[eé]ciaux|[eé]pisodes sp[eé]ciaux|ova)\b/iu
const seasonName = /\b(?:season|saison|series|staffel|temporada|stagione)\s*(\d{1,3})\b/iu

/**
 * Season numbers for the groups of a TMDB episode group. A Specials group is season 0. Other groups use the
 * season number in their names when every name carries a distinct one, otherwise their position.
 */
export function groupSeasons(groups: JsonObject[]): Map<JsonObject, number> {
    const isSpecial = (group: JsonObject) => specialsName.test(str(group.name))
        || (list(group.episodes).length > 0 && list(group.episodes).every(item => int(item.season_number) === 0))
    const regular = groups.filter(group => !isSpecial(group))
    const named = regular.map(group => {
        const number = Number(seasonName.exec(str(group.name))?.[1])
        return Number.isSafeInteger(number) && number > 0 ? number : null
    })
    const useNames = named.every(number => number !== null) && new Set(named).size === named.length
    const seasons = new Map<JsonObject, number>(groups.filter(isSpecial).map(group => [group, 0]))
    regular.forEach((group, index) => seasons.set(group, useNames ? named[index]! : index + 1))
    return seasons
}

export interface TmdbClientOptions {
    /** Wait before the single retry that follows a network-level failure. Janus retries upstream errors itself. */
    retryDelay?: number
}

function checkIdentity(identity: Pick<Candidate, 'id' | 'kind'>): void {
    if (!Number.isSafeInteger(identity.id) || identity.id < 1 || !['series', 'movie'].includes(identity.kind)) throw new Error('TMDB_ID_INVALID')
}

export class TmdbClient {
    private nextRequest = 0
    private interval = 20
    private minimumInterval = 20
    private retryAt = 0
    private quotaError = new Error('TMDB_HTTP_429')
    private readonly quotaListeners = new Set<() => void>()
    private inFlight = 0
    private readonly waiting: (() => void)[] = []

    private readonly retryDelay: number

    constructor(private readonly config: JanusConfiguration | null, private readonly transport: typeof fetch = fetch, options: TmdbClientOptions = {}) {
        this.retryDelay = options.retryDelay ?? 500
    }

    get quotaRetryAt(): number { return this.retryAt }

    onQuotaPause(listener: () => void): () => void {
        this.quotaListeners.add(listener)
        return () => { this.quotaListeners.delete(listener) }
    }

    private async acquire(signal?: AbortSignal): Promise<void> {
        signal?.throwIfAborted()
        if (this.inFlight < 6) { this.inFlight++; return }
        await new Promise<void>((resolve, reject) => {
            const resume = () => { signal?.removeEventListener('abort', abort); resolve() }
            const abort = () => {
                const index = this.waiting.indexOf(resume)
                if (index >= 0) this.waiting.splice(index, 1)
                reject(signal?.reason)
            }
            this.waiting.push(resume)
            signal?.addEventListener('abort', abort, { once: true })
        })
    }

    private async schedule(deadline: number, signal?: AbortSignal): Promise<void> {
        for (;;) {
            signal?.throwIfAborted()
            const now = Date.now()
            if (this.retryAt > now && this.retryAt > deadline) throw this.quotaError
            const start = Math.max(this.retryAt, this.nextRequest)
            if (start <= now) {
                this.nextRequest = now + Math.max(this.interval, this.minimumInterval)
                return
            }
            await delay(start - now, undefined, { signal })
        }
    }

    private pauseQuota(until: number): void {
        if (until <= this.retryAt) return
        this.retryAt = until
        for (const listener of this.quotaListeners) listener()
    }

    private recordQuota(headers: Headers, status: number, attempt: number): void {
        const now = Date.now()
        const enteringCooldown = this.retryAt <= now
        const rawRemaining = headers.get('x-janus-ratelimit-remaining')
        const remaining = rawRemaining === null ? Number.NaN : Number(rawRemaining)
        const reset = Number(headers.get('x-janus-ratelimit-reset')) * 1000
        if (Number.isFinite(reset) && reset > now && Number.isFinite(remaining)) {
            if (remaining === 0) this.pauseQuota(reset)
            else if (remaining > 0) this.interval = Math.min(5000, Math.max(20, (reset - now) / remaining))
        }
        if (status !== 429) return
        if (enteringCooldown) this.minimumInterval = Math.min(1000, Math.max(100, this.minimumInterval * 2))
        const retry = headers.get('retry-after')?.trim() ?? ''
        const until = /^\d+$/u.test(retry) ? now + Number(retry) * 1000 : Date.parse(retry)
        this.pauseQuota(Number.isFinite(until) && until > now ? until : now + 1000 * 2 ** attempt)
    }

    private async get(route: string, optional = false, signal?: AbortSignal): Promise<JsonObject> {
        if (!this.config) throw new Error('JANUS_NOT_CONFIGURED')
        const { url, applicationId, callerKey } = this.config
        const deadline = Date.now() + maxQuotaWait
        await this.acquire(signal)
        try {
            let networkRetried = false
            for (let attempt = 0; ; attempt++) {
                await this.schedule(deadline, signal)
                let response: Response
                try {
                    response = await this.transport(url.replace(/\/+$/u, '') + '/gateway/tmdb-v3/' + route, {
                        headers: { 'X-Janus-Application-Id': applicationId, 'X-Janus-Api-Key': callerKey, Accept: 'application/json' },
                        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(40_000)]) : AbortSignal.timeout(40_000), redirect: 'error',
                    })
                } catch {
                    signal?.throwIfAborted()
                    // Janus retries the upstream API; only a reset or timeout before Janus answered earns one more try.
                    if (networkRetried) throw new Error('JANUS_UNAVAILABLE')
                    networkRetried = true
                    attempt--
                    await delay(this.retryDelay, undefined, { signal })
                    continue
                }
                if (response.ok) {
                    this.recordQuota(response.headers, response.status, attempt)
                    return obj(await response.json().catch(() => { throw new Error('TMDB_RESPONSE_INVALID') }))
                }
                const correlation = response.headers.get('x-janus-correlation-id') ?? ''
                // The message is a stable code; the correlation id stays available for diagnostics only.
                const error = Object.assign(new Error(`TMDB_HTTP_${response.status}`),
                    /^[\w-]{1,128}$/u.test(correlation) ? { correlation } : {})
                if (response.status === 429) this.quotaError = error
                this.recordQuota(response.headers, response.status, attempt)
                await response.body?.cancel().catch(() => {})
                if (optional && response.status === 404 && !response.headers.get('content-type')?.includes('application/problem+json')) return {}
                if (response.status !== 429 || attempt + 1 >= maxAttempts) throw error
            }
        } finally {
            const queued = this.waiting.shift()
            if (queued) queued()
            else this.inFlight--
        }
    }

    async status(): Promise<string> {
        if ((await this.get('authentication')).success !== true) throw new Error('TMDB_RESPONSE_INVALID')
        return 'TMDB_CONNECTED'
    }

    async search(query: string, kind: 'series' | 'movie' | 'both', year: number | null, signal?: AbortSignal): Promise<Candidate[]> {
        const title = cleanTmdbQuery(query)
        if (!title || title.length > 300 || !['series', 'movie', 'both'].includes(kind)) return []
        const kinds: Candidate['kind'][] = kind === 'both' ? ['series', 'movie'] : [kind]
        const response = await Promise.all(kinds.map(async type => {
            const endpoint = type === 'series' ? 'tv' : 'movie'
            const id = /^(?:(?:tmdb\s*[:#-]?|id\s*[:#-]?)\s*)?(\d+)$/iu.exec(title)?.[1]
                ?? /^https?:\/\/(?:www\.)?themoviedb\.org\/(?:tv|movie)\/(\d+)/iu.exec(title)?.[1]
            const queryString = new URLSearchParams({ query: title, include_adult: 'false', language: 'en-US' })
            if (year && int(year) !== null) queryString.set(type === 'series' ? 'first_air_date_year' : 'primary_release_year', String(year))
            const payload = id ? [await this.get(`${endpoint}/${id}?${language}`, true, signal)]
                : list((await this.get(`search/${endpoint}?${queryString}`, false, signal)).results)
            return payload.flatMap(item => {
                const match = candidate(item, type)
                return match ? [match] : []
            })
        }))
        return rankCandidates(response.flat(), title, kind === 'both' ? 'unknown' : kind, year).map(item => item.candidate)
    }

    async details(identity: Candidate, order: Order, selectedGroup: string, signal?: AbortSignal): Promise<SeriesDetails> {
        const get = (route: string, optional = false) => this.get(route, optional, signal)
        checkIdentity(identity)
        if (!orders.includes(order)) throw new Error('TMDB_ORDER_INVALID')
        const { id } = identity
        if (identity.kind === 'movie') {
            const canonical = candidate(await get(`movie/${id}?${language}&append_to_response=translations`), 'movie')
            if (!canonical) throw new Error('TMDB_RESPONSE_INVALID')
            return { identity: canonical, groups: [], episodes: [] }
        }
        const series = await get(`tv/${id}?${language}&append_to_response=episode_groups,translations`)
        const canonical = candidate(series, 'series')
        if (!canonical) throw new Error('TMDB_RESPONSE_INVALID')
        const index = series.episode_groups === undefined
            ? await get(`tv/${id}/episode_groups`, true) : obj(series.episode_groups)
        const grouped: EpisodeGroup[] = list(index.results).sort((a, b) => orderOf(a) - orderOf(b)).flatMap(group => {
            const id = str(group.id)
            const order = orders[int(group.type) ?? 0]
            return id && order ? [{ id, name: str(group.name) || order, order }] : []
        })
        const groups: EpisodeGroup[] = [{ id: '', name: 'Aired', order: 'aired' }, ...grouped]
        if (order === 'aired' && !selectedGroup) {
            const numbers = [...new Set(list(series.seasons).flatMap(season => {
                const number = int(season.season_number)
                return number === null ? [] : [number]
            }))].sort((a, b) => a - b)
            const episodes: Episode[] = []
            for (let offset = 0; offset < numbers.length; offset += 20) {
                const batch = numbers.slice(offset, offset + 20).map(number => 'season/' + number)
                const data = await get(`tv/${id}?${language}&append_to_response=${batch.join(',')}`)
                for (const season of batch) {
                    const payload = data[season] === undefined ? await get(`tv/${id}/${season}?${language}`) : obj(data[season])
                    episodes.push(...list(payload.episodes).flatMap(item => episode(item, int(item.season_number), int(item.episode_number))))
                }
            }
            return { identity: canonical, groups, episodes }
        }
        const chosen = grouped.find(group => group.order === order && (!selectedGroup || group.id === selectedGroup))
        if (!chosen) return { identity: canonical, groups, episodes: [], orderUnavailable: true }
        const data = await get(`tv/episode_group/${encodeURIComponent(chosen.id)}?${language}`)
        let absolute = 0
        const ordered = list(data.groups).sort((a, b) => orderOf(a) - orderOf(b))
        const seasons = groupSeasons(ordered)
        const episodes = ordered.flatMap(group =>
            list(group.episodes).sort((a, b) => orderOf(a) - orderOf(b)).flatMap(item => {
                if (int(item.id) === null) return []
                if (int(item.season_number) === 0) return episode(item, 0, int(item.episode_number) ?? orderOf(item) + 1, true)
                const season = seasons.get(group) ?? 0
                if (season === 0) return episode(item, 0, orderOf(item) + 1, true)
                return order === 'absolute' ? episode(item, 1, ++absolute, true) : episode(item, season, orderOf(item) + 1, true)
            }),
        )
        return { identity: canonical, groups, episodes }
    }
}
