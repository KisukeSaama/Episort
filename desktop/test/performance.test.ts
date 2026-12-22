import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { makePlan } from '../domain/plan.ts'
import { scanWorkspace } from '../domain/scan.ts'
import { Workspace, localFileSystem } from '../filesystem/workspace.ts'
import type { FileInfo, FileSystem } from '../filesystem/workspace.ts'
import { Journal } from '../persistence/journal.ts'
import type { Candidate, GroupChoice, Plan, RunEntry } from '../shared/model.ts'

const identity: Candidate = { id: 21, kind: 'series', title: 'Example Show', original: '', overview: '', year: 2020, poster: null }
const episodes = Array.from({ length: 40 }, (_, index) => ({ id: 100 + index, season: 1, number: index + 1, title: 'Episode ' + (index + 1), date: null }))
const details = async () => ({ identity, episodes, groups: [] })

async function sandbox(name: string, run: (root: string) => Promise<void>): Promise<void> {
    const root = await mkdtemp(join(tmpdir(), 'episort-' + name + '-'))
    try { await run(root) } finally { await rm(root, { recursive: true, force: true }) }
}

async function write(root: string, relative: string, contents = 'synthetic ' + relative): Promise<void> {
    await mkdir(join(root, ...relative.split('/').slice(0, -1)), { recursive: true })
    await writeFile(join(root, ...relative.split('/')), contents)
}

/** Counts every call that reaches the filesystem. */
function counting(inner: FileSystem): { fs: FileSystem; calls: Record<string, number> } {
    const calls: Record<string, number> = {}
    const fs = { ...inner } as Record<string, unknown>
    for (const [key, value] of Object.entries(inner)) {
        if (typeof value !== 'function' || key === 'close') continue
        fs[key] = (...args: unknown[]) => {
            calls[key] = (calls[key] ?? 0) + 1
            return (value as (...values: unknown[]) => unknown).apply(inner, args)
        }
    }
    return { fs: fs as unknown as FileSystem, calls }
}

const total = (calls: Record<string, number>) => Object.values(calls).reduce((sum, count) => sum + count, 0)

async function outcome(task: () => Promise<FileInfo | null>): Promise<string> {
    try {
        const info = await task()
        return info ? `${info.type}:${info.size}:${info.modified}:${info.id}` : 'missing'
    } catch (error) { return error instanceof Error ? error.message : 'error' }
}

test('a workspace snapshot answers every inspection exactly like the plain workspace', async () => sandbox('snapshot', async base => {
    const root = join(base, 'w')
    const outside = join(base, 'outside')
    await write(root, 'Incoming/Show/Example.Show.S01E01.mkv')
    await write(root, 'Incoming/file.txt')
    await write(outside, 'secret.mkv')
    await mkdir(join(root, 'Empty'))
    await symlink(outside, join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
    const workspace = await Workspace.open(root, localFileSystem)
    const snapshot = workspace.snapshot()
    const paths = [
        '', 'Incoming', 'Incoming/Show', 'Incoming/Show/Example.Show.S01E01.mkv', 'Incoming/Show/missing.mkv',
        'Missing/Deeper/file.mkv', 'Incoming/file.txt/below.mkv', 'escape', 'escape/secret.mkv', 'Empty', 'Empty/none',
        'incoming/show/example.show.s01e01.mkv', 'INCOMING/Show',
    ]
    for (const path of paths) {
        assert.equal(await outcome(() => snapshot.inspect(path)), await outcome(() => workspace.inspect(path)), path)
        // Asking twice gives the same answer.
        assert.equal(await outcome(() => snapshot.inspect(path)), await outcome(() => workspace.inspect(path)), path)
    }
    assert.deepEqual(await snapshot.list('Incoming'), await workspace.list('Incoming'))
    assert.deepEqual(await snapshot.folderContents('Incoming'), await workspace.folderContents('Incoming'))
    assert.equal(snapshot.scope, workspace.scope)
}))

test('planning checks each folder once and stays correct for every row', async () => sandbox('plan-calls', async root => {
    for (let index = 1; index <= 40; index++) await write(root, `Incoming/Part ${index % 2}/Example.Show.S01E${String(index).padStart(2, '0')}.mkv`)
    await write(root, 'Example Show (2020)/Season 01/Example Show (2020) - S01E03 - Episode 3.mkv', 'already in the library')
    const { fs, calls } = counting(localFileSystem)
    const workspace = await Workspace.open(root, fs)
    const scan = await scanWorkspace(workspace, 'Incoming', [], AbortSignal.timeout(10_000), () => {}, 8)
    assert.equal(scan.rows.length, 40)
    const choices: GroupChoice[] = [{ group: scan.rows[0]!.group, identity, order: 'aired', episodeGroup: '' }]
    for (const key of Object.keys(calls)) delete calls[key]
    const progress: [number, number][] = []
    const plan = await makePlan(workspace, scan.rows, choices, [], details, { onProgress: (done, count) => progress.push([done, count]) })
    const moves = plan.operations.filter(operation => !operation.action)
    assert.equal(moves.length, 40)
    assert.deepEqual(moves.filter(operation => operation.issue).map(operation => [operation.source, operation.issue]),
        [['Incoming/Part 1/Example.Show.S01E03.mkv', 'DESTINATION_FILE_EXISTS']])
    assert.deepEqual(progress.at(-1), [40, 40])
    // Before: about eight calls per row (every segment checked again for each source and destination).
    assert(total(calls) <= 40 * 2 + 30, JSON.stringify(calls))

    // The same plan without the library file is clean and adds the folder cleanup.
    await rm(join(root, 'Example Show (2020)'), { recursive: true })
    const clean = await makePlan(workspace, scan.rows, choices, [], details)
    assert(clean.operations.every(operation => !operation.issue))
    assert.deepEqual(clean.operations.filter(operation => operation.action).map(operation => [operation.action, operation.source]),
        [['remove-folder', 'Incoming/Part 0'], ['remove-folder', 'Incoming/Part 1'], ['remove-folder', 'Incoming']])
}))

test('a file that changed after the scan is still reported by the plan', async () => sandbox('plan-changed', async root => {
    await write(root, 'Incoming/Example.Show.S01E01.mkv')
    await write(root, 'Incoming/Example.Show.S01E02.mkv')
    const workspace = await Workspace.open(root, localFileSystem)
    const scan = await scanWorkspace(workspace, 'Incoming', [], AbortSignal.timeout(10_000), () => {}, 4)
    await writeFile(join(root, 'Incoming', 'Example.Show.S01E02.mkv'), 'changed and longer than before')
    const choices: GroupChoice[] = [{ group: scan.rows[0]!.group, identity, order: 'aired', episodeGroup: '' }]
    const plan = await makePlan(workspace, scan.rows, choices, [], details)
    assert.deepEqual(plan.operations.filter(operation => operation.issue).map(operation => [operation.source, operation.issue]),
        [['Incoming/Example.Show.S01E02.mkv', 'SOURCE_CHANGED']])
}))

test('the whole-plan check still refuses a destination or a change that appeared after planning', async () => sandbox('check-plan', async root => {
    for (let index = 1; index <= 30; index++) await write(root, `Incoming/Example.Show.S01E${String(index).padStart(2, '0')}.mkv`)
    const workspace = await Workspace.open(root, localFileSystem)
    const scan = await scanWorkspace(workspace, 'Incoming', [], AbortSignal.timeout(10_000), () => {}, 4)
    const plan = await makePlan(workspace, scan.rows, [{ group: scan.rows[0]!.group, identity, order: 'aired', episodeGroup: '' }], [], details)
    await workspace.checkPlan(plan.operations)
    const last = plan.operations.filter(operation => !operation.action).at(-1)!
    await write(root, last.destination, 'added after review')
    await assert.rejects(() => workspace.checkPlan(plan.operations), /FILE_CONFLICT/u)
    await rm(join(root, ...last.destination.split('/')))
    await writeFile(join(root, ...plan.operations[3]!.source.split('/')), 'changed after review, longer')
    await assert.rejects(() => workspace.checkPlan(plan.operations), /FILE_CONFLICT/u)
}))

test('planning refuses a source reached through a link', async () => sandbox('plan-link', async base => {
    const root = join(base, 'w')
    await write(join(base, 'outside'), 'Example.Show.S01E01.mkv')
    await mkdir(root)
    await symlink(join(base, 'outside'), join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
    const workspace = await Workspace.open(root, localFileSystem)
    const plan = await makePlan(workspace, [{
        title: 'Example Show', kind: 'series', season: 1, episodes: [1], absolute: null, airDate: null, year: null, episodeTitle: '',
        label: '', warnings: [], confidence: 1, path: 'escape/Example.Show.S01E01.mkv', size: 31, modified: 1, fileId: null,
        extension: '.mkv', group: 'example', ignored: false,
    }], [{ group: 'example', identity, order: 'aired', episodeGroup: '' }], [], details)
    assert.deepEqual(plan.operations.map(operation => operation.issue), ['UNSAFE_PATH'])
}))

test('a scan uses the attributes a listing already carries instead of asking for each file', async () => sandbox('scan-attrs', async root => {
    for (let index = 1; index <= 10; index++) await write(root, `Show/Example.Show.S01E${String(index).padStart(2, '0')}.mkv`)
    const listed: FileSystem = {
        ...localFileSystem,
        async entries(directory) {
            const entries = await localFileSystem.entries(directory)
            return Promise.all(entries.map(async entry => ({ ...entry, info: (await localFileSystem.info(join(directory, entry.name)))! })))
        },
    }
    const { fs, calls } = counting(listed)
    const workspace = await Workspace.open(root, fs)
    const plain = await scanWorkspace(await Workspace.open(root, localFileSystem), '', [], AbortSignal.timeout(10_000), () => {}, 4)
    const scan = await scanWorkspace(workspace, '', [], AbortSignal.timeout(10_000), () => {}, 4)
    assert.deepEqual(scan.rows, plain.rows)
    // One more than the folders need: the scan checks at the end that the workspace root is still there. Opening the
    // folder also asks once whether it is on a network share.
    assert(total(calls) <= 10 && (calls.network ?? 0) <= 1, JSON.stringify(calls))
}))

test('journal summaries and single runs match the full history', async () => sandbox('journal-summary', async root => {
    const journal = new Journal(join(root, 'journal.jsonl'))
    const operations = Array.from({ length: 3000 }, (_, index) => ({
        source: `in/${index}.mkv`, destination: `out/${index}.mkv`, size: 1, modified: 1, fileId: null, issue: null,
        ...(index === 0 ? { action: 'trash' as const, destination: '', competingPath: 'in/1.mkv' } : {}),
    }))
    const stub = {
        scope: 'w', recordedBounds: () => null, checkPlan: async () => {}, fingerprint: async () => 'f'.repeat(64),
        apply: async (operation: { action?: string; size: number }) => operation.action ? null : { type: 'file', size: operation.size, modified: 2, id: 'id' },
    } as unknown as Workspace
    const run = await journal.execute(stub, { id: 'p', operations, excluded: [] }, () => {})
    assert.equal(run.status, 'finished')
    await journal.scanResult(stub, 'SCAN_COMPLETED', { files: '3' }, null, 'in')
    const reread = new Journal(journal.file)
    const history = await reread.history()
    assert.equal(history.length, 2)
    const stored = history.find(item => item.id === run.id)!
    assert.equal(stored.operations.at(-1)!.modified, 2)
    assert.deepEqual(await reread.run(run.id), stored)
    assert.equal(await reread.run('unknown'), undefined)
    const summaries = await reread.summaries()
    assert.deepEqual(summaries.map(item => item.id), history.map(item => item.id))
    const summary = summaries.find(item => item.id === run.id)!
    assert.deepEqual([summary.total, summary.done, summary.removals, summary.skipped, summary.placed, summary.trashed], [3000, 3000, 1, 0, 2999, 1])
    assert(!('operations' in summary) && !('completed' in summary))
    // Changing a returned copy never changes the journal.
    stored.operations.length = 0
    assert.equal((await reread.run(run.id))!.operations.length, 3000)
}))

const childScript = (step: 'before' | 'after') => `
import { readFile } from 'node:fs/promises'
const { Workspace, localFileSystem } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, '../filesystem/workspace.ts')).href)})
const { Journal } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, '../persistence/journal.ts')).href)})
const [root, journalFile, planFile] = process.argv.slice(1)
const workspace = await Workspace.open(root, localFileSystem)
const apply = workspace.apply.bind(workspace)
let count = 0
workspace.apply = async (operation, trash) => {
    if (++count === 2 && ${JSON.stringify(step)} === 'before') process.exit(9)
    const moved = await apply(operation, trash)
    if (count === 2) process.exit(9)
    return moved
}
await new Journal(journalFile).execute(workspace, JSON.parse(await readFile(planFile, 'utf8')), () => {})
`

for (const step of ['before', 'after'] as const) {
    test(`a run killed ${step} its second move is recovered from the journal`, async () => sandbox('crash-' + step, async base => {
        const root = join(base, 'w')
        for (let index = 1; index <= 3; index++) await write(root, `Incoming/Example.Show.S01E0${index}.mkv`)
        const workspace = await Workspace.open(root, localFileSystem)
        const scan = await scanWorkspace(workspace, 'Incoming', [], AbortSignal.timeout(10_000), () => {}, 4)
        const plan: Plan = await makePlan(workspace, scan.rows, [{ group: scan.rows[0]!.group, identity, order: 'aired', episodeGroup: '' }], [], details)
        const moves = plan.operations.filter(operation => !operation.action)
        assert.equal(moves.length, 3)
        const journalFile = join(base, 'journal.jsonl')
        const planFile = join(base, 'plan.json')
        await writeFile(planFile, JSON.stringify(plan))
        const child = spawnSync(process.execPath, [
            '--disable-warning=ExperimentalWarning', '--experimental-transform-types', '--input-type=module', '-e', childScript(step),
            root, journalFile, planFile,
        ], { encoding: 'utf8', timeout: 30_000 })
        assert.equal(child.status, 9, child.stderr)
        const journal = new Journal(journalFile)
        const run = (await journal.history())[0] as RunEntry
        assert.equal(run.status, 'running')
        assert.deepEqual(run.completed, [moves[0]!.source])
        assert.equal(run.pending, moves[1]!.source)
        const resume = await journal.resumePlan(workspace, run)
        const remaining = step === 'before' ? moves.slice(1) : moves.slice(2)
        assert.deepEqual(resume.operations.filter(operation => !operation.action).map(operation => operation.source), remaining.map(item => item.source))
        const resumed = await journal.execute(workspace, resume, () => {})
        assert.equal(resumed.status, 'finished', resumed.error ?? '')
        assert.deepEqual(await readdir(join(root, 'Example Show (2020)', 'Season 01')), moves.map(item => item.destination.split('/').at(-1)).sort())
        // The interrupted run still undoes the move its pending record announced, now that it happened.
        const rollback = await journal.rollbackPlan(workspace, run)
        assert.deepEqual(rollback.operations.filter(operation => !operation.action).map(operation => operation.destination), [moves[1]!.source, moves[0]!.source])
        // The folders the run created come last, innermost first.
        assert.deepEqual(rollback.operations.filter(operation => operation.action).map(operation => [operation.action, operation.source]),
            [['remove-folder', 'Example Show (2020)/Season 01'], ['remove-folder', 'Example Show (2020)']])
    }))
}

test('folder renames never replace an existing entry and can run back to back', { skip: !localFileSystem.renameFolder }, async () => sandbox('rename-folder', async root => {
    const rename = localFileSystem.renameFolder!
    await write(root, 'Source/inside.mkv', 'inside')
    await write(root, 'Taken', 'existing file')
    await assert.rejects(() => rename(join(root, 'Source'), join(root, 'Taken')))
    assert.equal(await readFile(join(root, 'Taken'), 'utf8'), 'existing file')
    await mkdir(join(root, 'Folder'))
    await assert.rejects(() => rename(join(root, 'Source'), join(root, 'Folder')))
    assert.deepEqual(await readdir(join(root, 'Source')), ['inside.mkv'])
    const names = Array.from({ length: 6 }, (_, index) => `Série ${index} [TRI]`)
    await Promise.all(names.map(name => mkdir(join(root, 'f-' + name))))
    await Promise.all(names.map(name => rename(join(root, 'f-' + name), join(root, name))))
    assert.deepEqual((await readdir(root)).filter(name => name.startsWith('Série')).sort(), [...names].sort())
    await rename(join(root, 'Source'), join(root, 'Moved'))
    assert.equal(await readFile(join(root, 'Moved', 'inside.mkv'), 'utf8'), 'inside')
}))
