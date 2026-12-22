import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path, { join } from 'node:path'
import { test } from 'node:test'
import { WorkspaceService } from '../main/service.ts'
import type { MainServices, ServiceOptions } from '../main/service.ts'
import { localFileSystem, Workspace } from '../filesystem/workspace.ts'
import type { FileSystem } from '../filesystem/workspace.ts'
import { insideFolder, localFolderPath, remoteFolderPath, remoteParent } from '../filesystem/folder-path.ts'
import { Journal, locationOf } from '../persistence/journal.ts'
import { legacyScope } from '../persistence/legacy.ts'
import { importSettings, normalizeSettings } from '../persistence/settings-file.ts'
import type { Candidate, Plan, Preferences, ScanResult } from '../shared/model.ts'
import type { TmdbClient } from '../tmdb/client.ts'

const identity: Candidate = { id: 21, kind: 'series', title: 'Example Show', original: '', overview: '', year: 2020, poster: null }

const client = {
    quotaRetryAt: 0, onQuotaPause: () => () => {}, status: async () => 'READY', search: async () => [identity],
    details: async () => ({ identity, groups: [], episodes: [{ id: 5, season: 1, number: 2, title: 'Pilot', date: null }] }),
} as unknown as TmdbClient

function harness(config: string, preferences: Preferences, options: Partial<ServiceOptions> = {}, dialog: string[] = []) {
    const events: { name: string; value: unknown }[] = []
    let saved = preferences
    const dialogs: { kind: string; defaultPath: string | undefined }[] = []
    const main: MainServices = {
        updateSettings: async change => (saved = { ...saved, ...change }),
        secret: async () => 'saved-secret',
        openDialog: async (kind, defaultPath) => { dialogs.push({ kind, defaultPath }); return dialog },
        trash: async file => { await rm(file) },
        reveal: async () => {}, openPath: async () => {}, copyText: async () => {},
    }
    const service = new WorkspaceService(main, {
        emit: (name, value) => events.push({ name, value }), busy: () => {}, progress: () => {}, log: () => {},
    }, { config, preferences, client, ...options })
    return { service, events, dialogs, get preferences() { return saved } }
}

async function sandbox<T>(action: (base: string) => Promise<T>): Promise<T> {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'episort-folder-')))
    try {
        await mkdir(join(base, 'config'))
        return await action(base)
    } finally { await rm(base, { recursive: true, force: true }) }
}

const local = (preferences: Partial<Preferences> = {}): Preferences => ({ language: 'en', lastLocalFolder: null, remote: null, workspace: 'local', ...preferences })

async function sortWhole(service: WorkspaceService): Promise<{ plan: Plan; run: Awaited<ReturnType<WorkspaceService['execute']>> }> {
    const scan = JSON.parse(await service.scan()) as ScanResult
    const review = JSON.parse(await service.validatePattern(scan.id, '[]')) as { id: string }
    const plan = await service.plan(review.id, [{ group: scan.rows[0]!.group, identity, order: 'aired', episodeGroup: '' }], [])
    return { plan, run: await service.execute(plan.id) }
}

/** A server whose `/` is a local temporary folder, reached with POSIX paths like an SFTP session. */
function fakeServer(base: string): FileSystem {
    const toLocal = (remote: string) => join(base, ...remote.split('/').filter(Boolean))
    const toRemote = (file: string) => '/' + path.relative(base, file).split(path.sep).filter(Boolean).join('/')
    return {
        real: async remote => toRemote(await realpath(toLocal(remote))),
        info: remote => localFileSystem.info(toLocal(remote)),
        entries: remote => localFileSystem.entries(toLocal(remote)),
        mkdir: remote => localFileSystem.mkdir(toLocal(remote)),
        move: (source, destination) => localFileSystem.move(toLocal(source), toLocal(destination)),
        remove: remote => localFileSystem.remove!(toLocal(remote)),
        removeFolder: remote => localFileSystem.removeFolder!(toLocal(remote)),
        readSample: (remote, offset, length) => localFileSystem.readSample!(toLocal(remote), offset, length),
        space: async () => null,
        close() {},
    }
}

test('renderer folder paths must be absolute and plain, with Windows prefixes handled on purpose', () => {
    assert.equal(localFolderPath('C:\\Media\\Shows\\', 'win32'), 'C:\\Media\\Shows')
    assert.equal(localFolderPath('D:/Downloads', 'win32'), 'D:\\Downloads')
    assert.equal(localFolderPath('C:\\', 'win32'), 'C:\\')
    assert.equal(localFolderPath('\\\\nas\\media\\Shows', 'win32'), '\\\\nas\\media\\Shows')
    for (const unsafe of ['Media', 'C:Media', '\\Media', '\\\\?\\C:\\Media', '\\\\.\\PhysicalDrive0', '\\??\\C:\\x', 'C:\\Media\\..\\Windows',
        'C:\\Media\\.\\x', 'C:\\Media\\Shows.', 'C:\\Media\\Shows ', 'C:\\Media:stream', 'C:\\Me\u0000dia', '', 42, null, '\\\\nas']) {
        assert.throws(() => localFolderPath(unsafe, 'win32'), /UNSAFE_PATH/u, String(unsafe))
    }
    assert.equal(localFolderPath('/srv/media/', 'linux'), '/srv/media')
    assert.equal(localFolderPath('/', 'linux'), '/')
    for (const unsafe of ['srv', '/srv/../etc', '/srv/./x', '/srv\u0001']) assert.throws(() => localFolderPath(unsafe, 'linux'), /UNSAFE_PATH/u)
    assert.equal(remoteFolderPath('/'), '/')
    assert.equal(remoteFolderPath('/srv//media/'), '/srv/media')
    for (const unsafe of ['srv', '/srv/../etc', '/srv/.', 'C:\\x', '/a\\b', 7]) assert.throws(() => remoteFolderPath(unsafe), /UNSAFE_PATH/u)
    assert.equal(remoteParent('/'), null)
    assert.equal(remoteParent('/srv/media'), '/srv')
    assert.equal(remoteParent('/srv'), '/')
    assert.equal(insideFolder('/srv', '/srv/media', true), true)
    assert.equal(insideFolder('/srv', '/srv', true), true)
    assert.equal(insideFolder('/srv', '/srvx', true), false)
    assert.equal(insideFolder('/srv', '/srv/..x', true), true)
})

test('runs read their folder and server from their recorded identity, older entries included', () => {
    assert.deepEqual(locationOf(JSON.stringify(['local', 'C:\\Media'])), { kind: 'local', folder: 'C:\\Media' })
    assert.deepEqual(locationOf(JSON.stringify([JSON.stringify(['sftp', 'nas.invalid', 2222, 'me']), '/srv/media'])),
        { kind: 'sftp', folder: '/srv/media', connection: { host: 'nas.invalid', port: 2222, username: 'me' } })
    assert.deepEqual(locationOf('C:\\Old\\Folder'), { kind: 'local', folder: 'C:\\Old\\Folder' })
    assert.equal(locationOf('not a folder'), null)
    assert.equal(locationOf(JSON.stringify(['weird', '/x'])), null)
    assert.deepEqual(locationOf(legacyScope('sftp://me@nas.invalid:2222/srv/my%20media')),
        { kind: 'sftp', folder: '/srv/my media', connection: { host: 'nas.invalid', port: 2222, username: 'me' } })
    assert.deepEqual(locationOf(legacyScope(path.resolve('/old/folder'))), { kind: 'local', folder: path.resolve('/old/folder') })
})

test('old settings keep their folder as the last local folder and their server root as its starting folder', () => {
    const imported = normalizeSettings(importSettings([
        'workspace.kind=local', 'workspaceDirectory=C\\:\\\\Media', 'workspace.sftp.host=nas.invalid', 'workspace.sftp.port=2222',
        'workspace.sftp.username=me', 'workspace.sftp.root=/srv/media',
    ].join('\n')))
    assert.equal(imported.lastLocalFolder, 'C:\\Media')
    assert.equal(imported.workspace, 'local')
    assert.deepEqual(imported.remote, { host: 'nas.invalid', port: 2222, username: 'me', root: '/srv/media', auth: 'password', keyFile: '' })
    const stored = normalizeSettings({ workspace: 'sftp', lastLocalFolder: 'D:\\Downloads', remote: { host: 'nas.invalid', port: 22, username: 'me', root: '/srv', auth: 'password', keyFile: '' } })
    assert.equal(stored.lastLocalFolder, 'D:\\Downloads')
    assert.equal(stored.remote?.root, '/srv')
    assert.equal(stored.workspace, 'sftp')
    // desktop-settings.json written while the folder was a workspace root.
    assert.equal(normalizeSettings({ localRoot: 'E:\\Series' }).lastLocalFolder, 'E:\\Series')
    assert.equal(normalizeSettings({ localRoot: 'E:\\Old', lastLocalFolder: 'E:\\New' }).lastLocalFolder, 'E:\\New')
    assert.equal('localRoot' in normalizeSettings({ localRoot: 'E:\\Series' }), false)
})

test('any local folder can be analysed and sorted in place; History restores a run in its own folder later', async () => sandbox(async base => {
    const first = join(base, 'Downloads')
    const second = join(base, 'Elsewhere', 'Videos')
    await mkdir(first, { recursive: true })
    await mkdir(second, { recursive: true })
    await writeFile(join(first, 'Example.Show.S01E02.mkv'), 'first copy')
    await writeFile(join(second, 'Example.Show.S01E02.mkv'), 'second copy')
    const setup = harness(join(base, 'config'), local())
    const { service } = setup
    await service.start()
    assert.equal((await service.workspace()).folder, null)
    await assert.rejects(service.analyseFolder('Downloads', 'local'), /UNSAFE_PATH/u)
    await assert.rejects(service.analyseFolder(first + path.sep + '..' + path.sep + 'Elsewhere', 'local'), /UNSAFE_PATH/u)
    await assert.rejects(service.analyseFolder(join(base, 'missing'), 'local'), /FOLDER_UNAVAILABLE/u)
    await assert.rejects(service.analyseFolder(first, 'ftp'), /IPC_FORBIDDEN/u)

    const state = await service.analyseFolder(first, 'local')
    assert.equal(state.folder, first)
    assert.equal(state.inputSelected, true)
    assert.equal(state.kind, 'local')
    assert.equal(state.connection, null)
    assert.equal(setup.preferences.lastLocalFolder, first, 'the analysed folder is remembered as the last local folder')
    const { run } = await sortWhole(service)
    assert.equal(run.status, 'finished', run.error ?? '')
    assert.deepEqual(await readdir(join(first, 'Example Show (2020)', 'Season 01')), ['Example Show (2020) - S01E02 - Pilot.mkv'])

    // Another folder, unrelated to the first: its run stays inside it.
    await service.analyseFolder(second, 'local')
    const other = (await sortWhole(service)).run
    assert.equal(other.status, 'finished', other.error ?? '')
    assert.deepEqual(await readdir(second), ['Example Show (2020)'])

    const history = await service.history()
    assert.deepEqual(history.find(item => item.id === run.id)?.location,
        { kind: 'local', folder: first, destination: first, sources: [{ path: first, kind: 'folder' }] })
    assert.deepEqual(history.find(item => item.id === other.id)?.location,
        { kind: 'local', folder: second, destination: second, sources: [{ path: second, kind: 'folder' }] })
    // The first run is restored in the first folder while the second one is analysed.
    const undo = await service.rollbackPlan(run.id)
    assert.deepEqual(undo.excluded, [])
    const restored = await service.rollback(undo.id)
    assert.equal(restored.status, 'finished', restored.error ?? '')
    assert.deepEqual((await readdir(first)).sort(), ['Example.Show.S01E02.mkv'])
    assert.deepEqual(await readdir(second), ['Example Show (2020)'])
    assert.equal((await service.workspace()).folder, second, 'the analysed folder does not change')

    // A run whose folder is gone says so and leaves the analysed folder alone.
    await rename(second, second + '-moved')
    await service.analyseFolder(first, 'local')
    await assert.rejects(service.rollbackPlan(other.id), /RUN_FOLDER_UNAVAILABLE/u)
    assert.equal((await service.workspace()).folder, first)
}))

test('a local choice outside the analysed folder moves the analysis to the folder holding it', async () => sandbox(async base => {
    const first = join(base, 'Downloads')
    const second = join(base, 'Other')
    await mkdir(first)
    await mkdir(second)
    await writeFile(join(second, 'Example.Show.S01E02.mkv'), 'bytes')
    const { service, dialogs } = harness(join(base, 'config'), local({ lastLocalFolder: first }), {}, [join(second, 'Example.Show.S01E02.mkv')])
    await service.start()
    assert.equal((await service.workspace()).folder, null, 'the last local folder is not opened at launch')
    await service.analyseFolder(first, 'local')
    assert.deepEqual(await service.chooseLocalInputs(true), ['Example.Show.S01E02.mkv'])
    assert.equal(dialogs[0]?.defaultPath, first)
    assert.equal((await service.workspace()).folder, second)
    const state = await service.selectInputs(['Example.Show.S01E02.mkv'], false)
    assert.equal(state.inputs, 1)
}))

test('links resolve under the last local folder, sort there, and add to a selection already made', async () => sandbox(async base => {
    const start = join(base, 'Media')
    await mkdir(join(start, 'Incoming'), { recursive: true })
    await writeFile(join(start, 'Incoming', 'Example.Show.S01E02.mkv'), 'bytes')
    const setup = harness(join(base, 'config'), local({ lastLocalFolder: start }))
    const { service, events } = setup
    await service.start()
    await service.link('episort://open?volume=x&path=Incoming&file=Example.Show.S01E02.mkv')
    assert.equal(events.at(-1)?.value, null)
    const linked = await service.workspace()
    // A link into an empty selection sorts into the folder it resolved under.
    assert.equal(linked.folder, start)
    assert.equal(linked.selected, 'Incoming')
    assert.deepEqual(linked.items?.map(item => [item.path, item.kind, item.name, item.relative]),
        [[join(start, 'Incoming', 'Example.Show.S01E02.mkv'), 'file', 'Example.Show.S01E02.mkv', 'Incoming/Example.Show.S01E02.mkv']])
    assert.deepEqual(linked.destination, { path: start, isDefault: false, error: null })
    assert.equal(linked.inputs, 1)
    await service.analyseFolder(join(start, 'Incoming'), 'local')
    const { preferences } = setup
    assert.equal(preferences.lastLocalFolder, join(start, 'Incoming'))
    await service.link('episort://open?path=.&file=Example.Show.S01E02.mkv')
    assert.equal(events.at(-1)?.value, 'LINK_INVALID')
    await service.link('episort://open?file=Example.Show.S01E02.mkv')
    const state = await service.workspace()
    assert.equal(events.at(-1)?.value, null)
    assert.equal(state.folder, join(start, 'Incoming'), 'the last local folder is now Incoming')
    assert.equal(state.selected, '')
    assert.equal(state.inputs, 1)
    await service.link('episort://open?path=..%2Foutside')
    assert.equal(events.at(-1)?.value, 'LINK_INVALID')
    await service.link('episort://open?path=Missing')
    assert.equal(events.at(-1)?.value, 'FOLDER_UNAVAILABLE')
    assert.equal((await service.workspace()).folder, join(start, 'Incoming'), 'a refused link changes nothing')
}))

test('SFTP browsing goes above the starting folder, and a server run needs that server to be restored', async () => sandbox(async base => {
    const server = join(base, 'server')
    await mkdir(join(server, 'srv', 'media', 'Shows'), { recursive: true })
    await mkdir(join(server, 'srv', 'other'), { recursive: true })
    await writeFile(join(server, 'srv', 'other', 'Example.Show.S01E02.mkv'), 'bytes')
    const profile = { host: 'nas.invalid', port: 22, username: 'me', root: '/srv/media', auth: 'password' as const, keyFile: '' }
    const setup = harness(join(base, 'config'), local(), { connect: async () => fakeServer(server) })
    const { service } = setup
    await service.start()
    await service.connectRemote(profile, 'pw')
    let state = await service.workspace()
    assert.equal(state.folder, '/srv/media')
    assert.equal(state.startingFolder, '/srv/media')
    assert.deepEqual(state.connection, { host: 'nas.invalid', port: 22, username: 'me' })
    const top = await service.browseRemote('/')
    assert.deepEqual(top, { folder: '/', parent: null, entries: [{ name: 'srv', path: '/srv' }], files: [] })
    assert.deepEqual((await service.browseRemote('/srv/other')).files, [{ name: 'Example.Show.S01E02.mkv', path: '/srv/other/Example.Show.S01E02.mkv' }])
    assert.deepEqual((await service.browseRemote('/srv')).entries.map(entry => entry.path), ['/srv/media', '/srv/other'])
    await assert.rejects(service.browseRemote('/srv/../etc'), /UNSAFE_PATH/u)
    await assert.rejects(service.browseRemote('/nowhere'), /FOLDER_UNAVAILABLE/u)
    assert.equal((await service.workspace()).folder, '/srv/media', 'a failed browse never drops the analysed folder')

    await service.setStartingFolder('/srv')
    assert.equal(setup.preferences.remote?.root, '/srv')
    assert.equal((await service.workspace()).folder, '/srv/media', 'the starting folder is not the analysed folder')
    state = await service.analyseFolder('/srv/other', 'sftp')
    assert.equal(state.folder, '/srv/other')
    assert.equal(state.startingFolder, '/srv')
    const { run } = await sortWhole(service)
    assert.equal(run.status, 'finished', run.error ?? '')
    assert.deepEqual((await service.history()).find(item => item.id === run.id)?.location, {
        kind: 'sftp', folder: '/srv/other', connection: { host: 'nas.invalid', port: 22, username: 'me' },
        destination: '/srv/other', sources: [{ path: '/srv/other', kind: 'folder' }],
    })

    // A local analysis keeps the session, so the server run can still be restored; disconnected, it waits for its server.
    await mkdir(join(base, 'Local'))
    await service.analyseFolder(join(base, 'Local'), 'local')
    state = await service.workspace()
    assert.deepEqual([state.kind, state.connection?.host], ['local', 'nas.invalid'])
    assert.ok((await service.rollbackPlan(run.id)).operations.length)
    await service.disconnectRemote()
    state = await service.workspace()
    assert.deepEqual([state.connection, state.folder], [null, join(base, 'Local')], 'disconnecting leaves the local analysis')
    await assert.rejects(service.rollbackPlan(run.id), /RUN_SERVER_REQUIRED/u)
    await assert.rejects(service.analyseFolder('/srv', 'sftp'), /SFTP_DISCONNECTED/u)
}))

test('a run recorded for another server is not restored through the connected one', async () => sandbox(async base => {
    const folder = join(base, 'Media')
    await mkdir(folder)
    await writeFile(join(folder, 'Example.Show.S01E02.mkv'), 'bytes')
    const journalFile = join(base, 'config', 'desktop-run-history.jsonl')
    const elsewhere = await Workspace.open(folder, localFileSystem, JSON.stringify(['sftp', 'other.invalid', 22, 'me']))
    const info = (await elsewhere.inspect('Example.Show.S01E02.mkv'))!
    const run = await new Journal(journalFile).execute(elsewhere, { id: 'p', excluded: [], operations: [{
        source: 'Example.Show.S01E02.mkv', destination: 'Sorted.mkv', size: info.size, modified: info.modified, fileId: info.id, issue: null,
    }] }, () => {})
    assert.equal(run.status, 'finished')
    const { service } = harness(join(base, 'config'), local({ lastLocalFolder: folder }))
    await service.start()
    await assert.rejects(service.rollbackPlan(run.id), /RUN_SERVER_REQUIRED/u)
    await assert.rejects(service.resumePlan(run.id), /RESUME_UNAVAILABLE|RUN_SERVER_REQUIRED/u)
}))
