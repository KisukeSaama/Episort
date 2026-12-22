import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TmdbClient } from '../tmdb/client.ts'
import { indexEpisodes, matchEpisodes } from '../domain/episode-match.ts'
import { makePlan } from '../domain/plan.ts'
import type { Candidate, Episode, GroupChoice, MediaRow } from '../shared/model.ts'
import { Workspace, localFileSystem } from '../filesystem/workspace.ts'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const config = { url: 'http://localhost', applicationId: 'fixture', callerKey: 'fixture' }
const candidate: Candidate = { id: 21, kind: 'series', title: 'Example Show', original: '', overview: '', year: 2020, poster: null }

function item(id: number, season: number, number: number, order: number) {
    return { id, season_number: season, episode_number: number, name: `Episode ${id}`, order }
}

function server(groupsPayload: unknown): typeof fetch {
    return async input => {
        const route = new URL(String(input)).pathname.replace('/gateway/tmdb-v3/', '')
        if (route === 'tv/21') return Response.json({ id: 21, name: 'Example Show', seasons: [], episode_groups: { results: [{ id: 'g', name: 'DVD', type: 3 }, { id: 'a', name: 'Absolute', type: 2 }] } })
        if (route === 'tv/episode_group/g' || route === 'tv/episode_group/a') return Response.json(groupsPayload)
        return Response.json({}, { status: 404 })
    }
}

test('episode-group seasons follow Specials and season names, not the raw group order', async () => {
    const withSpecials = { groups: [
        { name: 'Specials', order: 0, episodes: [item(1, 0, 1, 0)] },
        { name: 'Season 1', order: 1, episodes: [item(2, 1, 1, 0), item(3, 1, 2, 1)] },
        { name: 'Season 2', order: 2, episodes: [item(4, 2, 1, 0)] },
    ] }
    const dvd = await new TmdbClient(config, server(withSpecials)).details(candidate, 'dvd', 'g')
    assert.deepEqual(dvd.episodes.map(entry => [entry.id, entry.season, entry.number]), [[1, 0, 1], [2, 1, 1], [3, 1, 2], [4, 2, 1]])
    const withoutSpecials = { groups: [
        { name: 'Volume One', order: 0, episodes: [item(2, 1, 1, 0)] },
        { name: 'Volume Two', order: 1, episodes: [item(4, 1, 2, 0)] },
    ] }
    const volumes = await new TmdbClient(config, server(withoutSpecials)).details(candidate, 'dvd', 'g')
    assert.deepEqual(volumes.episodes.map(entry => [entry.id, entry.season, entry.number]), [[2, 1, 1], [4, 2, 1]])
    const absolute = await new TmdbClient(config, server(withSpecials)).details(candidate, 'absolute', '')
    assert.deepEqual(absolute.episodes.map(entry => [entry.id, entry.season, entry.number, entry.aired]),
        [[1, 0, 1, { season: 0, number: 1 }], [2, 1, 1, { season: 1, number: 1 }], [3, 1, 2, { season: 1, number: 2 }], [4, 1, 3, { season: 2, number: 1 }]])
})

test('an order without a matching episode group is reported, not silently unassigned', async () => {
    const client = new TmdbClient(config, server({ groups: [] }))
    const details = await client.details(candidate, 'digital', '')
    assert.equal(details.orderUnavailable, true)
    const root = await mkdtemp(join(tmpdir(), 'episort-order-'))
    try {
        await writeFile(join(root, 'Example.Show.S01E01.mkv'), 'synthetic')
        const workspace = await Workspace.open(root, localFileSystem)
        const info = (await workspace.inspect('Example.Show.S01E01.mkv'))!
        const row: MediaRow = {
            title: 'Example Show', kind: 'series', season: 1, episodes: [1], absolute: null, airDate: null, year: null, episodeTitle: '',
            label: '', warnings: [], confidence: 1, path: 'Example.Show.S01E01.mkv', size: info.size, modified: info.modified, fileId: info.id,
            extension: '.mkv', group: 'g', ignored: false,
        }
        const choice: GroupChoice = { group: 'g', identity: candidate, order: 'digital', episodeGroup: '' }
        const plan = await makePlan(workspace, [row], [choice], [], () => client.details(candidate, 'digital', ''))
        assert.deepEqual(plan.excluded, [{ path: row.path, reason: 'EPISODE_ORDER_UNAVAILABLE' }])
    } finally { await rm(root, { recursive: true, force: true }) }
})

test('absolute order maps SxxEyy through the aired position and never onto absolute yy', () => {
    const episodes: Episode[] = [
        { id: 1, season: 1, number: 1, title: 'One', date: null, aired: { season: 1, number: 1 } },
        { id: 2, season: 1, number: 2, title: 'Two', date: null, aired: { season: 1, number: 2 } },
        { id: 3, season: 1, number: 3, title: 'Three', date: null, aired: { season: 2, number: 1 } },
    ]
    const index = indexEpisodes(episodes)
    const choice: GroupChoice = { group: 'g', identity: candidate, order: 'absolute', episodeGroup: '' }
    const base: Omit<MediaRow, 'season' | 'episodes'> = { title: 'Example Show', kind: 'series', absolute: null, airDate: null, year: null, episodeTitle: '', label: '',
        warnings: [], confidence: 1, path: 'x.mkv', size: 1, modified: 1, fileId: null, extension: '.mkv', group: 'g', ignored: false }
    assert.deepEqual(matchEpisodes({ ...base, season: 2, episodes: [1] }, choice, index).map(entry => entry.id), [3])
    assert.deepEqual(matchEpisodes({ ...base, season: 3, episodes: [1] }, choice, index), [])
    assert.deepEqual(matchEpisodes({ ...base, season: null, episodes: [2] }, choice, index).map(entry => entry.id), [2])
    assert.deepEqual(matchEpisodes({ ...base, season: null, episodes: [], absolute: 3 }, choice, index).map(entry => entry.id), [3])
    const unmapped = indexEpisodes(episodes.map(({ aired: _aired, ...entry }) => entry))
    assert.deepEqual(matchEpisodes({ ...base, season: 2, episodes: [1] }, choice, unmapped), [])
    assert.deepEqual(matchEpisodes({ ...base, season: 1, episodes: [3] }, choice, unmapped).map(entry => entry.id), [3])
})

test('TMDB retries one network failure but leaves upstream errors to Janus', async () => {
    let calls = 0
    const flaky: typeof fetch = async () => {
        calls++
        if (calls === 1) throw new TypeError('network down')
        return Response.json({ success: true })
    }
    assert.equal(await new TmdbClient(config, flaky, { retryDelay: 1 }).status(), 'TMDB_CONNECTED')
    assert.equal(calls, 2)
    let offline = 0
    const down: typeof fetch = async () => { offline++; throw new TypeError('network down') }
    await assert.rejects(() => new TmdbClient(config, down, { retryDelay: 1 }).status(), /^Error: JANUS_UNAVAILABLE$/u)
    assert.equal(offline, 2)
    let failures = 0
    const failing = new TmdbClient(config, async () => { failures++; return Response.json({}, { status: 502, headers: { 'x-janus-correlation-id': 'abc-123' } }) }, { retryDelay: 1 })
    await assert.rejects(() => failing.status(), (error: Error & { correlation?: string }) => error.message === 'TMDB_HTTP_502' && error.correlation === 'abc-123')
    assert.equal(failures, 1)
})

test('a group whose TMDB details fail is reported without losing the rest of the plan', async () => {
    const root = await mkdtemp(join(tmpdir(), 'episort-details-'))
    try {
        await writeFile(join(root, 'Example.Show.S01E01.mkv'), 'synthetic')
        await writeFile(join(root, 'Other.Show.S01E01.mkv'), 'synthetic')
        const workspace = await Workspace.open(root, localFileSystem)
        const rows = await Promise.all(['Example.Show.S01E01.mkv', 'Other.Show.S01E01.mkv'].map(async (path, index): Promise<MediaRow> => {
            const info = (await workspace.inspect(path))!
            return {
                title: index ? 'Other Show' : 'Example Show', kind: 'series', season: 1, episodes: [1], absolute: null, airDate: null, year: null,
                episodeTitle: '', label: '', warnings: [], confidence: 1, path, size: info.size, modified: info.modified, fileId: info.id,
                extension: '.mkv', group: index ? 'other' : 'example', ignored: false,
            }
        }))
        const other: Candidate = { ...candidate, id: 22, title: 'Other Show' }
        const choices: GroupChoice[] = [
            { group: 'example', identity: candidate, order: 'aired', episodeGroup: '' },
            { group: 'other', identity: other, order: 'aired', episodeGroup: '' },
        ]
        const plan = await makePlan(workspace, rows, choices, [], async choice => {
            if (choice.identity.id === 22) throw new Error('TMDB_HTTP_502')
            return { identity: candidate, groups: [], episodes: [{ id: 1, season: 1, number: 1, title: 'Pilot', date: null }] }
        })
        assert.deepEqual(plan.operations.map(item => item.source), ['Example.Show.S01E01.mkv'])
        assert.deepEqual(plan.excluded, [{ path: 'Other.Show.S01E01.mkv', reason: 'TMDB_HTTP_502' }])
    } finally { await rm(root, { recursive: true, force: true }) }
})
