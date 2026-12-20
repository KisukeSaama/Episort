import type { Candidate, Episode, EpisodeGroup, Order, SeriesDetails } from '../shared/model.ts'
import { keyFor } from '../domain/filename.ts'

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

function candidate(item: JsonObject, kind: Candidate['kind']): Candidate | null {
    const id = int(item.id)
    if (!id) return null
    const original = str(kind === 'series' ? item.original_name : item.original_title)
    const title = str(kind === 'series' ? item.name : item.title) || original
    if (!title) return null
    const date = str(kind === 'series' ? item.first_air_date : item.release_date)
    const posterPath = str(item.poster_path)
    return {
        id, kind, title, original, year: /^\d{4}-/u.test(date) ? Number(date.slice(0, 4)) : null,
        overview: str(item.overview),
        poster: /^\/[a-z\d_.-]+$/iu.test(posterPath) ? 'https://image.tmdb.org/t/p/w342' + posterPath : null,
    }
}

function episode(item: JsonObject, season: number | null, number: number | null): Episode[] {
    const id = int(item.id)
    return id !== null && season !== null && number !== null
        ? [{ id, season, number, title: str(item.name) || 'Untitled episode', date: str(item.air_date) || null }] : []
}

function checkIdentity(identity: Pick<Candidate, 'id' | 'kind'>): void {
    if (!Number.isSafeInteger(identity.id) || identity.id < 1 || !['series', 'movie'].includes(identity.kind)) throw new Error('TMDB_ID_INVALID')
}

export class TmdbClient {
    private nextRequest = 0
    private interval = 20
    private retryAt = 0
    private inFlight = 0
    private readonly waiting: (() => void)[] = []

    constructor(private readonly config: JanusConfiguration | null, private readonly transport: typeof fetch = fetch) {}

    private async schedule(): Promise<void> {
        if (this.inFlight >= 6) await new Promise<void>(resolve => this.waiting.push(resolve))
        else this.inFlight++
        const now = Date.now()
        const start = Math.max(now, this.nextRequest)
        this.nextRequest = start + this.interval
        if (start > now) await new Promise<void>(resolve => setTimeout(resolve, start - now))
    }

    private recordQuota(headers: Headers): void {
        const remaining = headers.get('x-janus-ratelimit-remaining')
        const reset = Number(headers.get('x-janus-ratelimit-reset'))
        if (remaining !== null && Number.isFinite(reset) && reset * 1000 > Date.now()) {
            this.interval = Math.min(5000, Math.max(20, (reset * 1000 - Date.now()) / Math.max(1, Number(remaining))))
        }
        const retry = headers.get('retry-after')
        if (!retry) return
        const until = /^\d+$/u.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry)
        if (Number.isFinite(until) && until > Date.now()) this.retryAt = until
    }

    private async get(route: string, optional = false): Promise<JsonObject> {
        if (!this.config) throw new Error('JANUS_NOT_CONFIGURED')
        const { url, applicationId, callerKey } = this.config
        await this.schedule()
        try {
            const retryIn = Math.ceil((this.retryAt - Date.now()) / 1000)
            if (retryIn > 0) throw new Error(`TMDB_HTTP_429 (${retryIn})`)
            let response: Response
            try {
                response = await this.transport(url.replace(/\/+$/u, '') + '/gateway/tmdb-v3/' + route, {
                    headers: { 'X-Janus-Application-Id': applicationId, 'X-Janus-Api-Key': callerKey, Accept: 'application/json' },
                    signal: AbortSignal.timeout(40_000), redirect: 'error',
                })
            } catch { throw new Error('JANUS_UNAVAILABLE') }
            this.recordQuota(response.headers)
            if (!response.ok) {
                await response.body?.cancel().catch(() => {})
                if (optional && response.status === 404 && !response.headers.get('content-type')?.includes('application/problem+json')) return {}
                const correlation = response.headers.get('x-janus-correlation-id') ?? ''
                const retry = response.headers.get('retry-after') ?? ''
                const suffix = [/^[\w-]{1,128}$/u.test(correlation) ? correlation : '', /^\d{1,8}$/u.test(retry) ? retry : ''].filter(Boolean).join(' / ')
                throw new Error(`TMDB_HTTP_${response.status}${suffix ? ' (' + suffix + ')' : ''}`)
            }
            return obj(await response.json().catch(() => { throw new Error('TMDB_RESPONSE_INVALID') }))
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

    async search(query: string, kind: 'series' | 'movie' | 'both', year: number | null): Promise<Candidate[]> {
        const title = query.trim()
        if (!title || title.length > 300 || !['series', 'movie', 'both'].includes(kind)) return []
        const kinds: Candidate['kind'][] = kind === 'both' ? ['series', 'movie'] : [kind]
        const response = await Promise.all(kinds.map(async type => {
            const endpoint = type === 'series' ? 'tv' : 'movie'
            const id = /^(?:(?:tmdb\s*[:#-]?|id\s*[:#-]?)\s*)?(\d+)$/iu.exec(title)?.[1]
                ?? /^https?:\/\/(?:www\.)?themoviedb\.org\/(?:tv|movie)\/(\d+)/iu.exec(title)?.[1]
            const queryString = new URLSearchParams({ query: title, include_adult: 'false', language: 'en-US' })
            if (year && int(year) !== null) queryString.set(type === 'series' ? 'first_air_date_year' : 'primary_release_year', String(year))
            const payload = id ? [await this.get(`${endpoint}/${id}?${language}`, true)]
                : list((await this.get(`search/${endpoint}?${queryString}`)).results)
            return payload.flatMap(item => {
                const match = candidate(item, type)
                return match ? [match] : []
            })
        }))
        return response.flat().sort((a, b) => score(b, title, year) - score(a, title, year))
    }

    async details(identity: Candidate, order: Order, selectedGroup: string): Promise<SeriesDetails> {
        checkIdentity(identity)
        if (!orders.includes(order)) throw new Error('TMDB_ORDER_INVALID')
        const { id } = identity
        if (identity.kind === 'movie') {
            const canonical = candidate(await this.get(`movie/${id}?${language}`), 'movie')
            if (!canonical) throw new Error('TMDB_RESPONSE_INVALID')
            return { identity: canonical, groups: [], episodes: [] }
        }
        const series = await this.get(`tv/${id}?${language}&append_to_response=episode_groups`)
        const canonical = candidate(series, 'series')
        if (!canonical) throw new Error('TMDB_RESPONSE_INVALID')
        const index = series.episode_groups === undefined
            ? await this.get(`tv/${id}/episode_groups`, true) : obj(series.episode_groups)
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
                const data = await this.get(`tv/${id}?${language}&append_to_response=${batch.join(',')}`)
                for (const season of batch) {
                    const payload = data[season] === undefined ? await this.get(`tv/${id}/${season}?${language}`) : obj(data[season])
                    episodes.push(...list(payload.episodes).flatMap(item => episode(item, int(item.season_number), int(item.episode_number))))
                }
            }
            return { identity: canonical, groups, episodes }
        }
        const chosen = grouped.find(group => group.order === order && (!selectedGroup || group.id === selectedGroup))
        if (!chosen) return { identity: canonical, groups, episodes: [] }
        const data = await this.get(`tv/episode_group/${encodeURIComponent(chosen.id)}?${language}`)
        let absolute = 0
        const episodes = list(data.groups).sort((a, b) => orderOf(a) - orderOf(b)).flatMap(group =>
            list(group.episodes).sort((a, b) => orderOf(a) - orderOf(b)).flatMap(item => {
                if (int(item.id) === null) return []
                if (int(item.season_number) === 0) return episode(item, 0, int(item.episode_number) ?? orderOf(item) + 1)
                return order === 'absolute' ? episode(item, 1, ++absolute) : episode(item, orderOf(group) + 1, orderOf(item) + 1)
            }),
        )
        return { identity: canonical, groups, episodes }
    }
}

export function score(item: Candidate, title: string, year: number | null): number {
    const query = keyFor(title)
    const names = [item.title, item.original].map(keyFor).filter(Boolean)
    if (!query) return 0
    const titleScore = names.includes(query) ? 100 : names.some(name => name.includes(query) || query.includes(name)) ? 50 : 0
    return titleScore + (year && item.year ? (year === item.year ? 20 : -20) : 0)
}
