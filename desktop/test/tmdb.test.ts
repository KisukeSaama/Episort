import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { TmdbClient } from '../tmdb/client.ts'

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
