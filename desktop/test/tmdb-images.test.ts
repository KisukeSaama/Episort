import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { makePlan } from '../domain/plan.ts'
import { scanWorkspace } from '../domain/scan.ts'
import { Workspace, localFileSystem } from '../filesystem/workspace.ts'
import { Journal } from '../persistence/journal.ts'
import type { GroupChoice, RunEntry } from '../shared/model.ts'
import { TmdbClient } from '../tmdb/client.ts'

const config = { url: 'http://localhost', applicationId: 'fixture', callerKey: 'fixture' }

async function sandbox(name: string, run: (root: string) => Promise<void>): Promise<void> {
    const base = await mkdtemp(join(tmpdir(), 'episort-' + name + '-'))
    const root = join(base, 'w')
    await mkdir(root)
    try { await run(root) } finally { await rm(base, { recursive: true, force: true }) }
}

async function write(root: string, relative: string, contents = 'synthetic ' + relative): Promise<void> {
    await mkdir(join(root, ...relative.split('/').slice(0, -1)), { recursive: true })
    await writeFile(join(root, ...relative.split('/')), contents)
}

function tmdb(routes: string[]): typeof fetch {
    return async input => {
        const url = new URL(String(input))
        const route = url.pathname.replace('/gateway/tmdb-v3/', '')
        routes.push(route)
        if (route === 'search/tv') return Response.json({ results: [
            { id: 21, name: 'Example Show', poster_path: '/poster.jpg', backdrop_path: '/backdrop.jpg' },
            { id: 22, name: 'Example Show Two', backdrop_path: '/../escape.jpg' },
        ] })
        if (route === 'search/movie') return Response.json({ results: [{ id: 31, title: 'Example Film', backdrop_path: null }] })
        if (route === 'tv/21') return Response.json({ id: 21, name: 'Example Show', backdrop_path: '/backdrop.jpg', seasons: [{ season_number: 1 }],
            number_of_seasons: 1, number_of_episodes: 2,
            episode_groups: { results: [{ id: 'dvd', name: 'DVD', type: 3 }] },
            'season/1': { episodes: [
                { id: 1, season_number: 1, episode_number: 1, name: 'Pilot', still_path: '/still-1.jpg' },
                { id: 2, season_number: 1, episode_number: 2, name: 'Second', still_path: 'https://elsewhere.example/still.jpg' },
            ] } })
        if (route === 'tv/episode_group/dvd') return Response.json({ groups: [{ name: 'Season 1', order: 1, episodes: [
            { id: 1, season_number: 1, episode_number: 1, name: 'Pilot', order: 0, still_path: '/still-1.jpg' },
        ] }] })
        return Response.json({}, { status: 404 })
    }
}

test('candidates carry a validated TMDB backdrop and episodes a validated still, without extra requests', async () => {
    const routes: string[] = []
    const client = new TmdbClient(config, tmdb(routes))
    const [show, other] = await client.search('Example Show', 'series', null)
    assert.equal(show?.backdrop, 'https://image.tmdb.org/t/p/w780/backdrop.jpg')
    assert.equal(other?.backdrop, null)
    const [film] = await client.search('Example Film', 'movie', null)
    assert.equal(film?.backdrop, null)
    const aired = await client.details(show!, 'aired', '')
    assert.equal(aired.identity.backdrop, 'https://image.tmdb.org/t/p/w780/backdrop.jpg')
    assert.deepEqual(aired.episodes.map(item => item.still), ['https://image.tmdb.org/t/p/w300/still-1.jpg', null])
    const dvd = await client.details(show!, 'dvd', '')
    assert.deepEqual(dvd.episodes.map(item => item.still), ['https://image.tmdb.org/t/p/w300/still-1.jpg'])
    assert.deepEqual(routes, ['search/tv', 'search/movie', 'tv/21', 'tv/21', 'tv/21', 'tv/episode_group/dvd'])
})

test('a planned episode move carries the still of its first episode', async () => sandbox('plan-still', async root => {
    await write(root, 'Incoming/Example.Show.S01E01.mkv')
    await write(root, 'Incoming/Example.Show.S01E02.mkv')
    const client = new TmdbClient(config, tmdb([]))
    const [identity] = await client.search('Example Show', 'series', null)
    const workspace = await Workspace.open(root, localFileSystem)
    const scan = await scanWorkspace(workspace, 'Incoming', [], AbortSignal.timeout(10_000), () => {}, 4)
    const choices: GroupChoice[] = [{ group: scan.rows[0]!.group, identity: identity!, order: 'aired', episodeGroup: '' }]
    const plan = await makePlan(workspace, scan.rows, choices, [], choice => client.details(choice.identity, choice.order, choice.episodeGroup))
    const moves = plan.operations.filter(operation => !operation.action)
    assert.deepEqual(moves.map(operation => [operation.source, operation.still]), [
        ['Incoming/Example.Show.S01E01.mkv', 'https://image.tmdb.org/t/p/w300/still-1.jpg'],
        ['Incoming/Example.Show.S01E02.mkv', undefined],
    ])
}))

test('a run stopped by the pre-run check names the file and why, as a workspace-relative path', async () => sandbox('blocked-run', async root => {
    await write(root, 'Incoming/Example.Show.S01E01.mkv')
    await write(root, 'Incoming/Example.Show.S01E02.mkv')
    const client = new TmdbClient(config, tmdb([]))
    const [identity] = await client.search('Example Show', 'series', null)
    const workspace = await Workspace.open(root, localFileSystem)
    const scan = await scanWorkspace(workspace, 'Incoming', [], AbortSignal.timeout(10_000), () => {}, 4)
    const choices: GroupChoice[] = [{ group: scan.rows[0]!.group, identity: identity!, order: 'aired', episodeGroup: '' }]
    const plan = await makePlan(workspace, scan.rows, choices, [], choice => client.details(choice.identity, choice.order, choice.episodeGroup))
    const changed = plan.operations.find(operation => operation.source.endsWith('S01E02.mkv'))!
    await writeFile(join(root, 'Incoming', 'Example.Show.S01E02.mkv'), 'changed after review, longer')
    await assert.rejects(() => workspace.checkPlan(plan.operations), (error: unknown) => {
        assert(error instanceof Error)
        assert.equal(error.message, 'FILE_CONFLICT')
        assert.deepEqual((error as Error & { blocked?: unknown }).blocked, { source: changed.source, reason: 'SOURCE_CHANGED' })
        return true
    })

    const journalPath = join(root, '..', 'journal.jsonl')
    const journal = new Journal(journalPath)
    const notified: RunEntry[] = []
    const run = await journal.execute(workspace, plan, item => notified.push(structuredClone(item)))
    assert.equal(run.status, 'failed')
    assert.equal(run.error, 'FILE_CONFLICT')
    assert.equal(run.pending, null)
    assert.deepEqual(run.blockedBy, { source: changed.source, reason: 'SOURCE_CHANGED' })
    assert.deepEqual(notified.at(-1)?.blockedBy, run.blockedBy)
    assert(!run.blockedBy.source.includes(root))
    // The history read back from disk keeps it.
    assert.deepEqual((await new Journal(journalPath).run(run.id))?.blockedBy, run.blockedBy)

    await writeFile(join(root, 'Incoming', 'Example.Show.S01E02.mkv'), 'synthetic Incoming/Example.Show.S01E02.mkv')
    const first = plan.operations.find(operation => operation.source.endsWith('S01E01.mkv'))!
    await write(root, first.destination, 'appeared after review')
    await assert.rejects(() => workspace.checkPlan(plan.operations),
        (error: unknown) => assert.deepEqual((error as Error & { blocked?: unknown }).blocked, { source: first.source, reason: 'DESTINATION_FILE_EXISTS' }) ?? true)
}))

test('a series carries the seasons and episodes TMDB counts only from its own page, never invented', async () => {
    const client = new TmdbClient(config, tmdb([]))
    const [show] = await client.search('Example Show', 'series', null)
    assert.equal(show?.seasons, undefined)
    assert.equal(show?.episodes, undefined)
    const details = await client.details(show!, 'aired', '')
    assert.equal(details.identity.seasons, 1)
    assert.equal(details.identity.episodes, 2)
    const [film] = await client.search('Example Film', 'movie', null)
    assert.equal(film?.seasons, undefined)
})
