import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { scanWorkspace } from '../domain/scan.ts'
import { Workspace, localFileSystem } from '../filesystem/workspace.ts'
import { Workflow } from '../main/workflow.ts'
import { Journal } from '../persistence/journal.ts'
import { parseLaunchRequest } from '../shared/launch.ts'
import { legacyRollbacks } from '../persistence/legacy.ts'
import type { Candidate, GroupChoice } from '../shared/model.ts'

const identity: Candidate = {
    id: 21, kind: 'series', title: 'Example Show', original: '', overview: '', year: 2020, poster: null,
}
const episodes = [{ id: 5, season: 1, number: 2, title: 'Pilot: Part 2', date: null }]
const details = async () => ({ identity, episodes, groups: [] })

test('mixed local workspace requires pattern and exact plan approval, moves, journals and restores', async () => {
    const sandbox = await mkdtemp(join(tmpdir(), 'episort-workspace-'))
    try {
        const root = join(sandbox, 'workspace')
        const source = 'Downloads/Example.Show.S01E02.MKV'
        const other = 'Downloads/Another.Show.S01E02.mp4'
        const destination = 'Example Show (2020)/Season 01/Example Show (2020) - S01E02 - Pilot - Part 2.MKV'
        await mkdir(join(root, 'Downloads'), { recursive: true })
        await writeFile(join(root, source), 'source bytes')
        await writeFile(join(root, other), 'other series')
        await writeFile(join(root, 'Downloads', 'cover.jpg'), 'image')
        const workspace = await Workspace.open(root, localFileSystem)
        const workflow = new Workflow()
        const journal = new Journal(join(sandbox, 'history.jsonl'))
        const scan = await scanWorkspace(workspace, 'Downloads', [], AbortSignal.timeout(10_000), () => {}, 8)
        workflow.scan = scan
        assert.equal(scan.rows.length, 2)
        assert.equal(new Set(scan.rows.map(row => row.group)).size, 2)
        const choices: GroupChoice[] = [{ group: scan.rows.find(row => row.path === source)!.group, identity, order: 'aired', episodeGroup: '' }]
        await assert.rejects(() => workflow.plan(workspace, scan.id, choices, [], details), /PATTERN_NOT_VALIDATED/u)
        assert.throws(() => workflow.approved('unseen'), /PLAN_NOT_VALIDATED/u)
        const review = workflow.validate(scan.id, [])
        const plan = await workflow.plan(workspace, review.id, choices, [], details)
        assert.equal(plan.operations[0]?.destination, destination)
        assert.deepEqual(plan.excluded, [{ path: other, reason: 'TMDB_UNASSIGNED' }])
        assert.equal(await readFile(join(root, source), 'utf8'), 'source bytes')
        const run = await journal.execute(workspace, workflow.approved(plan.id), () => {})
        assert.equal(run.status, 'finished')
        workflow.recordExecution(run)
        await assert.rejects(() => workflow.plan(workspace, review.id, choices, [], details), /PATTERN_NOT_VALIDATED/u)
        assert.deepEqual(workflow.validate(scan.id, []).rows.map(row => row.path), [other])
        assert.equal(await readFile(join(root, destination), 'utf8'), 'source bytes')
        assert.equal(await readFile(join(root, other), 'utf8'), 'other series')
        assert.throws(() => workflow.approved(plan.id), /PLAN_NOT_VALIDATED/u)
        const undo = await workflow.prepareRollback(workspace, journal, run.id)
        const reversed = await journal.execute(workspace, workflow.approvedRollback(undo.id).plan, () => {})
        assert.equal(reversed.status, 'finished')
        assert.equal(await readFile(join(root, source), 'utf8'), 'source bytes')
        // The undo also removed the two folders the run had created for the destination.
        assert.deepEqual((await journal.history()).map(entry => entry.completed.length), [3, 1])
        await assert.rejects(() => stat(join(root, 'Example Show')))
    } finally { await rm(sandbox, { recursive: true, force: true }) }
})

test('workspace refuses links and never overwrites a file added after review', async () => {
    const sandbox = await mkdtemp(join(tmpdir(), 'episort-boundary-'))
    try {
        const root = join(sandbox, 'w')
        const external = join(sandbox, 'outside')
        await mkdir(root)
        await mkdir(external)
        const outside = join(external, 'outside.mkv')
        await writeFile(outside, 'outside')
        await symlink(external, join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
        const workspace = await Workspace.open(root, localFileSystem)
        await assert.rejects(() => workspace.inspect('escape/outside.mkv'), /UNSAFE_PATH/u)
        assert.throws(() => workspace.absolute('../outside/outside.mkv'), /UNSAFE_PATH/u)
        await writeFile(join(root, 'original.mkv'), 'original')
        const original = (await workspace.inspect('original.mkv'))!
        const operation = { source: 'original.mkv', destination: 'destination.mkv', size: original.size, modified: original.modified, fileId: original.id, issue: null }
        await writeFile(join(root, 'destination.mkv'), 'added after review')
        await assert.rejects(() => workspace.apply(operation), /FILE_CONFLICT/u)
        assert.equal(await readFile(join(root, 'original.mkv'), 'utf8'), 'original')
        assert.equal(await readFile(join(root, 'destination.mkv'), 'utf8'), 'added after review')
        assert.equal(await readFile(outside, 'utf8'), 'outside')
    } finally { await rm(sandbox, { recursive: true, force: true }) }
})

test('deep link parser accepts Umbra selections and drops the entire malformed request', () => {
    assert.deepEqual(parseLaunchRequest('episort://open?volume=Media&path=Series%2FSome+Show&file=ep1.mkv&file=ep2.mkv'), {
        volume: 'Media', folder: ['Series', 'Some Show'], files: ['ep1.mkv', 'ep2.mkv'],
    })
    for (const bad of ['%2Foutside', '..%2Foutside', 'C%3A%5Cmedia', 'valid%2F..', '%00', '%C3%28']) {
        assert.equal(parseLaunchRequest(`episort://open?path=${bad}&file=valid.mkv`), null)
    }
    assert.equal(parseLaunchRequest('episort://open?' + 'file=e.mkv&'.repeat(201)), null)
})

test('multiple input sources combine folders and exact files without duplicate rows', async () => {
    const root = await mkdtemp(join(tmpdir(), 'episort-selection-'))
    try {
        for (const directory of ['Alpha', 'Beta', 'Other']) await mkdir(join(root, directory))
        for (const name of ['Alpha/Show.S01E01.mkv', 'Beta/Other.Show.S04E02.avi', 'Beta/Unselected.Show.S01E01.mp4', 'Other/Not.Selected.S01E01.mkv']) {
            await writeFile(join(root, name), 'synthetic data')
        }
        const workspace = await Workspace.open(root, localFileSystem)
        const result = await scanWorkspace(workspace, '', [], AbortSignal.timeout(10_000), () => {}, 8, [
            { path: 'Alpha', folder: true }, { path: 'Alpha/Show.S01E01.mkv', folder: false },
            { path: 'Beta/Other.Show.S04E02.avi', folder: false },
        ])
        assert.deepEqual(result.rows.map(row => row.path), ['Alpha/Show.S01E01.mkv', 'Beta/Other.Show.S04E02.avi'])
    } finally { await rm(root, { recursive: true, force: true }) }
})

test('replacement preserves the existing copy and restores both files on rollback', async () => {
    const root = await mkdtemp(join(tmpdir(), 'episort-replace-'))
    try {
        const source = 'incoming/Example.Show.S01E02.mkv'
        const destination = 'Example Show (2020)/Season 01/Example Show (2020) - S01E02 - Pilot - Part 2.mkv'
        await mkdir(join(root, 'incoming'))
        await mkdir(join(root, 'Example Show (2020)', 'Season 01'), { recursive: true })
        await writeFile(join(root, source), 'incoming')
        await writeFile(join(root, destination), 'existing')
        const workspace = await Workspace.open(root, localFileSystem)
        const workflow = new Workflow()
        const scan = await scanWorkspace(workspace, 'incoming', [], AbortSignal.timeout(10_000), () => {})
        workflow.scan = scan
        const review = workflow.validate(scan.id, [])
        const choices: GroupChoice[] = [{ group: scan.rows[0]!.group, identity, order: 'aired', episodeGroup: '' }]
        const plan = await workflow.plan(workspace, review.id, choices, [], details)
        assert.equal(plan.operations[0]?.issue, 'DESTINATION_FILE_EXISTS')
        const resolved = await workflow.resolve(plan.id, source, 'replace')
        const backup = resolved.operations[0]!
        assert.equal(backup.action, 'backup')
        assert.equal(backup.source, destination)
        const journal = new Journal(join(root, 'journal.jsonl'))
        const run = await journal.execute(workspace, workflow.approved(resolved.id), () => {})
        assert.equal(run.status, 'finished')
        assert.equal(await readFile(join(root, backup.destination), 'utf8'), 'existing')
        assert.equal(await readFile(join(root, destination), 'utf8'), 'incoming')
        const rollback = await journal.rollbackPlan(workspace, run)
        assert.deepEqual(rollback.operations.map(item => item.issue), [null, null])
        assert.equal((await journal.execute(workspace, rollback, () => {})).status, 'finished')
        assert.equal(await readFile(join(root, destination), 'utf8'), 'existing')
        assert.equal(await readFile(join(root, source), 'utf8'), 'incoming')
    } finally { await rm(root, { recursive: true, force: true }) }
})

test('Java rollback V2 resolves only inside the same workspace and checks the file sample', async () => {
    const sandbox = await mkdtemp(join(tmpdir(), 'episort-legacy-'))
    try {
        const root = join(sandbox, 'workspace')
        await mkdir(root)
        await writeFile(join(root, 'current.mkv'), 'legacy media')
        const workspace = await Workspace.open(root, localFileSystem)
        const file = (await workspace.inspect('current.mkv'))!
        const hex = await workspace.fingerprint('current.mkv', file.size)
        const encode = (value: string) => Buffer.from(value).toString('base64url')
        const record = (name: string, original: string) => [
            ['PLAN', name, '2026-01-02T03:04:05Z', encode(workspace.root)].join('\t'),
            ['MOVE', encode(original), encode(join(workspace.root, 'current.mkv')), file.size, file.modified, hex].join('\t'),
            'END',
        ].join('\n')
        await writeFile(join(sandbox, 'last-rollback-plan.txt'), 'EPISORT_ROLLBACK_V2\n'
            + record('valid', join(workspace.root, 'original.mkv')) + '\n' + record('outside', join(sandbox, 'outside.mkv')))
        const plans = await legacyRollbacks(sandbox, workspace)
        assert.deepEqual(plans.map(item => item.id), ['legacy-plan:valid'])
        const journal = new Journal(join(sandbox, 'journal.jsonl'))
        const plan = await journal.rollbackPlan(workspace, plans[0]!)
        assert.equal(plan.operations[0]?.issue, null)
        await writeFile(join(root, 'current.mkv'), 'changed data')
        const changed = await journal.rollbackPlan(workspace, plans[0]!)
        // A changed file no longer blocks the whole undo: it is listed apart with its reason.
        assert.deepEqual(changed.operations, [])
        assert.deepEqual(changed.excluded, [{ path: 'current.mkv', reason: 'FILE_CHANGED' }])
    } finally { await rm(sandbox, { recursive: true, force: true }) }
})

test('reviewed source folder rename lists the remaining paths and is reversible', async () => {
    const root = await mkdtemp(join(tmpdir(), 'episort-sort-folder-'))
    try {
        const source = 'Incoming/Release/Example.Show.S01E02.mkv'
        const ignored = 'Incoming/Release/notes.txt'
        await mkdir(join(root, 'Incoming', 'Release'), { recursive: true })
        await writeFile(join(root, source), 'incoming')
        await writeFile(join(root, ignored), 'notes')
        const workspace = await Workspace.open(root, localFileSystem)
        const workflow = new Workflow()
        const scanned = await scanWorkspace(workspace, 'Incoming', [], AbortSignal.timeout(10_000), () => {})
        workflow.scan = scanned
        const review = workflow.validate(scanned.id, [])
        const choices: GroupChoice[] = [{ group: scanned.rows[0]!.group, identity, order: 'aired', episodeGroup: '' }]
        const plan = await workflow.plan(workspace, review.id, choices, [], details)
        const folder = plan.operations[1]
        assert.equal(folder?.action, 'rename-folder')
        assert.equal(folder?.destination, '[TRI]Incoming')
        assert.deepEqual(folder?.children, ['Release', 'Release/notes.txt'])
        const journal = new Journal(join(root, 'journal.jsonl'))
        const run = await journal.execute(workspace, workflow.approved(plan.id), () => {})
        assert.equal(run.status, 'finished')
        assert.equal(await readFile(join(root, '[TRI]Incoming', 'Release', 'notes.txt'), 'utf8'), 'notes')
        const rollback = await journal.rollbackPlan(workspace, run)
        assert.equal((await journal.execute(workspace, rollback, () => {})).status, 'finished')
        assert.equal(await readFile(join(root, source), 'utf8'), 'incoming')
        assert.equal(await readFile(join(root, ignored), 'utf8'), 'notes')
    } finally { await rm(root, { recursive: true, force: true }) }
})
