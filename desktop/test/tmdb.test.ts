import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { TmdbClient } from '../tmdb/client.ts'
import { matchInventory } from '../tmdb/batch.ts'
import { cleanTmdbQuery, rankCandidates } from '../tmdb/relevance.ts'
import { groupFor, parseFilename } from '../domain/filename.ts'
import type { Candidate, MediaRow } from '../shared/model.ts'

function row(path: string): MediaRow {
    const parsed = parseFilename(path)
    return { ...parsed, path, group: groupFor({ ...parsed, path }), fileId: null, modified: 0,
        size: 1, extension: '.mkv', ignored: false }
}

test('a Janus 429 pauses concurrent requests and retries matching without losing groups', async () => {
    let received429 = 0
    const calls: { route: string; at: number }[] = []
    const series = ['First Show', 'Second Show', 'Third Show'].map((name, index) => ({ id: index + 21, name }))
    const request: typeof fetch = async input => {
        const url = new URL(String(input))
        const route = url.pathname.replace('/gateway/tmdb-v3/', '')
        calls.push({ route, at: Date.now() })
        if (calls.length === 1) {
            received429 = Date.now()
            return Response.json({}, { status: 429, headers: { 'Retry-After': '1' } })
        }
        if (route === 'search/tv') return Response.json({ results: series.filter(show => show.name === url.searchParams.get('query')) })
        const show = series.find(item => route === 'tv/' + item.id)!
        return Response.json({ ...show, episode_groups: { results: [] }, seasons: [{ season_number: 1 }],
            'season/1': { episodes: [{ id: show.id * 10, season_number: 1, episode_number: 1, name: 'Pilot' }] } })
    }
    const client = new TmdbClient({ url: 'http://localhost', applicationId: 'fixture', callerKey: 'fixture' }, request)
    const groups = series.map(show => row(show.name.replaceAll(' ', '.') + '.S01E01.mkv'))
    const inventory = Array.from({ length: 11_232 }, (_, index) => {
        const source = groups[index % groups.length]!
        return { ...source, path: `${index}/${source.path}` }
    })
    const matches = await matchInventory(inventory, client, AbortSignal.timeout(6000), () => {})
    assert.equal(matches.length, 3)
    assert(matches.every(match => match.automatic && match.details?.episodes[0]?.title === 'Pilot' && !match.error))
    assert.equal(calls.filter(call => call.route === 'search/tv').length, 4)
    assert(calls.slice(1).every(call => call.at - received429 >= 1000))
})

test('quota waits can be cancelled and a long Retry-After suppresses additional requests', async () => {
    let calls = 0
    const request: typeof fetch = async () => Response.json({}, { status: 429, headers: { 'Retry-After': ++calls === 1 ? '30' : '120' } })
    const settings = { url: 'http://localhost', applicationId: 'fixture', callerKey: 'fixture' }
    const client = new TmdbClient(settings, request)
    const cancellation = new AbortController()
    const stop = client.onQuotaPause(() => cancellation.abort())
    await assert.rejects(() => client.search('One Show', 'series', null, cancellation.signal), { name: 'AbortError' })
    stop()
    const secondClient = new TmdbClient(settings, request)
    const pending = ['Alpha', 'Baker', 'Compass', 'Dune', 'Evergreen'].map(name => row(`${name}.S01E01.mkv`))
    const result = await matchInventory(pending, secondClient, AbortSignal.timeout(2000), () => {})
    assert.equal(result.length, pending.length)
    assert(result.every(match => match.error === 'TMDB_HTTP_429'))
    await assert.rejects(() => secondClient.search('Two Show', 'series', null), /TMDB_HTTP_429/u)
    assert.equal(calls, 2)
})

test('batch matches ranked titles by group, preserves suggestions and isolates network failures', async () => {
    const calls: string[] = []
    const request: typeof fetch = async input => {
        const url = new URL(String(input))
        const route = url.pathname.replace('/gateway/tmdb-v3/', '')
        const query = url.searchParams.get('query') ?? ''
        calls.push(query ? route + ': ' + query : route)
        if (route === 'search/tv' && query === 'Example Show') {
            return Response.json({ results: [{ id: 24, name: 'Example Show Making Of' }, { id: 21, name: 'Example Show', poster_path: '/series.jpg' }] })
        }
        if (route === 'search/tv' && query === 'Same Name') {
            return Response.json({ results: [{ id: 41, name: 'Same Name' }, { id: 42, name: 'Same Name' }] })
        }
        if (route === 'search/tv' && query === 'Offline') return Response.json({}, { status: 503 })
        if (route === 'tv/21') return Response.json({ id: 21, name: 'Example Show', poster_path: '/series.jpg',
            seasons: [{ season_number: 1 }], episode_groups: { results: [] },
            'season/1': { episodes: [{ id: 1, season_number: 1, episode_number: 2, name: 'Second Episode' }] },
        })
        return Response.json({ results: [] })
    }
    const client = new TmdbClient({ url: 'http://localhost', applicationId: 'fixture', callerKey: 'fixture' }, request)
    const items = ['Example.Show.S01E02.1080p.mkv', 'Example.Show.S01E03.mkv', 'Same.Name.S01E01.mkv', 'Offline.S01E01.mkv'].map(row)
    const progress: number[] = []
    const matches = await matchInventory(items, client, AbortSignal.timeout(2000), (done, total) => { assert.equal(total, 3); progress.push(done) })
    assert.equal(matches.length, 3)
    const automatic = matches.find(match => match.candidate?.id === 21)
    assert.equal(automatic?.automatic, true)
    assert.equal(automatic?.candidate?.poster, 'https://image.tmdb.org/t/p/w342/series.jpg')
    assert.equal(automatic?.details?.episodes[0]?.title, 'Second Episode')
    const ambiguous = matches.find(match => match.candidates.some(item => item.id === 41))
    assert.equal(ambiguous?.automatic, false)
    assert.equal(ambiguous?.candidates.length, 2)
    assert.equal(matches.find(match => match.error)?.error, 'TMDB_HTTP_503')
    assert.equal(calls.filter(call => call === 'search/tv: Example Show').length, 1)
    assert.deepEqual(progress, [0, 1, 2, 3])
})

test('a bracketed number that opens a dated name belongs to the film title', () => {
    for (const name of ['(500) Days of Summer (2009).mkv', '(500).Days.of.Summer.2009.1080p.mkv']) {
        const parsed = parseFilename(name, 'Films')
        assert.deepEqual([parsed.title, parsed.kind, parsed.year, parsed.season, parsed.episodes], ['500 Days of Summer', 'movie', 2009, null, []])
    }
    assert.equal(cleanTmdbQuery('(500) Days of Summer'), '500 Days of Summer')
    assert.deepEqual(parseFilename('(12) Homecoming.mkv', 'Naruto').episodes, [12])
    assert.deepEqual(parseFilename('[Group] Show - 12 (2019).mkv').episodes, [12])
})

test('a title made of digits is a title, not a year nor a TMDB number', async () => {
    const read = (name: string, parent = '', grandparent = '') => { const { title, year } = parseFilename(name, parent, grandparent); return [title, year] }
    assert.deepEqual(read('1923.S01E01.1080p.mkv'), ['1923', null])
    assert.deepEqual(read('1923 S01E01.mkv', 'Season 01', '1923 (2022)'), ['1923', null])
    assert.deepEqual(read('1923 (2022) - S01E01.mkv'), ['1923', 2022])
    assert.deepEqual(read('1917.mkv'), ['1917', null])
    assert.deepEqual(read('Show 2019 S01E02.mkv'), ['Show', 2019])
    assert.deepEqual(read('2019.S01E01.mkv', 'Show'), ['Show', 2019])
    const calls: string[] = []
    const request: typeof fetch = async input => {
        const url = new URL(String(input))
        calls.push(url.pathname.replace('/gateway/tmdb-v3/', '') + ' ' + (url.searchParams.get('query') ?? ''))
        return Response.json({ results: [] })
    }
    const client = new TmdbClient({ url: 'http://localhost', applicationId: 'fixture', callerKey: 'fixture' }, request)
    await client.search('1923', 'series', null)
    await client.search('tmdb:1923', 'series', null)
    assert.deepEqual(calls, ['search/tv 1923', 'tv/1923 '])
})

test('a kind guessed from a lone number offers films and series, a certain episode only series', async () => {
    const calls: string[] = []
    const request: typeof fetch = async input => {
        const url = new URL(String(input))
        const route = url.pathname.replace('/gateway/tmdb-v3/', '')
        const query = url.searchParams.get('query')
        calls.push(route)
        return Response.json({ results: route === 'search/movie' ? query !== 'Apollo 13' ? [] : [{ id: 2, title: 'Apollo 13', release_date: '1995-01-01' }] : [{ id: 1, name: 'Apollo' }] })
    }
    const client = new TmdbClient({ url: 'http://localhost', applicationId: 'fixture', callerKey: 'fixture' }, request)
    const [guessed] = await matchInventory([row('Apollo 13 1995.mkv')], client, AbortSignal.timeout(2000), () => {})
    assert.deepEqual(guessed!.candidates.map(item => item.kind), ['movie', 'series'])
    assert.equal(guessed!.automatic, false)
    calls.length = 0
    const [certain] = await matchInventory([row('Apollo.S01E02.mkv')], client, AbortSignal.timeout(2000), () => {})
    assert.deepEqual(certain!.candidates.map(item => item.kind), ['series'])
    assert.deepEqual(calls.filter(route => route.startsWith('search/')), ['search/tv'])
})

test('legacy query cleaning keeps IDs and avoids an automatic match to the wrong sequel', () => {
    assert.equal(cleanTmdbQuery('Breaking.Bad.S01E01.1080p.WEB-DL.mkv'), 'Breaking Bad')
    assert.equal(cleanTmdbQuery('TMDB: 1396'), 'TMDB: 1396')
    const candidate: Candidate = { title: 'Le Flic de Hong Kong', original: '', kind: 'movie', id: 13, overview: '', year: 1985, poster: null }
    assert.equal(rankCandidates([candidate], 'Le Flic de Hong Kong 2', 'movie', null)[0]?.automatic, false)
    assert.equal(rankCandidates([candidate], 'Le Flic de Hong Kong', 'movie', 1985)[0]?.automatic, true)
})

test('the year in the name picks the one series of that year, even beside an undated entry of the same title', () => {
    const show = (id: number, year: number | null): Candidate => ({ id, kind: 'series', title: 'Doctor Who', original: 'Doctor Who', year, overview: '', poster: null, backdrop: null })
    // TMDB order: the 1963 series, the 2005 revival, a 2024 entry, and an entry without a first air date.
    const pool = [show(121, 1963), show(336982, null), show(57243, 2005), show(239770, 2024)]
    for (const [year, id] of [[2005, 57243], [1963, 121]] as const) {
        const [best] = rankCandidates(pool, 'Doctor Who', 'series', year)
        assert.equal(best?.candidate.id, id)
        assert.equal(best?.automatic, true)
    }
    // Without a year the title stays a question.
    assert.equal(rankCandidates(pool, 'Doctor Who', 'series', null)[0]?.automatic, false)
})

test('Janus headers, English metadata, append fallback and all three episode orders', async () => {
    const calls: string[] = []
    const series = { id: 21, name: 'Example Show', first_air_date: '2020-01-01', seasons: [{ season_number: 1 }] }
    const episode = { id: 5, season_number: 1, episode_number: 2, name: 'Pilot', air_date: '2020-03-01' }
    const groups = { results: [{ id: 'group-dvd', name: 'DVD', type: 3 }, { id: 'group-abs', name: 'Absolute', type: 2 }] }
    const server = createServer((request, response) => {
        const url = new URL(request.url ?? '/', 'http://localhost')
        const prefix = '/gateway/tmdb-v3/'
        if (!url.pathname.startsWith(prefix) || request.headers['x-janus-application-id'] !== 'fixture-app'
            || request.headers['x-janus-api-key'] !== 'fixture-key' || request.headers.authorization || request.headers.cookie) {
            response.writeHead(401).end()
            return
        }
        const route = url.pathname.slice(prefix.length)
        const append = url.searchParams.get('append_to_response')
        calls.push(route + (append ? ':' + append : ''))
        response.setHeader('content-type', 'application/json')
        if (route === 'authentication') response.end('{"success":true}')
        else if (url.searchParams.get('language') !== 'en-US') response.writeHead(400).end('{}')
        else if (route === 'search/tv') response.end(JSON.stringify({ results: [series] }))
        else if (route === 'tv/21') response.end(JSON.stringify({ ...series, ...(append === 'episode_groups,translations' ? {
            episode_groups: groups,
            translations: { translations: [{ iso_639_1: 'de', data: { overview: 'Eine Serie.' } }, { iso_639_1: 'fr', data: { overview: 'Une série.' } }] },
        } : {}) }))
        else if (route === 'tv/21/season/1') response.end(JSON.stringify({ episodes: [episode] }))
        else if (route.startsWith('tv/episode_group/group-')) {
            response.end(JSON.stringify({ groups: [{ order: 2, episodes: [{ ...episode, order: 3 }] }] }))
        } else response.writeHead(404).end('{}')
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
        const address = server.address()
        assert(address && typeof address !== 'string')
        const client = new TmdbClient({ url: 'http://127.0.0.1:' + address.port, applicationId: 'fixture-app', callerKey: 'fixture-key' })
        assert.equal(await client.status(), 'TMDB_CONNECTED')
        const [candidate] = await client.search('Example Show', 'series', 2020)
        assert(candidate)
        const aired = await client.details(candidate, 'aired', '')
        assert.deepEqual(aired.episodes, [{ id: 5, season: 1, number: 2, title: 'Pilot', date: '2020-03-01', still: null }])
        assert.equal(aired.groups.length, 3)
        // The French overview rides along the English details request: no extra call.
        assert.deepEqual(aired.identity.overviews, { fr: 'Une série.' })
        // A lone unnamed group is the first regular season whatever its raw TMDB order value.
        assert.deepEqual((await client.details(candidate, 'dvd', 'group-dvd')).episodes.map(item => [item.season, item.number]), [[1, 4]])
        assert.deepEqual((await client.details(candidate, 'absolute', '')).episodes.map(item => [item.season, item.number]), [[1, 1]])
        assert(calls.includes('tv/21:season/1') && calls.includes('tv/21/season/1'))
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
})
