import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Endpoint } from '../main/rpc.ts'
import type { RpcMessage } from '../main/rpc.ts'
import { omitStep } from '../main/workflow.ts'
import { renamedPath, WorkspaceService } from '../main/service.ts'
import type { MainServices, ServiceOptions } from '../main/service.ts'
import { Updater } from '../main/updater.ts'
import type { UpdateFeed } from '../main/updater.ts'
import type { Candidate, MatchProgress, Plan, Preferences, ScanResult } from '../shared/model.ts'
import type { TmdbClient } from '../tmdb/client.ts'
import type { FileSystem } from '../filesystem/workspace.ts'

const identity: Candidate = { id: 21, kind: 'series', title: 'Example Show', original: '', overview: '', year: 2020, poster: null }

function fakeClient(overrides: Partial<Record<'search' | 'details', unknown>> = {}): TmdbClient {
    return {
        quotaRetryAt: 0,
        onQuotaPause: () => () => {},
        status: async () => 'READY',
        search: async () => [identity],
        details: async () => ({ identity, groups: [], episodes: [{ id: 5, season: 1, number: 2, title: 'Pilot', date: null }] }),
        ...overrides,
    } as unknown as TmdbClient
}

function harness(root: string, config: string, options: Partial<ServiceOptions> = {}) {
    const events: { name: string; value: unknown }[] = []
    let preferences: Preferences = { language: 'en', lastLocalFolder: root, remote: null, workspace: 'local' }
    const trashed: string[] = []
    const main: MainServices = {
        updateSettings: async change => (preferences = { ...preferences, ...change }),
        secret: async () => 'saved-secret',
        openDialog: async () => [],
        trash: async file => { trashed.push(file) },
        reveal: async () => {}, openPath: async () => {}, copyText: async () => {},
    }
    const service = new WorkspaceService(main, {
        emit: (name, value) => events.push({ name, value }), busy: () => {}, progress: () => {}, log: () => {},
    }, { config, preferences, client: fakeClient(), ...options })
    return { service, events, trashed, get preferences() { return preferences } }
}

async function sandbox<T>(action: (root: string, config: string) => Promise<T>): Promise<T> {
    const base = await mkdtemp(join(tmpdir(), 'episort-host-'))
    try {
        const root = join(base, 'workspace')
        const config = join(base, 'config')
        await mkdir(root, { recursive: true })
        await mkdir(config, { recursive: true })
        return await action(root, config)
    } finally { await rm(base, { recursive: true, force: true }) }
}

test('rpc endpoints answer calls with values or stable codes and refuse unknown methods', async () => {
    let left: Endpoint
    const right = new Endpoint(message => left.receive(structuredClone(message)), {
        handlers: { add: (a: number, b: number) => a + b, fail: () => { throw new Error('C:\\secret\\path failed') }, coded: () => { throw new Error('FILE_UNAVAILABLE') } },
    })
    const events: unknown[] = []
    left = new Endpoint(message => right.receive(structuredClone(message)), { onEvent: (name, value) => events.push([name, value]) })
    assert.equal(await left.call('add', 2, 3), 5)
    await assert.rejects(left.call('fail'), /^Error: OPERATION_FAILED$/u)
    await assert.rejects(left.call('coded'), /^Error: FILE_UNAVAILABLE$/u)
    await assert.rejects(left.call('toString'), /IPC_FORBIDDEN/u)
    await assert.rejects(left.call('__proto__'), /IPC_FORBIDDEN/u)
    right.emit('progress', { done: 1 })
    assert.deepEqual(events, [['progress', { done: 1 }]])
    left.receive({ kind: 'nonsense' })
    const hanging = new Endpoint((_message: RpcMessage) => {})
    const pending = hanging.call('anything')
    hanging.close('WORKSPACE_HOST_RESTARTED')
    await assert.rejects(pending, /WORKSPACE_HOST_RESTARTED/u)
    await assert.rejects(hanging.call('again'), /WORKSPACE_HOST_RESTARTED/u)
})

test('omitting a step keeps the rest of the plan, drops the folder steps above it and frees its rival', () => {
    const base = { size: 1, modified: 1, fileId: null }
    const plan: Plan = {
        id: 'p1', excluded: [],
        operations: [
            { ...base, source: 'in/a.mkv', destination: 'Show/Season 01/a.mkv', issue: null },
            { ...base, source: 'in/b.mkv', destination: 'Show/Season 01/a.mkv', issue: 'DUPLICATE_DESTINATION', competingPath: 'in/a.mkv', answers: ['keep', 'delete', 'ignore'] },
            { ...base, source: 'other/c.mkv', destination: 'Show/Season 01/c.mkv', issue: null },
            { ...base, source: 'in', destination: '[TRI]in', action: 'rename-folder', children: [], issue: null },
            { ...base, source: 'other', destination: '', action: 'remove-folder', children: [], issue: null },
        ],
    }
    const next = omitStep(plan, 'in/a.mkv')
    assert.notEqual(next.id, plan.id)
    assert.deepEqual(next.operations.map(item => item.source), ['in/b.mkv', 'other/c.mkv', 'other'])
    assert.equal(next.operations[0]!.issue, null)
    assert.equal(next.operations[0]!.competingPath, undefined)
    assert.deepEqual(next.excluded, [{ path: 'in/a.mkv', reason: 'SKIPPED' }])
    assert.throws(() => omitStep(plan, 'missing.mkv'), /STALE_PLAN/u)
    const backup: Plan = { id: 'p2', excluded: [], operations: [
        { ...base, source: 'Show/x.mkv', destination: '.episort-backups/p/Show/x.mkv', action: 'backup', issue: null },
        { ...base, source: 'in/x.mkv', destination: 'Show/x.mkv', issue: null },
    ] }
    assert.deepEqual(omitStep(backup, 'in/x.mkv').operations, [])
    assert.equal(renamedPath('in/sub', 'in', '[TRI]in'), '[TRI]in/sub')
    assert.equal(renamedPath('inbox', 'in', '[TRI]in'), 'inbox')
})

test('workspace host resolves the scan with rows and streams TMDB matches separately', async () => sandbox(async (root, config) => {
    await mkdir(join(root, 'Downloads'))
    await writeFile(join(root, 'Downloads', 'Example.Show.S01E02.mkv'), 'bytes')
    await writeFile(join(root, 'Downloads', 'Other.Thing.S01E01.mkv'), 'bytes')
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const { service, events } = harness(root, config, {
        client: fakeClient({ search: async (query: string) => { await gate; return query.startsWith('Example') ? [identity] : [] } }),
    })
    await service.start()
    await service.analyseFolder(root, 'local')
    assert.equal((await service.workspace()).connected, true)
    await assert.rejects(service.selectFolder('../outside'), /UNSAFE_PATH|FOLDER_UNAVAILABLE/u)
    await assert.rejects(service.selectFolder(17), /FOLDER_UNAVAILABLE/u)
    await service.selectFolder('Downloads')
    const scan = JSON.parse(await service.scan()) as ScanResult
    // The scan answered while every TMDB lookup is still waiting.
    assert.equal(scan.rows.length, 2)
    assert.equal(scan.matches, undefined)
    release()
    for (let index = 0; index < 100 && !events.some(event => event.name === 'match-progress' && (event.value as MatchProgress).finished); index++) await delay(10)
    const progress = events.filter(event => event.name === 'match-progress').map(event => event.value as MatchProgress)
    const results = progress.flatMap(item => item.matches)
    assert.equal(progress.at(-1)!.finished, true)
    assert.equal(progress.at(-1)!.done, 2)
    assert.deepEqual(results.map(item => item.status).sort(), ['matched', 'none'])
    assert.ok(results.every(item => !('details' in item)))
    // Details found while matching are served from the host without another request.
    const details = await service.detailsOf(identity, 'aired', '')
    assert.equal(details.episodes.length, 1)
    await assert.rejects(service.detailsOf({ ...identity, id: -1 }, 'aired', ''), /TMDB_ID_INVALID/u)
    await assert.rejects(service.detailsOf(identity, 'weird', ''), /TMDB_ORDER_INVALID/u)
    await assert.rejects(service.retryMatching('other-scan', []), /STALE_SCAN/u)
}))

test('a skipped step leaves the current plan and its answers in place, and history sends summaries', async () => sandbox(async (root, config) => {
    await mkdir(join(root, 'Downloads'))
    await writeFile(join(root, 'Downloads', 'Example.Show.S01E02.mkv'), 'one')
    await writeFile(join(root, 'Downloads', 'Example.Show.S01E02.copy.mkv'), 'two')
    await writeFile(join(root, 'Downloads', 'keep.txt'), 'other file')
    const { service } = harness(root, config)
    await service.start()
    await service.analyseFolder(root, 'local')
    await service.selectFolder('Downloads')
    const scan = JSON.parse(await service.scan()) as ScanResult
    const review = JSON.parse(await service.validatePattern(scan.id, '[]')) as { id: string }
    const group = scan.rows[0]!.group
    const plan = await service.plan(review.id, [{ group, identity, order: 'aired', episodeGroup: '' }], [])
    const duplicate = plan.operations.find(item => item.issue)
    assert.ok(duplicate, 'two copies of one episode ask a question')
    const skipped = await service.omitOperation(plan.id, duplicate.source)
    assert.ok(skipped.operations.every(item => !item.issue))
    await assert.rejects(service.execute(plan.id), /PLAN_NOT_VALIDATED/u)
    const run = await service.execute(skipped.id)
    assert.equal(run.status, 'finished')
    assert.equal(await readFile(join(root, duplicate.source), 'utf8').then(() => true), true)
    const history = await service.history()
    const entry = history.find(item => item.id === run.id)!
    assert.equal(entry.total, run.operations.length)
    assert.equal('operations' in entry, false)
    assert.deepEqual((await service.historyRun(run.id)).operations, run.operations)
    assert.equal(entry.done, run.completed.length)
    await assert.rejects(service.historyRun('../../etc'), /RUN_UNAVAILABLE/u)
}))

test('the last local folder is only a memory: never opened at launch, offered only while it is there', async () => sandbox(async (root, config) => {
    const present = harness(root, config)
    await present.service.start()
    let state = await present.service.workspace()
    assert.equal(state.connected, false, 'nothing is opened at launch')
    assert.equal(state.folder, null)
    assert.equal(state.startingFolder, root, 'the welcome offers the last folder')
    assert.equal(state.unavailable, false)
    assert.equal(present.service.currentNotice(), null)

    await rename(root, root + '-moved')
    const missing = harness(root, config)
    await missing.service.start()
    state = await missing.service.workspace()
    assert.equal(state.connected, false)
    assert.equal(state.startingFolder, null, 'a missing last folder is simply not offered')
    assert.equal(state.unavailable, false, 'and never blocks the window')
    assert.equal(missing.service.currentNotice(), null)
    assert.deepEqual(missing.events, [])
    await assert.rejects(missing.service.analyseFolder(root, 'local'), /FOLDER_UNAVAILABLE/u)
    await rename(root + '-moved', root)
}))

test('an analysed folder that disappears drops the analysis with a notice, and adding it again works', async () => sandbox(async (root, config) => {
    const { service, events } = harness(root, config)
    await service.start()
    await service.analyseFolder(root, 'local')
    await rename(root, root + '-moved')
    const state = await service.workspace()
    assert.equal(state.connected, false)
    assert.equal(state.unavailable, true)
    assert.deepEqual(state.items, [])
    assert.deepEqual(events.at(-1), { name: 'workspace-change', value: 'WORKSPACE_UNAVAILABLE' })
    await rename(root + '-moved', root)
    const again = await service.analyseFolder(root, 'local')
    assert.equal(again.connected, true)
    assert.equal(again.unavailable, false)
}))

test('SFTP connection attempts can be abandoned, report changed host keys and never block choosing local', async () => sandbox(async (root, config) => {
    const profile = { host: 'example.invalid', port: 22, username: 'me', root: '/media', auth: 'password' as const, keyFile: '' }
    let closed = 0
    let finish!: (fs: FileSystem) => void
    const remote = { close: () => { closed++ } } as unknown as FileSystem
    const { service } = harness(root, config, {
        connect: async () => new Promise<FileSystem>(resolve => { finish = resolve }),
    })
    await service.start()
    await service.analyseFolder(root, 'local')
    const pending = service.connectRemote(profile, 'pw')
    await delay(5)
    assert.equal((await service.workspace()).connecting, true)
    await assert.rejects(service.scan(), /WORKSPACE_BUSY/u)
    await service.cancelConnect()
    finish(remote)
    await assert.rejects(pending, /SFTP_CONNECT_CANCELLED/u)
    assert.equal(closed, 1)
    assert.equal((await service.workspace()).connected, true, 'the local analysis stays open')
    await assert.rejects(service.connectRemote({ ...profile, port: 0 }, 'pw'), /SFTP_PROFILE_INVALID/u)
    await assert.rejects(service.connectRemote({ ...profile, auth: 'key', keyFile: 'C:/not-chosen' }, ''), /SFTP_PROFILE_INVALID/u)

    const changed = Object.assign(new Error('SFTP_HOST_KEY_CHANGED'), { host: 'example.invalid', keyType: 'ssh-ed25519', key: 'AAAA', fingerprint: 'SHA256:new' })
    const second = harness(root, config, { connect: async () => { throw changed } })
    await second.service.start()
    await assert.rejects(second.service.connectRemote(profile, 'pw'), /SFTP_HOST_KEY_CHANGED/u)
    assert.deepEqual((await second.service.workspace()).hostKeyChanged, { host: 'example.invalid', fingerprint: 'SHA256:new' })
    await assert.rejects(second.service.trustHostKey('SHA256:other'), /SFTP_HOST_KEY_INVALID/u)
}))

test('updates install at launch, wait for running file operations and relaunch on request', async () => {
    const listeners = new Map<string, (value: { version?: string } | Error) => void>()
    let installs = 0
    let checks = 0
    const feed: UpdateFeed = {
        checkForUpdates: async () => { checks++ },
        quitAndInstall: () => { installs++ },
        on: (event, listener) => listeners.set(event, listener),
    }
    let now = 0
    let busy = true
    const statuses: string[] = []
    const updater = new Updater(feed, { busy: () => busy, notify: status => statuses.push(status.status), log: () => {}, now: () => now, startupTimeout: 1 })
    await updater.start()
    assert.equal(checks, 1)
    listeners.get('update-available')!({ version: '9.0.0' })
    listeners.get('update-downloaded')!({ version: '9.0.0' })
    assert.equal(installs, 0, 'never while files are moving')
    busy = false
    updater.idle()
    assert.equal(installs, 1)
    assert.deepEqual(statuses, ['downloading', 'ready'])
    updater.stop()

    const later = new Updater(feed, { busy: () => false, notify: () => {}, log: () => {}, now: () => now, startupTimeout: 1 })
    await later.start()
    now = 10 * 60_000
    listeners.get('update-downloaded')!({ version: '9.0.1' })
    assert.equal(installs, 1, 'a download after the launch window waits for the button')
    later.install()
    assert.equal(installs, 2)
    later.stop()
})
