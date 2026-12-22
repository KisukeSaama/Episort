import assert from 'node:assert/strict'
import { link, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { WorkspaceService } from '../main/service.ts'
import type { MainServices } from '../main/service.ts'
import { localFileSystem, Workspace } from '../filesystem/workspace.ts'
import type { FileSystem } from '../filesystem/workspace.ts'
import { Journal } from '../persistence/journal.ts'
import type { Plan, Preferences, RunSummary } from '../shared/model.ts'
import type { TmdbClient } from '../tmdb/client.ts'

/**
 * A local filesystem that dies during the move numbered `crashAt`: by default the destination is linked and the source
 * stays; with `complete` the move happened but its record never did.
 */
function crashing(crashAt: () => number, complete = false): FileSystem {
    let moves = 0
    return {
        ...localFileSystem,
        async move(source, destination) {
            if (++moves === crashAt()) {
                if (complete) await localFileSystem.move(source, destination)
                else await link(source, destination)
                throw new Error('CRASH')
            }
            await localFileSystem.move(source, destination)
        },
    }
}

function service(root: string, config: string, journal: Journal, local: FileSystem): WorkspaceService {
    const preferences: Preferences = { language: 'en', lastLocalFolder: root, remote: null, workspace: 'local' }
    const main: MainServices = {
        updateSettings: async () => preferences, secret: async () => '', openDialog: async () => [],
        trash: async () => {}, reveal: async () => {}, openPath: async () => {}, copyText: async () => {},
    }
    return new WorkspaceService(main, { emit: () => {}, busy: () => {}, progress: () => {}, log: () => {} },
        { config, preferences, client: {} as TmdbClient, journal, local })
}

async function sortedRun(root: string, journal: Journal, count: number, local: FileSystem = localFileSystem) {
    const sources = Array.from({ length: count }, (_, index) => `in/Example.Show.E${String(index).padStart(4, '0')}.mkv`)
    await mkdir(join(root, 'in'), { recursive: true })
    for (const source of sources) await writeFile(join(root, ...source.split('/')), 'synthetic ' + source)
    const workspace = await Workspace.open(root, local)
    const plan: Plan = { id: 'sort', excluded: [], operations: await Promise.all(sources.map(async (source, index) => {
        const info = (await workspace.inspect(source))!
        return { source, destination: `Example Show/Season 01/E${String(index).padStart(4, '0')}.mkv`, size: info.size, modified: info.modified, fileId: info.id, issue: null }
    })) }
    const run = await journal.execute(workspace, plan, () => {})
    return { run, sources }
}

/** Emulates the process being killed during the run: its `end` record never reached the journal. */
async function forgetEnd(file: string, id: string): Promise<void> {
    const lines = (await readFile(file, 'utf8')).split('\n')
    const kept = lines.filter(line => !(line.includes('"type":"end"') && line.includes(`"id":"${id}"`)))
    assert.equal(kept.length, lines.length - 1, 'the interrupted run had one end record')
    await writeFile(file, kept.join('\n'))
}

async function sandbox(): Promise<{ base: string; root: string; config: string; file: string }> {
    const base = await mkdtemp(join(tmpdir(), 'episort-undo-'))
    const root = join(base, 'workspace')
    const config = join(base, 'config')
    await mkdir(root, { recursive: true })
    await mkdir(config, { recursive: true })
    return { base, root, config, file: join(config, 'journal.jsonl') }
}

async function interruptedUndo(count: number, crashAt: number) {
    const { base, root, config, file } = await sandbox()
    const { run: sorted, sources } = await sortedRun(root, new Journal(file, { compactAfterEvents: 1e9 }), count)
    assert.equal(sorted.status, 'finished', sorted.error ?? '')
    let limit = crashAt
    const first = service(root, config, new Journal(file, { compactAfterEvents: 1e9 }), crashing(() => limit))
    await first.start()
    const undo = await first.rollbackPlan(sorted.id)
    assert.deepEqual(undo.excluded, [])
    const broken = await first.rollback(undo.id)
    assert.equal(broken.status, 'failed')
    assert.equal(broken.undoes, sorted.id, 'an undo names the run it reverses')
    limit = 0
    await forgetEnd(file, broken.id)
    // Restart: a new journal and a new service read the file again.
    const restarted = service(root, config, new Journal(file), localFileSystem)
    await restarted.start()
    return { base, root, sorted, broken, sources, restarted }
}

function find(history: RunSummary[], id: string): RunSummary {
    const entry = history.find(item => item.id === id)
    assert(entry, 'run ' + id + ' is in the history')
    return entry
}

test('undoing again after a crash during an undo restores the rest without false missing files', { timeout: 240_000 }, async () => {
    const { base, root, sorted, broken, sources, restarted } = await interruptedUndo(1501, 502)
    try {
        const before = await restarted.history()
        assert.equal(find(before, sorted.id).status, 'finished')
        assert.equal(find(before, broken.id).status, 'running')
        assert.equal(find(before, broken.id).undoes, sorted.id)

        const again = await restarted.rollbackPlan(sorted.id)
        assert.deepEqual(again.excluded, [])
        const finished = await restarted.rollback(again.id)
        assert.equal(finished.status, 'finished', finished.error ?? '')
        assert.equal(finished.undoes, sorted.id)

        const after = await restarted.history()
        assert.equal(find(after, sorted.id).status, 'undone')
        assert.equal(find(after, broken.id).dismissed, true, 'the stale undo no longer offers to resume')
        assert.equal((await readdir(join(root, 'in'))).length, sources.length)
        assert.deepEqual(await readdir(root), ['in'], 'the folders the run created are gone')
    } finally { await rm(base, { recursive: true, force: true }) }
})

test('resuming an interrupted undo finishes it and marks the original run undone', { timeout: 60_000 }, async () => {
    const { base, root, sorted, broken, sources, restarted } = await interruptedUndo(40, 13)
    try {
        const resume = await restarted.resumePlan(broken.id)
        assert.deepEqual(resume.excluded, [], 'steps already done are not left out')
        const done = await restarted.execute(resume.id)
        assert.equal(done.status, 'finished', done.error ?? '')
        const after = await restarted.history()
        assert.equal(find(after, sorted.id).status, 'undone')
        assert.equal(find(after, broken.id).dismissed, true)
        assert.equal(find(after, broken.id).resumedBy, done.id)
        assert.equal((await readdir(join(root, 'in'))).length, sources.length)
        await assert.rejects(restarted.rollbackPlan(sorted.id), /ROLLBACK_UNAVAILABLE/u)
    } finally { await rm(base, { recursive: true, force: true }) }
})

test('restoring a run that was interrupted and resumed brings back the file that was moving at the crash', { timeout: 60_000 }, async () => {
    const { base, root, config, file } = await sandbox()
    try {
        let limit = 5
        const { run: failed, sources } = await sortedRun(root, new Journal(file), 10, crashing(() => limit, true))
        assert.equal(failed.status, 'failed')
        limit = 0
        const host = service(root, config, new Journal(file), localFileSystem)
        await host.start()
        const resume = await host.resumePlan(failed.id)
        assert.deepEqual(resume.excluded, [])
        const finished = await host.execute(resume.id)
        assert.equal(finished.status, 'finished', finished.error ?? '')
        const history = await host.history()
        assert.equal(find(history, failed.id).status, 'finished', 'a resumed run that completed is no longer failed')
        // Newest first, as the history lists them: the older run then removes the folders it created.
        for (const id of [finished.id, failed.id]) {
            const undo = await host.rollbackPlan(id)
            assert.deepEqual(undo.excluded, [])
            assert.equal((await host.rollback(undo.id)).status, 'finished')
        }
        assert.deepEqual((await readdir(join(root, 'in'))).sort(), sources.map(source => source.slice(3)).sort())
        assert.deepEqual(await readdir(root), ['in'])
    } finally { await rm(base, { recursive: true, force: true }) }
})

test('a resume plan says which step is blocked and why', async () => {
    const { base, root, config, file } = await sandbox()
    try {
        let limit = 2
        const { run: failed } = await sortedRun(root, new Journal(file), 4, crashing(() => limit))
        limit = 0
        await writeFile(join(root, 'Example Show', 'Season 01', 'E0003.mkv'), 'someone else')
        const host = service(root, config, new Journal(file), localFileSystem)
        await host.start()
        const resume = await host.resumePlan(failed.id)
        assert.deepEqual(resume.excluded, [{ path: 'in/Example.Show.E0003.mkv', reason: 'DESTINATION_OCCUPIED' }])
    } finally { await rm(base, { recursive: true, force: true }) }
})
