import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { makePlan } from '../domain/plan.ts'
import { Workspace, localFileSystem } from '../filesystem/workspace.ts'
import type { Candidate, Episode, GroupChoice, MediaRow, Order, SeriesDetails } from '../shared/model.ts'

const show: Candidate = { id: 21, kind: 'series', title: 'Shōgun', original: '', overview: '', year: 2024, poster: null }
const film: Candidate = { id: 31, kind: 'movie', title: 'Dune: Part Two', original: '', overview: '', year: 2024, poster: null }
const episodes: Episode[] = [
    { id: 1, season: 0, number: 1, title: 'Holiday', date: null },
    { id: 2, season: 1, number: 1, title: 'Anjin', date: null },
    { id: 3, season: 1, number: 2, title: 'Servants of Two Masters', date: null },
    { id: 4, season: 1, number: 3, title: 'Tomorrow Is Tomorrow', date: null },
    { id: 5, season: 1, number: 4, title: 'The Eightfold Fence', date: null },
]

async function sandbox(name: string, run: (root: string) => Promise<void>): Promise<void> {
    const root = await mkdtemp(join(tmpdir(), 'episort-' + name + '-'))
    try { await run(root) } finally { await rm(root, { recursive: true, force: true }) }
}

async function write(root: string, relative: string): Promise<void> {
    await mkdir(join(root, ...relative.split('/').slice(0, -1)), { recursive: true })
    await writeFile(join(root, ...relative.split('/')), 'synthetic ' + relative)
}

async function row(workspace: Workspace, path: string, patch: Partial<MediaRow>): Promise<MediaRow> {
    const info = (await workspace.inspect(path))!
    return {
        title: 'Shogun', kind: 'series', season: 1, episodes: [1], absolute: null, airDate: null, year: null, episodeTitle: '', label: '',
        warnings: [], confidence: 1, path, size: info.size, modified: info.modified, fileId: info.id,
        extension: path.slice(path.lastIndexOf('.')), group: 'g', ignored: false, ...patch,
    }
}

async function plan(workspace: Workspace, rows: MediaRow[], identity: Candidate = show, list: Episode[] = episodes, order: Order = 'aired') {
    const choices: GroupChoice[] = [{ group: 'g', identity, order, episodeGroup: '' }]
    const details = async (): Promise<SeriesDetails> => ({ identity, groups: [], episodes: identity.kind === 'movie' ? [] : list })
    return makePlan(workspace, rows, choices, [], details)
}

test('a library sorted by an earlier version is recognised: no second copy is ever filed', async () => sandbox('legacy-library', async root => {
    await write(root, 'Shogun/Season 01/Shogun - S01E01 - Anjin.mkv')
    await write(root, 'Shogun/Season 01/Shogun - S01E02E03 - Servants of Two Masters + Tomorrow Is Tomorrow.mkv')
    await write(root, 'Shogun/Specials/Shogun - S00E01 - Holiday.mkv')
    await write(root, 'Dune Part Two (2024).mkv')
    for (const name of ['Shogun.S01E01.mkv', 'Shogun.S01E02E03.mkv', 'Shogun.S00E01.mkv', 'Dune.Part.Two.2024.mkv']) await write(root, 'in/' + name)
    const workspace = await Workspace.open(root, localFileSystem)
    const series = await plan(workspace, [
        await row(workspace, 'in/Shogun.S01E01.mkv', {}),
        await row(workspace, 'in/Shogun.S01E02E03.mkv', { episodes: [2, 3] }),
        await row(workspace, 'in/Shogun.S00E01.mkv', { season: 0 }),
    ])
    assert.deepEqual(series.operations.map(item => [item.destination, item.issue, item.competingPath]), [
        ['Shōgun (2024)/Season 01/Shōgun (2024) - S01E01 - Anjin.mkv', 'MEDIA_ALREADY_IN_LIBRARY', 'Shogun/Season 01/Shogun - S01E01 - Anjin.mkv'],
        ['Shōgun (2024)/Season 01/Shōgun (2024) - S01E02-E03 - Servants of Two Masters.mkv', 'MEDIA_ALREADY_IN_LIBRARY',
            'Shogun/Season 01/Shogun - S01E02E03 - Servants of Two Masters + Tomorrow Is Tomorrow.mkv'],
        ['Shōgun (2024)/Season 00/Shōgun (2024) - S00E01 - Holiday.mkv', 'MEDIA_ALREADY_IN_LIBRARY', 'Shogun/Specials/Shogun - S00E01 - Holiday.mkv'],
    ])
    const movie = await plan(workspace, [await row(workspace, 'in/Dune.Part.Two.2024.mkv', { kind: 'movie', title: 'Dune Part Two', season: null, episodes: [], year: 2024 })], film)
    assert.deepEqual(movie.operations.map(item => [item.destination, item.issue, item.competingPath]),
        [['Dune - Part Two (2024)/Dune - Part Two (2024).mkv', 'MEDIA_ALREADY_IN_LIBRARY', 'Dune Part Two (2024).mkv']])
}))

test('files of the earlier layout inside the selection move to the new one, and a sorted library stays put', async () => sandbox('legacy-move', async root => {
    await write(root, 'Shogun/Season 01/Shogun - S01E01 - Anjin.mkv')
    await write(root, 'Shogun/Specials/Shogun - S00E01 - Holiday.mkv')
    await write(root, 'Shōgun (2024)/Season 01/Shōgun (2024) - S01E02-E03 - Servants of Two Masters.mkv')
    const workspace = await Workspace.open(root, localFileSystem)
    const result = await plan(workspace, [
        await row(workspace, 'Shogun/Season 01/Shogun - S01E01 - Anjin.mkv', {}),
        await row(workspace, 'Shogun/Specials/Shogun - S00E01 - Holiday.mkv', { season: 0 }),
        await row(workspace, 'Shōgun (2024)/Season 01/Shōgun (2024) - S01E02-E03 - Servants of Two Masters.mkv', { episodes: [2, 3] }),
    ])
    assert.deepEqual(result.operations.filter(item => !item.action).map(item => [item.source, item.destination, item.issue]), [
        ['Shogun/Season 01/Shogun - S01E01 - Anjin.mkv', 'Shōgun (2024)/Season 01/Shōgun (2024) - S01E01 - Anjin.mkv', null],
        ['Shogun/Specials/Shogun - S00E01 - Holiday.mkv', 'Shōgun (2024)/Season 00/Shōgun (2024) - S00E01 - Holiday.mkv', null],
    ])
    assert.deepEqual(result.excluded, [{ path: 'Shōgun (2024)/Season 01/Shōgun (2024) - S01E02-E03 - Servants of Two Masters.mkv', reason: 'ALREADY_SORTED' }])
}))

test('The Office (2005) and The Office (2001) keep apart, even beside each other', async () => sandbox('office', async root => {
    const us: Candidate = { ...show, id: 2316, title: 'The Office', year: 2005 }
    await write(root, 'The Office (2001)/Season 01/The Office (2001) - S01E01 - Downsize.mkv')
    await write(root, 'in/The.Office.US.S01E01.mkv')
    const workspace = await Workspace.open(root, localFileSystem)
    const result = await plan(workspace, [await row(workspace, 'in/The.Office.US.S01E01.mkv', { title: 'The Office' })], us,
        [{ id: 9, season: 1, number: 1, title: 'Pilot', date: null }])
    assert.deepEqual(result.operations.filter(item => !item.action).map(item => [item.destination, item.issue]),
        [['The Office (2005)/Season 01/The Office (2005) - S01E01 - Pilot.mkv', null]])
}))

test('episodes that do not follow each other are named after the first one and asked about', async () => sandbox('gap', async root => {
    await write(root, 'in/Shogun.S01E01E04.mkv')
    const workspace = await Workspace.open(root, localFileSystem)
    const result = await plan(workspace, [await row(workspace, 'in/Shogun.S01E01E04.mkv', { episodes: [1, 4] })])
    assert.deepEqual(result.operations.map(item => [item.destination, item.issue]),
        [['Shōgun (2024)/Season 01/Shōgun (2024) - S01E01 - Anjin.mkv', 'EPISODES_NOT_CONTIGUOUS']])
}))

test('absolute order files a number and a title of the same aired episode', async () => sandbox('absolute', async root => {
    await write(root, 'in/Shogun - 04.mkv')
    const workspace = await Workspace.open(root, localFileSystem)
    const absolute: Episode[] = [
        { id: 2, season: 1, number: 1, title: 'Anjin', date: null, aired: { season: 1, number: 1 } },
        { id: 3, season: 1, number: 2, title: 'Servants of Two Masters', date: null, aired: { season: 1, number: 2 } },
        { id: 4, season: 1, number: 3, title: 'Tomorrow Is Tomorrow', date: null, aired: { season: 1, number: 3 } },
        { id: 6, season: 1, number: 4, title: 'New Season', date: null, aired: { season: 2, number: 1 } },
    ]
    const result = await plan(workspace, [await row(workspace, 'in/Shogun - 04.mkv', { season: null, episodes: [4], absolute: 4 })], show, absolute, 'absolute')
    assert.deepEqual(result.operations.filter(item => !item.action).map(item => item.destination), ['Shōgun (2024)/Season 02/Shōgun (2024) - S02E01 - New Season.mkv'])
}))
