import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { describeCompeting } from '../main/competing.ts'
import { makePlan } from '../domain/plan.ts'
import { Workspace, localFileSystem } from '../filesystem/workspace.ts'
import type { Candidate, GroupChoice, MediaRow } from '../shared/model.ts'

const identity: Candidate = { id: 21, kind: 'series', title: 'Example Show', original: '', overview: '', year: 2020, poster: null }
const details = async () => ({ identity, groups: [], episodes: [{ id: 5, season: 1, number: 2, title: 'Second', date: null }] })
const choices: GroupChoice[] = [{ group: 'example', identity, order: 'aired', episodeGroup: '' }]

test('a copy already in the library comes with its size and date, the plan kept by main is untouched', async () => {
    const root = await mkdtemp(join(tmpdir(), 'episort-competing-'))
    try {
        const incoming = 'in/Example.Show.S01E02.720p.BluRay.mkv'
        const library = 'Example Show (2020)/Season 01/Example Show (2020) - S01E02 - Old.avi'
        await mkdir(join(root, 'in'))
        await mkdir(join(root, 'Example Show (2020)', 'Season 01'), { recursive: true })
        await writeFile(join(root, ...incoming.split('/')), 'new copy, larger')
        await writeFile(join(root, ...library.split('/')), 'old')
        const workspace = await Workspace.open(root, localFileSystem)
        const info = (await workspace.inspect(incoming))!
        const row: MediaRow = {
            title: 'Example Show', kind: 'series', season: 1, episodes: [2], absolute: null, airDate: null, year: null, episodeTitle: '',
            label: '', warnings: [], confidence: 1, path: incoming, size: info.size, modified: info.modified, fileId: info.id,
            extension: '.mkv', group: 'example', ignored: false,
        }
        const plan = await makePlan(workspace, [row], choices, [], details)
        assert.equal(plan.operations[0]!.issue, 'MEDIA_ALREADY_IN_LIBRARY')
        const described = await describeCompeting(workspace, plan)
        assert.equal(described.operations[0]!.competing?.size, 3)
        assert.ok(Number.isFinite(described.operations[0]!.competing?.modified))
        assert.equal(plan.operations[0]!.competing, undefined)
        // A plan without questions is returned as it is.
        const clean = { id: 'x', operations: [{ ...plan.operations[0]!, issue: null }], excluded: [] }
        assert.equal(await describeCompeting(workspace, clean), clean)
    } finally { await rm(root, { recursive: true, force: true }) }
})
