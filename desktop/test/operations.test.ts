import assert from 'node:assert/strict'
import { link, mkdir, mkdtemp, readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { makePlan, resolveConflict } from '../domain/plan.ts'
import { keepBest, questions } from '../renderer/model/plan.ts'
import { Workspace, localFileSystem } from '../filesystem/workspace.ts'
import type { FileSystem } from '../filesystem/workspace.ts'
import { Journal } from '../persistence/journal.ts'
import type { Candidate, ConflictAnswer, GroupChoice, MediaRow, Plan, PlanRemoval } from '../shared/model.ts'

const identity: Candidate = { id: 21, kind: 'series', title: 'Example Show', original: '', overview: '', year: 2020, poster: null }
const episodes = [
    { id: 5, season: 1, number: 2, title: 'Pilot Part 2', date: null },
    { id: 6, season: 1, number: 3, title: 'Third', date: null },
]
const details = async () => ({ identity, episodes, groups: [] })
const choices: GroupChoice[] = [{ group: 'example', identity, order: 'aired', episodeGroup: '' }]
const target = 'Example Show (2020)/Season 01/Example Show (2020) - S01E02 - Pilot Part 2'

async function sandbox(name: string, run: (root: string) => Promise<void>): Promise<void> {
    const root = await mkdtemp(join(tmpdir(), 'episort-' + name + '-'))
    try { await run(root) } finally { await rm(root, { recursive: true, force: true }) }
}

async function write(root: string, relative: string, contents = 'synthetic ' + relative): Promise<void> {
    await mkdir(join(root, ...relative.split('/').slice(0, -1)), { recursive: true })
    await writeFile(join(root, ...relative.split('/')), contents)
}

async function row(workspace: Workspace, path: string, episode = 2): Promise<MediaRow> {
    const info = (await workspace.inspect(path))!
    return {
        title: 'Example Show', kind: 'series', season: 1, episodes: [episode], absolute: null, airDate: null, year: null,
        episodeTitle: '', label: '', warnings: [], confidence: 1, path, size: info.size, modified: info.modified, fileId: info.id,
        extension: path.slice(path.lastIndexOf('.')), group: 'example', ignored: false,
    }
}

async function names(directory: string): Promise<string[]> {
    return (await readdir(directory)).sort()
}

test('case-only renames of a file and of a folder are plain renames and roll back', async () => sandbox('case', async root => {
    await write(root, 'example show (2020)/Season 01/example show (2020) - s01e02 - pilot part 2.mkv', 'only copy')
    const workspace = await Workspace.open(root, localFileSystem)
    const source = 'example show (2020)/Season 01/example show (2020) - s01e02 - pilot part 2.mkv'
    const plan = await makePlan(workspace, [await row(workspace, source)], choices, [], details)
    // A case-sensitive disk empties the old spelling of both folders, which the plan then removes; elsewhere they are
    // the same folders and stay.
    const cleanup = workspace.caseInsensitive ? [] : [['remove-folder', '', null], ['remove-folder', '', null]]
    assert.deepEqual(plan.operations.map(item => [item.action ?? 'move', item.destination, item.issue]), [['move', target + '.mkv', null], ...cleanup])
    const journal = new Journal(join(root, '..', 'journal-' + Date.now() + '.jsonl'))
    try {
        const run = await journal.execute(workspace, plan, () => {})
        assert.equal(run.status, 'finished', run.error ?? '')
        assert.deepEqual(await names(root), ['Example Show (2020)'])
        assert.deepEqual(await names(join(root, 'Example Show (2020)', 'Season 01')), ['Example Show (2020) - S01E02 - Pilot Part 2.mkv'])
        assert.equal(await readFile(join(root, 'Example Show (2020)', 'Season 01', 'Example Show (2020) - S01E02 - Pilot Part 2.mkv'), 'utf8'), 'only copy')
        const rollback = await journal.rollbackPlan(workspace, run)
        assert.deepEqual(rollback.excluded, [])
        assert.equal((await journal.execute(workspace, rollback, () => {})).status, 'finished')
        assert.deepEqual(await names(join(root, 'example show (2020)', 'Season 01')), ['example show (2020) - s01e02 - pilot part 2.mkv'])
    } finally { await rm(journal.file, { force: true }) }
}))

test('a duplicate asks one question on the extra copy and every answer changes the disk or skips the copy', async () => sandbox('duplicate', async root => {
    const first = 'a/Example.Show.S01E02.mkv'
    const second = 'b/Example.Show.S01E02.mp4'
    await write(root, first)
    await write(root, second)
    const workspace = await Workspace.open(root, localFileSystem)
    const rows = [await row(workspace, first), await row(workspace, second)]
    const plan = await makePlan(workspace, rows, choices, [], details)
    assert.deepEqual(plan.operations.filter(item => !item.action).map(item => [item.source, item.issue, item.competingPath ?? null]),
        [[first, null, null], [second, 'DUPLICATE_MEDIA', first]])
    assert.deepEqual(plan.operations.find(item => item.source === second)?.answers, ['keep', 'delete', 'ignore'])

    const ignored = await resolveConflict(workspace, plan, second, 'ignore', false)
    assert(ignored.operations.every(item => !item.issue))
    assert.deepEqual(ignored.excluded.at(-1), { path: second, reason: 'SKIPPED' })

    const kept = await resolveConflict(workspace, plan, second, 'keep', false)
    assert.deepEqual(kept.operations.filter(item => item.action !== 'remove-folder').map(item => [item.source, item.action ?? 'move']),
        [[first, 'delete'], [second, 'move']])
    assert(kept.operations.every(item => !item.issue))

    const deleted = await resolveConflict(workspace, plan, second, 'delete', false)
    assert.deepEqual(deleted.operations.filter(item => item.action !== 'remove-folder').map(item => [item.source, item.action ?? 'move']),
        [[second, 'delete'], [first, 'move']])
    const journal = new Journal(join(root, 'journal.jsonl'))
    const run = await journal.execute(workspace, deleted, () => {})
    assert.equal(run.status, 'finished', run.error ?? '')
    await assert.rejects(() => stat(join(root, ...second.split('/'))))
    assert.equal(await readFile(join(root, ...(target + '.mkv').split('/')), 'utf8'), 'synthetic ' + first)
    const rollback = await journal.rollbackPlan(workspace, run)
    assert.deepEqual(rollback.excluded, [{ path: second, reason: 'DELETION_NOT_REVERSIBLE' }])
    assert(rollback.operations.every(item => !item.issue))
    assert.equal((await journal.execute(workspace, rollback, () => {})).status, 'finished')
    assert.equal(await readFile(join(root, ...first.split('/')), 'utf8'), 'synthetic ' + first)
}))

const copies = {
    a: 'a/Example.Show.S01E02.mkv', b: 'b/Example.Show.S01E02.mkv', c: 'c/Example.Show.S01E02.mp4',
    placed: target + '.mkv', old: 'Example Show (2020)/Season 01/Example Show (2020) - S01E02 - Old.mkv',
}

/** Answers every question in turn, each possible way, then runs each plan: it must finish and leave a copy. */
async function everyAnswer(analysed: string[], onDisk: string[], how: PlanRemoval, given: ConflictAnswer[] = []): Promise<number> {
    let next: ConflictAnswer[] = []
    let runs = 0
    const label = JSON.stringify({ analysed, onDisk, how, given })
    await sandbox('answers', async root => {
        for (const file of [...analysed, ...onDisk]) await write(root, file)
        const workspace = await Workspace.open(root, localFileSystem)
        let plan = await makePlan(workspace, await Promise.all(analysed.map(file => row(workspace, file))), choices, [], details)
        for (const answer of given) plan = await resolveConflict(workspace, plan, questions(plan, true).list[0]!.source, answer, how)
        const asked = questions(plan, true).list[0]
        if (asked) {
            assert(given.length < 6, 'the questions end: ' + label)
            assert(asked.answers.length, 'every question has an answer: ' + label)
            next = asked.answers
            return
        }
        if (!plan.operations.length) return
        const run = await new Journal(join(root, 'journal.jsonl')).execute(workspace, plan, () => {}, unlink)
        assert.equal(run.status, 'finished', `${run.error} ${label}`)
        assert((await readdir(root, { recursive: true })).some(file => /\.(?:mkv|mp4)$/u.test(file)), 'a copy is left: ' + label)
        runs++
    })
    return runs + (await Promise.all(next.map(answer => everyAnswer(analysed, onDisk, how, [...given, answer])))).reduce((sum, count) => sum + count, 0)
}

for (const how of ['trash', 'delete', 'backup'] as const) {
    test(`several copies of one episode: whatever the answers, the plan runs (${how})`, async () => {
        const { a, b, c, placed, old } = copies
        const cases: [string[], string[]][] = [[[a, b, c], []], [[a, b], [placed]], [[a, c], [old]], [[a, b, old], []], [[a, b, c], [placed]]]
        const runs = await Promise.all(cases.map(([analysed, onDisk]) => everyAnswer(analysed, onDisk, how)))
        assert(runs.every(count => count > 0))
    })
}

test('once a copy is set aside, the next question and the best copy are about the copy that stays', async () => sandbox('three', async root => {
    const [best, worst, middle] = ['a/Example.Show.S01E02.2160p.mkv', 'b/Example.Show.S01E02.480p.mkv', 'c/Example.Show.S01E02.1080p.mkv']
    for (const file of [best, worst, middle]) await write(root, file)
    const workspace = await Workspace.open(root, localFileSystem)
    let plan = await makePlan(workspace, await Promise.all([best, worst, middle].map(file => row(workspace, file))), choices, [], details)
    // Against the worst copy the middle one wins; against the best one it must lose.
    assert.deepEqual(keepBest(plan, questions(plan, true).list).decisions, [{ source: worst, answer: 'delete' }, { source: middle, answer: 'keep' }])
    plan = await resolveConflict(workspace, plan, worst, 'delete', 'trash')
    const { list } = questions(plan, true)
    assert.deepEqual(list.map(item => [item.source, item.competing]), [[middle, best]])
    assert.deepEqual(keepBest(plan, list).decisions, [{ source: middle, answer: 'delete' }])
}))

test('keeping a copy takes over the open question about the library copy', async () => sandbox('inherit', async root => {
    const { a, b, old } = copies
    for (const file of [a, b, old]) await write(root, file)
    const workspace = await Workspace.open(root, localFileSystem)
    const plan = await makePlan(workspace, [await row(workspace, a), await row(workspace, b)], choices, [], details)
    const kept = await resolveConflict(workspace, plan, b, 'keep', 'trash')
    const open = kept.operations.filter(item => item.issue)
    assert.deepEqual(open.map(item => [item.source, item.issue, item.competingPath]), [[b, 'MEDIA_ALREADY_IN_LIBRARY', old]])
}))

test('keeping an incoming copy sends the library copy to the trash first', async () => sandbox('library', async root => {
    const incoming = 'in/Example.Show.S01E02.mkv'
    const library = 'Example Show (2020)/Season 01/Example Show (2020) - S01E02 - Old.mkv'
    await write(root, incoming)
    await write(root, library)
    const workspace = await Workspace.open(root, localFileSystem)
    const plan = await makePlan(workspace, [await row(workspace, incoming)], choices, [], details)
    const operation = plan.operations[0]!
    assert.equal(operation.issue, 'MEDIA_ALREADY_IN_LIBRARY')
    assert.deepEqual(operation.answers, ['keep', 'delete', 'ignore'])
    const kept = await resolveConflict(workspace, plan, incoming, 'keep', true)
    assert.deepEqual(kept.operations.filter(item => item.action !== 'remove-folder' && item.action !== 'rename-folder').map(item => [item.source, item.action ?? 'move']),
        [[library, 'trash'], [incoming, 'move']])
    const trashed: string[] = []
    const journal = new Journal(join(root, 'journal.jsonl'))
    const run = await journal.execute(workspace, kept, () => {}, async file => { trashed.push(file); await unlink(file) })
    assert.equal(run.status, 'finished', run.error ?? '')
    assert.equal(trashed.length, 1)
    assert.equal(await readFile(join(root, ...(target + '.mkv').split('/')), 'utf8'), 'synthetic ' + incoming)
    const rollback = await journal.rollbackPlan(workspace, run)
    assert.deepEqual(rollback.excluded.filter(item => item.path === library), [{ path: library, reason: 'RESTORE_FROM_TRASH' }])
}))

test('rollback excludes a moved file that disappeared and still restores the others', async () => sandbox('partial-undo', async root => {
    await write(root, 'in/Example.Show.S01E02.mkv')
    await write(root, 'in/Example.Show.S01E03.mkv')
    const workspace = await Workspace.open(root, localFileSystem)
    const rows = [await row(workspace, 'in/Example.Show.S01E02.mkv'), await row(workspace, 'in/Example.Show.S01E03.mkv', 3)]
    const plan = await makePlan(workspace, rows, choices, [], details)
    const journal = new Journal(join(root, 'journal.jsonl'))
    const run = await journal.execute(workspace, plan, () => {})
    assert.equal(run.status, 'finished', run.error ?? '')
    await unlink(join(root, ...(target + '.mkv').split('/')))
    const rollback = await journal.rollbackPlan(workspace, run)
    assert.deepEqual(rollback.excluded, [{ path: target + '.mkv', reason: 'FILE_MISSING' }])
    assert.equal(rollback.operations.filter(item => !item.action).length, 1)
    assert.equal((await journal.execute(workspace, rollback, () => {})).status, 'finished')
    assert.equal(await readFile(join(root, 'in', 'Example.Show.S01E03.mkv'), 'utf8'), 'synthetic in/Example.Show.S01E03.mkv')
}))

test('sorted-folder rename tolerates new files and a blocked rename is recorded instead of failing the run', async () => sandbox('tri', async root => {
    await write(root, 'Incoming/Release/Example.Show.S01E02.mkv')
    await write(root, 'Incoming/Release/notes.txt')
    const workspace = await Workspace.open(root, localFileSystem)
    const plan = await makePlan(workspace, [await row(workspace, 'Incoming/Release/Example.Show.S01E02.mkv')], choices, [], details)
    assert.equal(plan.operations.at(-1)?.action, 'rename-folder')
    await writeFile(join(root, 'Incoming', 'desktop.ini'), 'shell')
    const journal = new Journal(join(root, '..', 'journal-tri-' + Date.now() + '.jsonl'))
    try {
        const run = await journal.execute(workspace, plan, () => {})
        assert.equal(run.status, 'finished', run.error ?? '')
        assert.equal(await readFile(join(root, '[TRI]Incoming', 'desktop.ini'), 'utf8'), 'shell')
        await writeFile(join(root, '[TRI]Incoming', 'thumbs.db'), 'cache')
        const rollback = await journal.rollbackPlan(workspace, run)
        assert.equal((await journal.execute(workspace, rollback, () => {})).status, 'finished')
        assert.equal(await readFile(join(root, 'Incoming', 'Release', 'Example.Show.S01E02.mkv'), 'utf8'), 'synthetic Incoming/Release/Example.Show.S01E02.mkv')

        const again = await makePlan(workspace, [await row(workspace, 'Incoming/Release/Example.Show.S01E02.mkv')], choices, [], details)
        assert.equal(again.operations.at(-1)?.action, 'rename-folder')
        await mkdir(join(root, '[TRI]Incoming'))
        const blocked = await journal.execute(workspace, again, () => {})
        assert.equal(blocked.status, 'finished', blocked.error ?? '')
        assert.deepEqual(blocked.skipped, [{ source: 'Incoming', reason: 'FILE_CONFLICT' }])
        assert.deepEqual((await journal.history()).find(item => item.id === blocked.id)?.skipped, blocked.skipped)
    } finally { await rm(journal.file, { force: true }) }
}))

test('an interrupted hard-link move is finished on resume and a stuck run can be dismissed', async () => sandbox('interrupted', async root => {
    await write(root, 'in/Example.Show.S01E02.mkv')
    await write(root, 'in/Example.Show.S01E03.mkv')
    const crashing: FileSystem = { ...localFileSystem, async move(source, destination) { await link(source, destination); throw new Error('CRASH') } }
    const broken = await Workspace.open(root, crashing)
    const workspace = await Workspace.open(root, localFileSystem)
    const plan: Plan = await makePlan(workspace, [await row(workspace, 'in/Example.Show.S01E02.mkv')], choices, [], details)
    const journal = new Journal(join(root, 'journal.jsonl'))
    const failed = await journal.execute(broken, plan, () => {})
    assert.equal(failed.status, 'failed')
    const stored = (await journal.history()).find(item => item.id === failed.id)!
    assert.equal(stored.pending, 'in/Example.Show.S01E02.mkv')
    const resume = await journal.resumePlan(workspace, stored)
    assert(resume.operations.every(item => !item.issue))
    assert.equal((await journal.execute(workspace, resume, () => {})).status, 'finished')
    await assert.rejects(() => stat(join(root, 'in', 'Example.Show.S01E02.mkv')))
    assert.equal(await readFile(join(root, ...(target + '.mkv').split('/')), 'utf8'), 'synthetic in/Example.Show.S01E02.mkv')

    const second = await makePlan(workspace, [await row(workspace, 'in/Example.Show.S01E03.mkv', 3)], choices, [], details)
    const stuck = await journal.execute(broken, second, () => {})
    await unlink(join(root, 'in', 'Example.Show.S01E03.mkv'))
    await writeFile(join(root, 'in', 'Example.Show.S01E03.mkv'), 'changed afterwards')
    const entry = (await journal.history()).find(item => item.id === stuck.id)!
    await assert.rejects(() => journal.resumePlan(workspace, entry), /RECOVERY_REQUIRED/u)
    await journal.dismiss(stuck.id)
    const dismissed = (await journal.history()).find(item => item.id === stuck.id)!
    assert.equal(dismissed.dismissed, true)
    await assert.rejects(() => journal.resumePlan(workspace, dismissed), /RESUME_UNAVAILABLE/u)
}))

test('journal skips malformed lines, compacts itself and keeps history identical', async () => sandbox('journal', async root => {
    const file = join(root, 'journal.jsonl')
    await writeFile(file, ['{"type":"start"}', '{"type":"start","run":{"id":5}}', '{"type":"done","id":"x"}', 'null', '[]', '{"type":"end","id":7}'].join('\n'))
    const journal = new Journal(file, { compactAfterEvents: 20 })
    assert.deepEqual(await journal.history(), [])
    const sources = Array.from({ length: 15 }, (_, index) => `in/Example.Show.S01E${String(index + 10)}.mkv`)
    for (const source of sources) await write(root, 'w/' + source)
    const workspace = await Workspace.open(join(root, 'w'), localFileSystem)
    const plan: Plan = { id: 'p', excluded: [], operations: await Promise.all(sources.map(async (source, index) => {
        const info = (await workspace.inspect(source))!
        return { source, destination: `out/${index}.mkv`, size: info.size, modified: info.modified, fileId: info.id, issue: null }
    })) }
    const run = await journal.execute(workspace, plan, () => {})
    assert.equal(run.status, 'finished', run.error ?? '')
    const before = await journal.history()
    assert.equal(before[0]?.completed.length, 15)
    const lines = (await readFile(file, 'utf8')).split('\n').filter(Boolean)
    assert(lines.length <= 2, `journal still has ${lines.length} lines`)
    assert.deepEqual(await new Journal(file).history(), before)
    await journal.markUndone('legacy-plan:old')
    assert.equal((await journal.history([{ ...before[0]!, id: 'legacy-plan:old', status: 'finished' }])).find(item => item.id === 'legacy-plan:old')?.status, 'undone')
    await journal.clear()
    assert.deepEqual(await journal.history(), [])
    assert((await readFile(file, 'utf8')).split('\n').filter(Boolean).length <= 2)
}))

test('a double episode and a single one that share an episode are both kept, never offered as duplicates', async () => sandbox('overlap', async root => {
    const double = 'in/Example.Show.S01E02E03.mkv'
    const single = 'in/Example.Show.S01E02.mkv'
    await write(root, double)
    await write(root, single)
    await write(root, 'Example Show (2020)/Season 01/Example Show (2020) - S01E03 - Third.mkv', 'library copy')
    const workspace = await Workspace.open(root, localFileSystem)
    const rows = [{ ...await row(workspace, double), episodes: [2, 3] }, await row(workspace, single)]
    const plan = await makePlan(workspace, rows, choices, [], details)
    const moves = plan.operations.filter(item => !item.action)
    assert.deepEqual(moves.map(item => [item.source, item.issue]), [[double, null], [single, null]])
    assert.notEqual(moves[0]!.destination, moves[1]!.destination)


    // The very same episodes already in the library still ask the question.
    await write(root, 'Example Show (2020)/Season 01/Example Show (2020) - S01E02 - Old.mkv', 'library single')
    const library = await makePlan(workspace, [await row(workspace, single)], choices, [], details)
    assert.equal(library.operations.find(item => item.source === single)?.issue, 'MEDIA_ALREADY_IN_LIBRARY')
}))

test('a library folder whose name ends with a dot is never doubled by a dot-less sibling', { skip: process.platform !== 'win32' }, async () => sandbox('dot', async root => {
    // Windows drops a trailing dot unless the path is extended; Episort cannot open such a folder safely.
    const dotted = '\\\\?\\' + join(root, 'Example Show (2020).')
    await mkdir(dotted)
    try {
        await write(root, 'in/Example.Show.S01E02.mkv')
        const workspace = await Workspace.open(root, localFileSystem)
        const plan = await makePlan(workspace, [await row(workspace, 'in/Example.Show.S01E02.mkv')], choices, [], details)
        assert.equal(plan.operations.find(item => !item.action)?.issue, 'FOLDER_NAME_UNSUPPORTED')
        assert.deepEqual(plan.operations.find(item => !item.action)?.answers, undefined)
    } finally { await rm(dotted, { recursive: true, force: true }) }
}))
