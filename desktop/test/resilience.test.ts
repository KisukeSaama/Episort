import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Endpoint, HostLink } from '../main/rpc.ts'
import { Updater } from '../main/updater.ts'
import type { UpdateFeed } from '../main/updater.ts'
import { WorkspaceService } from '../main/service.ts'
import type { MainServices } from '../main/service.ts'
import { scanWorkspace } from '../domain/scan.ts'
import { folderMoveError, localFileSystem, Workspace } from '../filesystem/workspace.ts'
import type { FileSystem } from '../filesystem/workspace.ts'
import type { Preferences, UpdateStatus } from '../shared/model.ts'
import type { TmdbClient } from '../tmdb/client.ts'

async function sandbox<T>(action: (root: string, config: string) => Promise<T>): Promise<T> {
    const base = await mkdtemp(join(tmpdir(), 'episort-resilience-'))
    try {
        const root = join(base, 'workspace')
        const config = join(base, 'config')
        await mkdir(root, { recursive: true })
        await mkdir(config, { recursive: true })
        return await action(root, config)
    } finally { await rm(base, { recursive: true, force: true }) }
}

test('host calls wait a bounded time for a port and fail for good once the host gave up', async () => {
    const link = new HostLink(30)
    await assert.rejects(link.call('workspace', []), /^Error: IPC_UNAVAILABLE$/u)

    const waiting = link.call('add', [2, 3])
    let right: Endpoint
    const left = new Endpoint(message => right.receive(structuredClone(message)))
    right = new Endpoint(message => left.receive(structuredClone(message)), { handlers: { add: (a: number, b: number) => a + b } })
    link.connect(left)
    assert.equal(await waiting, 5)

    link.lost()
    const afterLoss = link.call('add', [1, 1])
    link.fail('WORKSPACE_HOST_FAILED')
    await assert.rejects(afterLoss, /WORKSPACE_HOST_FAILED/u)
    await assert.rejects(link.call('add', [1, 1]), /WORKSPACE_HOST_FAILED/u)
    link.connect(new Endpoint(() => {}))
    await assert.rejects(link.call('add', [1, 1]), /WORKSPACE_HOST_FAILED/u)
})

function feed() {
    const listeners = new Map<string, (value: { version?: string } | Error) => void>()
    let installs = 0
    const value: UpdateFeed = {
        checkForUpdates: async () => {},
        quitAndInstall: () => { installs++ },
        on: (event, listener) => listeners.set(event, listener),
    }
    return { value, listeners, get installs() { return installs } }
}

test('a failed update download leaves the downloading state', async () => {
    const source = feed()
    const statuses: UpdateStatus[] = []
    const updater = new Updater(source.value, { busy: () => false, notify: status => statuses.push(status), log: () => {}, startupTimeout: 1 })
    await updater.start()
    source.listeners.get('update-available')!({ version: '9.0.0' })
    assert.equal(updater.status.status, 'downloading')
    source.listeners.get('error')!(new Error('network'))
    assert.equal(updater.status.status, 'none')
    assert.deepEqual(statuses.at(-1), { status: 'none', version: null })
    updater.stop()
})

test('a launch update waits for the button when a link opened the app or the user started working', async () => {
    let held = true
    const source = feed()
    const updater = new Updater(source.value, { busy: () => false, notify: () => {}, log: () => {}, startupTimeout: 1, now: () => 0, holdLaunchInstall: () => held })
    await updater.start()
    source.listeners.get('update-downloaded')!({ version: '9.0.0' })
    assert.equal(source.installs, 0, 'the link and the work in progress are kept')
    assert.equal(updater.status.status, 'ready')
    updater.install()
    assert.equal(source.installs, 1, 'the relaunch button still installs')
    updater.stop()
    held = false
})

test('folder moves map a sharing violation to FILE_IN_USE', () => {
    assert.equal(folderMoveError('error IOException 80070020').message, 'FILE_IN_USE')
    assert.equal(folderMoveError('error IOException 80070021').message, 'FILE_IN_USE')
    assert.equal(folderMoveError('error UnauthorizedAccessException 80070005').message, 'PERMISSION_DENIED')
    assert.equal(folderMoveError('error PathTooLongException 800700CE').message, 'PATH_TOO_LONG')
    assert.doesNotMatch(folderMoveError('error IOException 800700B7').message, /^[A-Z_]+$/u)
})

test('a folder rename issued right when the helper goes idle still succeeds', { skip: process.platform !== 'win32' }, async t => sandbox(async root => {
    const rename = localFileSystem.renameFolder!
    await mkdir(join(root, 'A'))
    t.mock.timers.enable({ apis: ['setTimeout'] })
    try {
        await rename(join(root, 'A'), join(root, 'B'))
        // The helper's idle delay ends now; the next request comes before the old helper has exited.
        t.mock.timers.tick(3000)
        await rename(join(root, 'B'), join(root, 'C'))
    } finally { t.mock.timers.reset() }
}))

function service(root: string, config: string, local: FileSystem = localFileSystem) {
    const events: unknown[] = []
    const preferences: Preferences = { language: 'en', lastLocalFolder: root, remote: null, workspace: 'local' }
    const main: MainServices = {
        updateSettings: async () => preferences, secret: async () => '', openDialog: async () => [],
        trash: async () => {}, reveal: async () => {}, openPath: async () => {}, copyText: async () => {},
    }
    const host = new WorkspaceService(main, { emit: (name, value) => events.push([name, value]), busy: () => {}, progress: () => {}, log: () => {} },
        { config, preferences, client: { quotaRetryAt: 0, onQuotaPause: () => () => {}, search: async () => [] } as unknown as TmdbClient, local })
    return { host, events }
}

test('a refused request never drops a healthy workspace', async () => sandbox(async (root, config) => {
    const { host } = service(root, config)
    await host.start()
    await host.analyseFolder(root, 'local')
    let code = ''
    await host.chooseLocalInputs('yes').catch(error => { code = host.failure(error, 'chooseLocalInputs') })
    assert.notEqual(code, 'WORKSPACE_UNAVAILABLE')
    assert.equal((await host.workspace()).connected, true)
}))

test('a workspace root that vanishes during a scan fails it instead of returning part of it', async () => sandbox(async (root, config) => {
    for (const folder of ['a', 'b', 'c', 'd', 'e', 'f']) {
        await mkdir(join(root, 'in', folder), { recursive: true })
        await writeFile(join(root, 'in', folder, 'Example.Show.S01E02.mkv'), 'synthetic')
    }
    let moved = false
    const vanishing: FileSystem = {
        ...localFileSystem,
        async entries(directory) {
            const list = await localFileSystem.entries(directory)
            if (!moved && directory.endsWith(join('in', 'a'))) { moved = true; await rename(root, root + '-gone') }
            return list
        },
    }
    try {
        const workspace = await Workspace.open(root, vanishing)
        await assert.rejects(scanWorkspace(workspace, 'in', [], AbortSignal.timeout(10_000), () => {}, 1), /WORKSPACE_UNAVAILABLE/u)
    } finally { if (moved) await rename(root + '-gone', root) }
}))
