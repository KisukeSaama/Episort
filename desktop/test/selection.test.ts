import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path, { join } from 'node:path'
import { test } from 'node:test'
import { WorkspaceService } from '../main/service.ts'
import type { MainServices, ServiceOptions } from '../main/service.ts'
import { commonHolder, mergeItems } from '../main/selection.ts'
import { localFileSystem, Workspace } from '../filesystem/workspace.ts'
import type { FileInfo, FileSystem } from '../filesystem/workspace.ts'
import { commonFolder, pathFits, relativeInside } from '../filesystem/folder-path.ts'
import { Journal } from '../persistence/journal.ts'
import { makePlan } from '../domain/plan.ts'
import { holdsTitles, keyFor } from '../domain/filename.ts'
import type { Candidate, GroupChoice, Plan, Preferences, ScanResult } from '../shared/model.ts'
import type { TmdbClient } from '../tmdb/client.ts'

const identity: Candidate = { id: 21, kind: 'series', title: 'Example Show', original: '', overview: '', year: 2020, poster: null }
const episodes = [1, 2, 3, 4].map(number => ({ id: number, season: 1, number, title: 'Episode ' + number, date: null }))

const client = {
    quotaRetryAt: 0, onQuotaPause: () => () => {}, status: async () => 'READY', search: async () => [identity],
    details: async () => ({ identity, groups: [], episodes }),
} as unknown as TmdbClient

const local = (preferences: Partial<Preferences> = {}): Preferences => ({ language: 'en', lastLocalFolder: null, remote: null, workspace: 'local', ...preferences })

function harness(config: string, options: Partial<ServiceOptions> = {}, dialog: string[] = []) {
    const dialogs: { kind: string; defaultPath: string | undefined }[] = []
    let saved = local()
    const main: MainServices = {
        updateSettings: async change => (saved = { ...saved, ...change }),
        secret: async () => 'saved-secret',
        openDialog: async (kind, defaultPath) => { dialogs.push({ kind, defaultPath }); return dialog },
        trash: async file => { await rm(file) },
        reveal: async () => {}, openPath: async () => {}, copyText: async () => {},
    }
    const service = new WorkspaceService(main, { emit: () => {}, busy: () => {}, progress: () => {}, log: () => {} },
        { config, preferences: local(), client, ...options })
    return { service, dialogs, get preferences() { return saved } }
}

async function sandbox<T>(action: (base: string) => Promise<T>): Promise<T> {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'episort-selection-')))
    try {
        await mkdir(join(base, 'config'))
        return await action(base)
    } finally { await rm(base, { recursive: true, force: true }) }
}

async function planAll(service: WorkspaceService): Promise<Plan> {
    const scan = JSON.parse(await service.scan()) as ScanResult
    const review = JSON.parse(await service.validatePattern(scan.id, '[]')) as { id: string }
    const groups = [...new Set(scan.rows.map(row => row.group))]
    return service.plan(review.id, groups.map(group => ({ group, identity, order: 'aired', episodeGroup: '' })), [])
}

async function tree(folder: string): Promise<string[]> {
    const found: string[] = []
    const walk = async (relative: string) => {
        for (const entry of await readdir(join(folder, relative), { withFileTypes: true })) {
            const child = relative ? relative + '/' + entry.name : entry.name
            found.push(child + (entry.isDirectory() ? '/' : ''))
            if (entry.isDirectory()) await walk(child)
        }
    }
    await walk('')
    return found.sort()
}

test('selected items merge without overlap and the default destination holds them all', () => {
    const remote = true
    let { items, absorbed } = mergeItems([], [{ path: '/srv/a', kind: 'folder' }, { path: '/srv/a/x.mkv', kind: 'file' }], remote)
    assert.deepEqual(items, [{ path: '/srv/a', kind: 'folder' }])
    assert.deepEqual(absorbed, ['/srv/a/x.mkv'])
    ;({ items } = mergeItems(items, [{ path: '/srv/b/y.mkv', kind: 'file' }, { path: '/srv/b/y.mkv', kind: 'file' }], remote))
    assert.deepEqual(items.map(item => item.path), ['/srv/a', '/srv/b/y.mkv'])
    ;({ items } = mergeItems(items, [{ path: '/srv', kind: 'folder' }], remote))
    assert.deepEqual(items, [{ path: '/srv', kind: 'folder' }], 'a parent absorbs what it holds')
    assert.equal(commonHolder([{ path: '/srv/a', kind: 'folder' }], remote), '/srv/a')
    assert.equal(commonHolder([{ path: '/srv/a/x.mkv', kind: 'file' }], remote), '/srv/a')
    assert.equal(commonHolder([{ path: '/srv/a/b', kind: 'folder' }, { path: '/srv/a/c/x.mkv', kind: 'file' }], remote), '/srv/a')
    assert.equal(commonFolder(['C:\\Media\\A', 'c:\\media\\B'], false, 'win32'), 'C:\\Media')
    assert.equal(commonFolder(['C:\\Media', 'D:\\Media'], false, 'win32'), null)
    assert.equal(commonFolder(['\\\\nas\\media\\A', '\\\\nas\\media\\B'], false, 'win32'), '\\\\nas\\media\\')
    assert.equal(commonFolder(['\\\\nas\\media\\A', '\\\\nas\\other\\A'], false, 'win32'), null)
    assert.equal(commonFolder(['C:\\', 'C:\\Media'], false, 'win32'), 'C:\\')
    assert.equal(commonFolder(['/srv/ab', '/srv/a'], true), '/srv')
    assert.equal(relativeInside('/srv', '/srv/a/b', true), 'a/b')
    assert.equal(relativeInside('/srv/a', '/srv', true), null)
})

test('a bounded workspace refuses every step outside its destination and items', async () => sandbox(async base => {
    const workspace = (await Workspace.open(base, localFileSystem)).withBounds({ library: 'Library', items: [{ path: 'In', folder: true }, { path: 'Other/x.mkv', folder: false }] })
    const step = (source: string, destination: string, action?: 'rename-folder' | 'remove-folder' | 'trash') => ({
        source, destination, size: 1, modified: 1, fileId: null, issue: null, ...(action ? { action } : {}),
    })
    assert.doesNotThrow(() => workspace.checkBounds(step('In/a.mkv', 'Library/Show/a.mkv')))
    assert.doesNotThrow(() => workspace.checkBounds(step('Other/x.mkv', 'Library/Show/x.mkv')))
    assert.doesNotThrow(() => workspace.checkBounds(step('Library/Show/a.mkv', 'In/a.mkv')), 'an undo goes back')
    assert.throws(() => workspace.checkBounds(step('Other/y.mkv', 'Library/y.mkv')), /OUTSIDE_SELECTION/u)
    assert.throws(() => workspace.checkBounds(step('In/a.mkv', 'Elsewhere/a.mkv')), /OUTSIDE_SELECTION/u)
    assert.throws(() => workspace.checkBounds(step('Other', '', 'remove-folder')), /OUTSIDE_SELECTION/u, 'the folder of a selected file is not selected')
    assert.doesNotThrow(() => workspace.checkBounds(step('In', '', 'remove-folder')))
    assert.doesNotThrow(() => workspace.checkBounds(step('In', '[TRI]In', 'rename-folder')))
    assert.doesNotThrow(() => workspace.checkBounds(step('[TRI]In', 'In', 'rename-folder')))
    assert.throws(() => workspace.checkBounds(step('In', 'Renamed', 'rename-folder')), /OUTSIDE_SELECTION/u)
    assert.throws(() => workspace.checkBounds(step('Library', '', 'remove-folder')), /OUTSIDE_SELECTION/u)
    assert.throws(() => workspace.checkBounds(step('', '', 'remove-folder')), /OUTSIDE_SELECTION/u)
    // The destination inside a selected folder: neither it nor that folder is ever removed or renamed.
    const nested = workspace.withBounds({ library: 'In/Library', items: [{ path: 'In', folder: true }] })
    assert.throws(() => nested.checkBounds(step('In', '[TRI]In', 'rename-folder')), /OUTSIDE_SELECTION/u)
    assert.throws(() => nested.checkBounds(step('In/Library', '', 'remove-folder')), /OUTSIDE_SELECTION/u)
    assert.doesNotThrow(() => nested.checkBounds(step('In/Library/Empty', '', 'remove-folder')))
    // A missing destination is never created again, nor a folder above the items.
    await mkdir(join(base, 'In'))
    await writeFile(join(base, 'In', 'a.mkv'), 'x')
    const info = (await workspace.inspect('In/a.mkv'))!
    const move = { ...step('In/a.mkv', 'Library/Show/a.mkv'), size: info.size, modified: info.modified, fileId: info.id }
    await assert.rejects(workspace.apply(move), /DESTINATION_UNAVAILABLE/u)
    assert.deepEqual((await readdir(base)).sort(), ['In', 'config'].sort())
}))

test('folders and files from different places sort into one destination, and only they are touched', async () => sandbox(async base => {
    const release = join(base, 'Downloads', 'Example.Show.S01')
    await mkdir(join(release, 'Season 1'), { recursive: true })
    await writeFile(join(release, 'Season 1', 'Example.Show.S01E01.mkv'), 'one')
    await writeFile(join(release, 'Season 1', 'Example.Show.S01E01.srt'), 'subtitles')
    await writeFile(join(release, 'Example.Show.S01E02.mkv'), 'two')
    await mkdir(join(base, 'Other', 'Loose'), { recursive: true })
    await writeFile(join(base, 'Other', 'Loose', 'Example.Show.S01E03.mkv'), 'three')
    await writeFile(join(base, 'Other', 'Loose', 'Example.Show.S01E04.mkv'), 'not selected')
    await mkdir(join(base, 'Library'))
    const setup = harness(join(base, 'config'))
    const { service } = setup
    await service.start()

    const added = await service.addItems([release, join(base, 'Other', 'Loose', 'Example.Show.S01E03.mkv'), join(release, 'Season 1'),
        'relative/path', join(base, 'Other', 'notes.txt'), join(base, 'missing.mkv')], 'local')
    assert.deepEqual(added.refused.map(item => item.error), ['UNSAFE_PATH', 'ITEM_UNAVAILABLE', 'ITEM_UNAVAILABLE'])
    await writeFile(join(base, 'Other', 'notes.txt'), 'text')
    assert.deepEqual((await service.addItems([join(base, 'Other', 'notes.txt')], 'local')).refused, [{ path: join(base, 'Other', 'notes.txt'), error: 'FILE_UNSUPPORTED' }])
    let state = added.state
    assert.deepEqual(state.items?.map(item => [item.name, item.kind, item.relative, item.files, item.error]), [
        ['Example.Show.S01', 'folder', 'Downloads/Example.Show.S01', null, null],
        ['Example.Show.S01E03.mkv', 'file', 'Other/Loose/Example.Show.S01E03.mkv', null, null],
    ], 'the season folder is absorbed by the release folder')
    assert.deepEqual(state.destination, { path: base, isDefault: true, error: null })
    assert.equal(setup.preferences.lastLocalFolder, base)
    await assert.rejects(service.setDestination(join(base, 'Nowhere')), /DESTINATION_UNAVAILABLE/u)
    await assert.rejects(service.setDestination('Library'), /UNSAFE_PATH/u)
    state = await service.setDestination(join(base, 'Library'))
    assert.deepEqual(state.destination, { path: join(base, 'Library'), isDefault: false, error: null })
    assert.equal(state.folder, base)

    const plan = await planAll(service)
    assert.deepEqual((await service.workspace()).items?.map(item => item.files), [2, 1])
    assert.deepEqual(plan.operations.filter(item => !item.action).map(item => [item.source, item.destination]).sort(), [
        ['Downloads/Example.Show.S01/Example.Show.S01E02.mkv', 'Library/Example Show (2020)/Season 01/Example Show (2020) - S01E02 - Episode 2.mkv'],
        ['Downloads/Example.Show.S01/Season 1/Example.Show.S01E01.mkv', 'Library/Example Show (2020)/Season 01/Example Show (2020) - S01E01 - Episode 1.mkv'],
        ['Other/Loose/Example.Show.S01E03.mkv', 'Library/Example Show (2020)/Season 01/Example Show (2020) - S01E03 - Episode 3.mkv'],
    ])
    // The selected folder keeps its subtitles under its sorted name; the folder of the selected file is left alone.
    assert.deepEqual(plan.operations.filter(item => item.action).map(item => [item.action, item.source, item.destination]),
        [['rename-folder', 'Downloads/Example.Show.S01', 'Downloads/[TRI]Example.Show.S01']])
    const run = await service.execute(plan.id)
    assert.equal(run.status, 'finished', run.error ?? '')
    assert.deepEqual(await tree(base), [
        'Downloads/', 'Downloads/[TRI]Example.Show.S01/', 'Downloads/[TRI]Example.Show.S01/Season 1/', 'Downloads/[TRI]Example.Show.S01/Season 1/Example.Show.S01E01.srt',
        'Library/', 'Library/Example Show (2020)/', 'Library/Example Show (2020)/Season 01/',
        'Library/Example Show (2020)/Season 01/Example Show (2020) - S01E01 - Episode 1.mkv', 'Library/Example Show (2020)/Season 01/Example Show (2020) - S01E02 - Episode 2.mkv',
        'Library/Example Show (2020)/Season 01/Example Show (2020) - S01E03 - Episode 3.mkv',
        'Other/', 'Other/Loose/', 'Other/Loose/Example.Show.S01E04.mkv', 'Other/notes.txt',
        'config/', 'config/desktop-run-history.jsonl',
    ])
    assert.deepEqual((await service.workspace()).items, [], 'processed items leave the selection')
    const location = (await service.history()).find(item => item.id === run.id)?.location
    assert.deepEqual(location, {
        kind: 'local', folder: base, destination: join(base, 'Library'),
        sources: [{ path: release, kind: 'folder' }, { path: join(base, 'Other', 'Loose', 'Example.Show.S01E03.mkv'), kind: 'file' }],
    })

    // History restores exactly those locations while another folder is analysed.
    await mkdir(join(base, 'Elsewhere'))
    await service.analyseFolder(join(base, 'Elsewhere'), 'local')
    const undo = await service.rollbackPlan(run.id)
    assert.deepEqual(undo.excluded, [])
    const restored = await service.rollback(undo.id)
    assert.equal(restored.status, 'finished', restored.error ?? '')
    assert.deepEqual((await tree(join(base, 'Downloads'))), [
        'Example.Show.S01/', 'Example.Show.S01/Example.Show.S01E02.mkv', 'Example.Show.S01/Season 1/',
        'Example.Show.S01/Season 1/Example.Show.S01E01.mkv', 'Example.Show.S01/Season 1/Example.Show.S01E01.srt',
    ])
    assert.deepEqual(await readdir(join(base, 'Library')), [], 'folders the run created go with the undo, the destination stays')

    // A recorded location that moved away is refused.
    const again = await (async () => {
        await service.clearItems()
        await service.addItems([join(base, 'Other', 'Loose', 'Example.Show.S01E03.mkv')], 'local')
        await service.setDestination(join(base, 'Library'))
        return service.execute((await planAll(service)).id)
    })()
    assert.equal(again.status, 'finished', again.error ?? '')
    await rename(join(base, 'Library'), join(base, 'Library-moved'))
    await assert.rejects(service.rollbackPlan(again.id), /RUN_FOLDER_UNAVAILABLE/u)
}))

test('a single folder is sorted in place and keeps working through analyseFolder; links add to the selection', async () => sandbox(async base => {
    const folder = join(base, 'Media')
    await mkdir(join(folder, 'Incoming'), { recursive: true })
    await writeFile(join(folder, 'Incoming', 'Example.Show.S01E02.mkv'), 'bytes')
    await writeFile(join(base, 'Example.Show.S01E03.mkv'), 'outside')
    const { service } = harness(join(base, 'config'))
    await service.start()
    let state = await service.analyseFolder(folder, 'local')
    assert.deepEqual(state.items?.map(item => [item.path, item.kind]), [[folder, 'folder']])
    assert.deepEqual(state.destination, { path: folder, isDefault: true, error: null })
    state = (await service.addItems([join(folder, 'Incoming', 'Example.Show.S01E02.mkv')], 'local')).state
    assert.equal(state.items?.length, 1, 'a file inside the selected folder is absorbed')
    state = (await service.addItems([join(base, 'Example.Show.S01E03.mkv')], 'local')).state
    assert.deepEqual(state.destination, { path: base, isDefault: true, error: null }, 'the default destination widens to hold every item')
    state = await service.removeItem(join(base, 'Example.Show.S01E03.mkv'))
    assert.deepEqual(state.destination, { path: folder, isDefault: true, error: null })
    await assert.rejects(service.removeItem(join(base, 'Example.Show.S01E03.mkv')), /ITEM_UNAVAILABLE/u)
    const plan = await planAll(service)
    assert.deepEqual(plan.operations.filter(item => !item.action).map(item => item.destination),
        ['Example Show (2020)/Season 01/Example Show (2020) - S01E02 - Episode 2.mkv'])
    state = await service.clearItems()
    assert.deepEqual([state.items, state.destination, state.inputSelected], [[], null, false])
    await assert.rejects(service.scan(), /INPUT_FOLDER_REQUIRED/u)
}))

test('the folder of one series is sorted beside itself and removed once empty', async () => {
    const release = '[Group] Example Show (Season 1) [1080p][HEVC 10bit x265][AAC][Multi Sub]'
    const names = [1, 2].map(number => `[Group] Example Show - 0${number} [1080p][HEVC 10bit x265].mkv`)
    for (const pick of ['folder', 'files']) await sandbox(async base => {
        const disk = join(base, 'disk')
        await mkdir(join(disk, release), { recursive: true })
        for (const name of names) await writeFile(join(disk, release, name), name)
        const setup = harness(join(base, 'config'))
        const { service } = setup
        await service.start()
        const { state } = await service.addItems(pick === 'folder' ? [join(disk, release)] : names.map(name => join(disk, release, name)), 'local')
        assert.deepEqual(state.destination, { path: disk, isDefault: true, error: null }, pick)
        assert.equal(setup.preferences.lastLocalFolder, join(disk, release), 'the folder above is not offered as the last analysed one')
        const run = await service.execute((await planAll(service)).id)
        assert.equal(run.status, 'finished', run.error ?? '')
        const sorted = ['Example Show (2020)/', 'Example Show (2020)/Season 01/',
            ...[1, 2].map(number => `Example Show (2020)/Season 01/Example Show (2020) - S01E0${number} - Episode ${number}.mkv`)]
        assert.deepEqual(await tree(disk), sorted, pick)
        // Sorting the sorted folder again changes nothing.
        await service.clearItems()
        assert.deepEqual((await service.addItems([join(disk, 'Example Show (2020)', 'Season 01')], 'local')).state.destination?.path, disk)
        assert.deepEqual((await planAll(service)).operations, [])
        const undo = await service.rollback((await service.rollbackPlan(run.id)).id)
        assert.equal(undo.status, 'finished', undo.error ?? '')
        assert.deepEqual(await tree(disk), [release + '/', ...names.map(name => release + '/' + name)].sort(), 'History brings the folder back')
    })
})

test('only a folder that belongs to the selected titles is left for the one above', () => {
    const holds = (folder: string, ...titles: string[]) => holdsTitles(folder, new Set(titles.map(keyFor)))
    assert.ok(holds('Season 01', 'Example Show'))
    assert.ok(holds('Example.Show.S01.1080p.BluRay.x264-GRP', 'Example Show'))
    assert.ok(holds('Example Show (2020)', 'Example Show'))
    assert.ok(holds('Example Show Complete', 'Example Show'))
    assert.ok(holds('[Group] English Name (Season 1) [1080p]', 'Original Name'), 'a release may carry another title')
    for (const folder of ['Downloads', 'Anime', 'Films', 'To sort', 'Media']) assert.equal(holds(folder, 'Example Show'), false, folder)
    assert.equal(holds('Collection 1080p', 'Example Show', 'Other Show'), false)
    assert.equal(holds('Example Show', 'Example Show', 'Other Show'), false)
    assert.equal(holds('Season 01'), false, 'nothing recognised: nothing assumed')
})

test('native dialogs add several folders or files at once and pick the destination', async () => sandbox(async base => {
    await mkdir(join(base, 'A'))
    await mkdir(join(base, 'B'))
    const { service, dialogs } = harness(join(base, 'config'), {}, [join(base, 'A'), join(base, 'B')])
    await service.start()
    const change = await service.chooseItems('folders')
    assert.deepEqual(dialogs[0]?.kind, 'folders')
    assert.deepEqual(change.state.items?.map(item => item.name), ['A', 'B'])
    assert.deepEqual(change.state.destination, { path: base, isDefault: true, error: null })
    await assert.rejects(service.chooseItems('both'), /IPC_FORBIDDEN/u)
    const state = await service.chooseDestination()
    assert.equal(dialogs[1]?.kind, 'workspace')
    assert.deepEqual(state.destination, { path: join(base, 'A'), isDefault: false, error: null }, 'the dialog answered A first')
    assert.deepEqual((await service.setDestination(null)).destination, { path: base, isDefault: true, error: null })
}))

test('one connection per analysis: server items need the session, and local items replace them without closing it', async () => sandbox(async base => {
    const server = join(base, 'server')
    await mkdir(join(server, 'srv', 'media'), { recursive: true })
    await writeFile(join(server, 'srv', 'media', 'Example.Show.S01E02.mkv'), 'bytes')
    await mkdir(join(base, 'Local'))
    const toLocal = (remote: string) => join(server, ...remote.split('/').filter(Boolean))
    const fake: FileSystem = {
        real: async remote => '/' + path.relative(server, await realpath(toLocal(remote))).split(path.sep).filter(Boolean).join('/'),
        info: remote => localFileSystem.info(toLocal(remote)),
        entries: remote => localFileSystem.entries(toLocal(remote)),
        mkdir: remote => localFileSystem.mkdir(toLocal(remote)),
        move: (source, destination) => localFileSystem.move(toLocal(source), toLocal(destination)),
        space: async () => null, close() {},
    }
    await writeFile(join(base, 'Local', 'Example.Show.S01E03.mkv'), 'bytes')
    let drop = () => {}
    const setup = harness(join(base, 'config'), { connect: async (_profile, _secret, _hosts, closed) => { drop = closed; return fake } }, [join(base, 'Local')])
    const { service } = setup
    await service.start()
    await assert.rejects(service.addItems(['/srv/media'], 'sftp'), /SFTP_DISCONNECTED/u)
    await service.connectRemote({ host: 'nas.invalid', port: 22, username: 'me', root: '/srv', auth: 'password', keyFile: '' }, 'pw')
    const change = await service.addItems(['/srv/media/Example.Show.S01E02.mkv', 'C:\\x'], 'sftp')
    assert.deepEqual(change.refused.map(item => item.error), ['UNSAFE_PATH'])
    assert.deepEqual(change.state.destination, { path: '/srv/media', isDefault: true, error: null })
    assert.equal(change.state.kind, 'sftp')
    await assert.rejects(service.setDestination('/srv/nowhere'), /DESTINATION_UNAVAILABLE/u)
    const plan = await planAll(service)
    assert.equal(plan.operations[0]?.destination, 'Example Show (2020)/Season 01/Example Show (2020) - S01E02 - Episode 2.mkv')

    // A folder too deep for Windows is an ordinary one on a server.
    const deep = '/srv/' + Array.from({ length: 4 }, () => 'd'.repeat(50)).join('/')
    const seam = harness(join(base, 'config'), { connect: async () => ({ ...fake,
        real: async remote => remote.startsWith(deep) ? remote.replace(/\/$/u, '') : fake.real(remote),
        info: remote => remote.startsWith(deep) ? fake.info('/srv/media' + remote.slice(deep.length)) : deep.startsWith(remote + '/') ? fake.info('/srv') : fake.info(remote),
        entries: remote => remote.startsWith(deep) ? fake.entries('/srv/media' + remote.slice(deep.length)) : fake.entries(remote),
    }) })
    await seam.service.start()
    await seam.service.connectRemote({ host: 'nas.invalid', port: 22, username: 'me', root: '/srv', auth: 'password', keyFile: '' }, 'pw')
    await seam.service.addItems([deep], 'sftp')
    const deepPlan = await planAll(seam.service)
    assert.ok((deep + '/' + deepPlan.operations[0]?.destination).length > 259)
    assert.equal(deepPlan.operations[0]?.issue, null)

    // This computer again, with the session still open: the selection is replaced, never mixed.
    let state = (await service.chooseItems('folders')).state
    assert.deepEqual([state.kind, state.connection?.host], ['local', 'nas.invalid'])
    assert.deepEqual(state.items?.map(item => item.path), [join(base, 'Local')])
    assert.deepEqual(state.destination, { path: join(base, 'Local'), isDefault: true, error: null })
    assert.equal(setup.preferences.workspace, 'local')
    assert.equal((await planAll(service)).operations[0]?.destination, 'Example Show (2020)/Season 01/Example Show (2020) - S01E03 - Episode 3.mkv')
    state = (await service.addItems(['/srv/media'], 'sftp')).state
    assert.deepEqual([state.kind, state.items?.map(item => item.path), setup.preferences.workspace], ['sftp', ['/srv/media'], 'sftp'])
    state = (await service.addItems([join(base, 'Local')], 'local')).state
    drop()
    state = await service.workspace()
    assert.deepEqual([state.connection, state.kind, state.items?.length], [null, 'local', 1], 'a lost session leaves the local analysis')
    await service.scan()
}))

test('the length of a path is limited by the system holding it: a server never gets the Windows limit', () => {
    const long = (root: string, separator: string) => root + Array.from({ length: 5 }, () => 'x'.repeat(60)).join(separator)
    assert.equal(pathFits(long('C:\\', '\\'), false, 'win32'), false)
    assert.equal(pathFits(long('/srv/', '/'), true, 'win32'), true)
    assert.equal(pathFits(long('/home/', '/'), false, 'linux'), true)
    assert.equal(pathFits('/srv/' + 'x'.repeat(256), true, 'win32'), false, 'one name still holds 255 bytes')
    assert.equal(pathFits('/srv/' + 'é'.repeat(128), true, 'win32'), false)
    assert.equal(pathFits('/srv' + ('/' + 'x'.repeat(200)).repeat(21), true, 'win32'), false)
})

test('items on other drives need a destination, and those off its drive are named', { skip: process.platform !== 'win32' }, async () => sandbox(async base => {
    // Two fake drives: Q: and R:, each with one folder.
    const folders = new Set(['Q:\\', 'Q:\\A', 'R:\\', 'R:\\B', 'R:\\Library'])
    const info = async (file: string): Promise<FileInfo | null> => folders.has(file) ? { type: 'folder', size: 0, modified: 1, id: null } : null
    const drives: FileSystem = {
        real: async file => { if (!folders.has(file)) throw Object.assign(new Error('missing'), { code: 'ENOENT' }); return file },
        info,
        entries: async folder => [...folders].filter(item => item !== folder && path.win32.dirname(item) === folder)
            .map(item => ({ name: path.win32.basename(item), type: 'folder' as const })),
        mkdir: async () => {}, move: async () => {}, space: async () => null, close() {},
    }
    const { service } = harness(join(base, 'config'), { local: drives })
    await service.start()
    let state = (await service.addItems(['Q:\\A', 'R:\\B'], 'local')).state
    assert.deepEqual([state.destination, state.destinationRequired], [null, true])
    await assert.rejects(service.scan(), /DESTINATION_REQUIRED/u)
    state = await service.setDestination('R:\\Library')
    assert.equal(state.destinationRequired, false)
    assert.equal(state.folder, 'R:\\')
    assert.deepEqual(state.items?.map(item => [item.path, item.error]), [['Q:\\A', 'ITEM_OTHER_VOLUME'], ['R:\\B', null]])
    await assert.rejects(service.scan(), /ITEM_OTHER_VOLUME/u)
    state = await service.removeItem('Q:\\A')
    assert.deepEqual(state.items?.map(item => item.error), [null])
}))

test('a move to another volume is a plan issue, never a copy', async () => sandbox(async base => {
    await mkdir(join(base, 'Mounted'))
    await mkdir(join(base, 'Library'))
    await writeFile(join(base, 'Mounted', 'Example.Show.S01E02.mkv'), 'bytes')
    // Files under Mounted report another device, as a mounted disk would.
    const mounted: FileSystem = {
        ...localFileSystem,
        info: async file => {
            const found = await localFileSystem.info(file)
            return found && file.startsWith(join(base, 'Mounted') + path.sep) ? { ...found, id: 'other-device:1' } : found
        },
    }
    const workspace = (await Workspace.open(base, mounted)).withBounds({ library: 'Library', items: [{ path: 'Mounted', folder: true }] })
    const info = (await workspace.inspect('Mounted/Example.Show.S01E02.mkv'))!
    const row = {
        title: 'Example Show', kind: 'series' as const, season: 1, episodes: [2], absolute: null, airDate: null, year: null, episodeTitle: '', label: '',
        warnings: [], confidence: 1, path: 'Mounted/Example.Show.S01E02.mkv', size: info.size, modified: info.modified, fileId: info.id,
        extension: '.mkv', group: 'example show', ignored: false,
    }
    const choice: GroupChoice = { group: 'example show', identity, order: 'aired', episodeGroup: '' }
    const plan = await makePlan(workspace, [row], [choice], [], async () => ({ identity, groups: [], episodes }))
    assert.equal(plan.operations[0]?.issue, 'CROSS_VOLUME')
    assert.equal(plan.operations[0]?.destination, 'Library/Example Show (2020)/Season 01/Example Show (2020) - S01E02 - Episode 2.mkv')
}))

test('a long episode title is shortened in the plan instead of blocking the file', async () => sandbox(async base => {
    await writeFile(join(base, 'Example.Show.S01E02.mkv'), 'bytes')
    const workspace = await Workspace.open(base, localFileSystem)
    const info = (await workspace.inspect('Example.Show.S01E02.mkv'))!
    const row = {
        title: 'Example Show', kind: 'series' as const, season: 1, episodes: [2], absolute: null, airDate: null, year: null, episodeTitle: '', label: '',
        warnings: [], confidence: 1, path: 'Example.Show.S01E02.mkv', size: info.size, modified: info.modified, fileId: info.id,
        extension: '.mkv', group: 'example show', ignored: false,
    }
    const choice: GroupChoice = { group: 'example show', identity, order: 'aired', episodeGroup: '' }
    const long = [{ ...episodes[1]!, title: 'Word '.repeat(80).trim() }]
    const [operation] = (await makePlan(workspace, [row], [choice], [], async () => ({ identity, groups: [], episodes: long }))).operations
    assert.equal(operation?.issue, null)
    assert.match(operation!.destination, /^Example Show \(2020\)\/Season 01\/Example Show \(2020\) - S01E02(?: -(?: Word)+)?\.mkv$/u)
    assert.ok(pathFits(join(base, operation!.destination), false))
    // The film or series folder alone is too long: nothing can be shortened, the user decides.
    const title = 'x'.repeat(300)
    const blocked = await makePlan(workspace, [row], [choice], [], async () => ({ identity: { ...identity, title }, groups: [], episodes }))
    assert.equal(blocked.operations[0]?.issue, 'PATH_TOO_LONG')
}))

test('runs recorded before selections keep their folder as destination and source', async () => sandbox(async base => {
    await writeFile(join(base, 'a.mkv'), 'bytes')
    const journal = new Journal(join(base, 'config', 'journal.jsonl'))
    const workspace = await Workspace.open(base, localFileSystem)
    const info = (await workspace.inspect('a.mkv'))!
    const run = await journal.execute(workspace, { id: 'p', excluded: [], operations: [{
        source: 'a.mkv', destination: 'b.mkv', size: info.size, modified: info.modified, fileId: info.id, issue: null,
    }] }, () => {})
    assert.equal(run.destination, undefined)
    const stored = await journal.run(run.id)
    assert.deepEqual(stored?.location, { kind: 'local', folder: base, destination: base, sources: [{ path: base, kind: 'folder' }] })
}))

test('series and films are analysed and sorted together', async () => sandbox(async base => {
    await writeFile(join(base, 'Example.Show.S01E02.mkv'), 'episode')
    await writeFile(join(base, 'Example.Movie.2019.1080p.mkv'), 'film')
    const { service } = harness(join(base, 'config'))
    await service.start()
    await service.analyseFolder(base, 'local')
    const scan = JSON.parse(await service.scan()) as ScanResult
    const film = scan.rows.find(row => row.path === 'Example.Movie.2019.1080p.mkv')!
    const episode = scan.rows.find(row => row.path === 'Example.Show.S01E02.mkv')!
    assert.deepEqual([film.kind, film.ignored, episode.kind, episode.ignored], ['movie', false, 'series', false])
    const review = JSON.parse(await service.validatePattern(scan.id, '[]')) as { id: string }
    const movie: Candidate = { id: 7, kind: 'movie', title: 'Example Movie', original: '', overview: '', year: 2019, poster: null }
    const plan = await service.plan(review.id, [
        { group: episode.group, identity, order: 'aired', episodeGroup: '' }, { group: film.group, identity: movie, order: 'aired', episodeGroup: '' },
    ], [])
    assert.deepEqual(plan.excluded, [])
    const targets = plan.operations.filter(operation => operation.source.endsWith('.mkv')).map(operation => operation.destination)
    assert.ok(targets.includes('Example Movie (2019)/Example Movie (2019).mkv'), targets.join())
    assert.equal(targets.length, 2)
    const run = await service.execute(plan.id)
    assert.equal(run.status, 'finished', run.error ?? '')
}))

test('a default destination that refuses files is named before scanning', async () => sandbox(async base => {
    await writeFile(join(base, 'Example.Show.S01E02.mkv'), 'episode')
    const { service } = harness(join(base, 'config'), { local: { ...localFileSystem, writable: async () => false } })
    await service.start()
    const state = await service.analyseFolder(base, 'local')
    assert.deepEqual(state.destination, { path: base, isDefault: true, error: 'DESTINATION_READ_ONLY' })
    await assert.rejects(service.scan(), /DESTINATION_READ_ONLY/u)
}))
