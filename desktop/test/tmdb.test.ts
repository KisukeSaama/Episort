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

test('legacy query cleaning keeps IDs and avoids an automatic match to the wrong sequel', () => {
    assert.equal(cleanTmdbQuery('Breaking.Bad.S01E01.1080p.WEB-DL.mkv'), 'Breaking Bad')
    assert.equal(cleanTmdbQuery('TMDB: 1396'), 'TMDB: 1396')
    const candidate: Candidate = { title: 'Le Flic de Hong Kong', original: '', kind: 'movie', id: 13, overview: '', year: 1985, poster: null }
    assert.equal(rankCandidates([candidate], 'Le Flic de Hong Kong 2', 'movie', null)[0]?.automatic, false)
    assert.equal(rankCandidates([candidate], 'Le Flic de Hong Kong', 'movie', 1985)[0]?.automatic, true)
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
        else if (route === 'tv/21') response.end(JSON.stringify({ ...series, ...(append === 'episode_groups' ? { episode_groups: groups } : {}) }))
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
        assert.deepEqual(aired.episodes, [{ id: 5, season: 1, number: 2, title: 'Pilot', date: '2020-03-01' }])
        assert.equal(aired.groups.length, 3)
        assert.deepEqual((await client.details(candidate, 'dvd', 'group-dvd')).episodes.map(item => [item.season, item.number]), [[3, 4]])
        assert.deepEqual((await client.details(candidate, 'absolute', '')).episodes.map(item => [item.season, item.number]), [[1, 1]])
        assert(calls.includes('tv/21:season/1') && calls.includes('tv/21/season/1'))
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
})
