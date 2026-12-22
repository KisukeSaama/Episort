import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path, { join } from 'node:path'
import { test } from 'node:test'
import { makePlan, removalOf, resolveConflict } from '../domain/plan.ts'
import { scanWorkspace } from '../domain/scan.ts'
import { networkPath } from '../filesystem/folder-path.ts'
import { contentHash, hardLinks, localFileSystem, partialName, translateError, whileInUse, Workspace } from '../filesystem/workspace.ts'
import type { FileSystem } from '../filesystem/workspace.ts'
import { WorkspaceService } from '../main/service.ts'
import type { MainServices } from '../main/service.ts'
import { Journal } from '../persistence/journal.ts'
import type { Candidate, GroupChoice, MediaRow, Plan, Preferences, ScanResult } from '../shared/model.ts'
import type { TmdbClient } from '../tmdb/client.ts'

const identity: Candidate = { id: 21, kind: 'series', title: 'Example Show', original: '', overview: '', year: 2020, poster: null }
const episodes = [{ id: 5, season: 1, number: 2, title: 'Pilot', date: null }]
const details = async () => ({ identity, episodes, groups: [] })
const choices: GroupChoice[] = [{ group: 'example', identity, order: 'aired', episodeGroup: '' }]
const target = 'Example Show (2020)/Season 01/Example Show (2020) - S01E02 - Pilot.mkv'
const client = {
    quotaRetryAt: 0, onQuotaPause: () => () => {}, status: async () => 'READY', search: async () => [identity], details,
} as unknown as TmdbClient

/** The local machine's administrative share for `folder` (`C:\x` is `\\localhost\C$\x`), or null when not on Windows. */
function uncOf(folder: string): string | null {
    const drive = /^([a-z]):\\/iu.exec(folder)
    return process.platform === 'win32' && drive ? `\\\\localhost\\${drive[1]!.toUpperCase()}$\\${folder.slice(3)}` : null
}

/** Whether the administrative share of the temporary folder answers (it needs an administrator account and SMB). */
const shareReachable = await (async () => {
    const unc = uncOf(await realpath(tmpdir()))
    if (!unc) return false
    try { await readdir(unc); return true } catch { return false }
})()
const smb = { skip: shareReachable ? false : 'the administrative share \\\\localhost\\<drive>$ is not reachable' }

async function sandbox<T>(action: (local: string) => Promise<T>): Promise<T> {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'episort-share-')))
    try { return await action(base) } finally { await rm(base, { recursive: true, force: true }) }
}

async function write(root: string, relative: string, contents: string | Buffer = 'synthetic ' + relative): Promise<void> {
    await mkdir(join(root, ...relative.split('/').slice(0, -1)), { recursive: true })
    await writeFile(join(root, ...relative.split('/')), contents)
}

async function row(workspace: Workspace, file: string): Promise<MediaRow> {
    const info = (await workspace.inspect(file))!
    return {
        title: 'Example Show', kind: 'series', season: 1, episodes: [2], absolute: null, airDate: null, year: null,
        episodeTitle: '', label: '', warnings: [], confidence: 1, path: file, size: info.size, modified: info.modified, fileId: info.id,
        extension: file.slice(file.lastIndexOf('.')), group: 'example', ignored: false,
    }
}

/** The local filesystem, telling Workspace that its folders are on a network share. */
const sharedDisk: FileSystem = { ...localFileSystem, network: async () => true }

const errno = (code: string) => Object.assign(new Error(code.toLowerCase()), { code })

test('network paths: UNC shares count, drive letters, device paths and POSIX paths do not', () => {
    assert.equal(networkPath('\\\\nas\\media\\Séries', 'win32'), true)
    assert.equal(networkPath('\\\\127.0.0.1\\C$', 'win32'), true)
    assert.equal(networkPath('//nas/media', 'win32'), true)
    assert.equal(networkPath('Z:\\Séries', 'win32'), false)
    assert.equal(networkPath('\\\\?\\UNC\\nas\\media', 'win32'), false)
    assert.equal(networkPath('\\\\.\\pipe\\x', 'win32'), false)
    assert.equal(networkPath('\\\\nas', 'win32'), false)
    assert.equal(networkPath('//nas/media', 'linux'), false)
})

test('a share that stops answering is SHARE_DISCONNECTED only on a network share', () => {
    for (const code of ['ECONNRESET', 'ENETUNREACH', 'EHOSTDOWN', 'EHOSTUNREACH', 'ETIMEDOUT', 'UNKNOWN']) {
        assert.equal(translateError(errno(code), undefined, true).message, 'SHARE_DISCONNECTED', code)
        assert.equal(translateError(errno(code)).message, 'OPERATION_FAILED', code)
    }
    assert.equal(translateError(errno('EACCES'), undefined, true).message, 'PERMISSION_DENIED')
    assert.equal(translateError(errno('EPERM'), undefined, true).message, 'PERMISSION_DENIED')
    assert.equal(translateError(errno('EBUSY'), undefined, true).message, 'FILE_IN_USE')
    assert.equal(translateError(errno('ENOENT'), 'SOURCE_CHANGED', true).message, 'SOURCE_CHANGED')
})

test('a file another program holds is tried again a few times before FILE_IN_USE', async () => {
    let calls = 0
    assert.equal(await whileInUse(async () => { if (++calls < 3) throw errno('EBUSY'); return 'done' }, [1, 1, 1]), 'done')
    assert.equal(calls, 3)
    calls = 0
    await assert.rejects(() => whileInUse(async () => { calls++; throw errno('EBUSY') }, [1, 1]), { code: 'EBUSY' })
    assert.equal(calls, 3)
    calls = 0
    await assert.rejects(() => whileInUse(async () => { calls++; throw errno('EACCES') }, [1, 1]), { code: 'EACCES' })
    assert.equal(calls, 1, 'only a sharing violation is retried')
})

/**
 * Keeps the incoming copy of an episode the library already has, on a share: the library copy goes to .episort-backups
 * (never to a trash the share does not have), and History puts it back.
 */
async function keepOnShare(root: string, fs: FileSystem): Promise<void> {
    const incoming = 'in/Example.Show.S01E02.mkv'
    const library = 'Example Show (2020)/Season 01/Example Show (2020) - S01E02 - Old.mkv'
    await write(root, incoming)
    await write(root, library)
    const workspace = await Workspace.open(root, fs)
    assert.equal(workspace.network, true)
    assert.equal(removalOf(workspace), 'backup')
    const plan = await makePlan(workspace, [await row(workspace, incoming)], choices, [], details)
    assert.equal(plan.operations[0]!.issue, 'MEDIA_ALREADY_IN_LIBRARY')
    const kept = await resolveConflict(workspace, plan, incoming, 'keep', removalOf(workspace))
    const steps = kept.operations.filter(item => item.action !== 'remove-folder' && item.action !== 'rename-folder')
    assert.deepEqual(steps.map(item => [item.source, item.action ?? 'move']), [[library, 'backup'], [incoming, 'move']])
    const backup = steps[0]!.destination
    assert.match(backup, /^\.episort-backups\/[0-9a-f-]+\/Example Show \(2020\)\/Season 01\/Example Show \(2020\) - S01E02 - Old\.mkv$/u)
    const journal = new Journal(join(root, '..', path.basename(root) + '-journal.jsonl'))
    try {
        const trashed: string[] = []
        const run = await journal.execute(workspace, kept, () => {}, async file => { trashed.push(file) })
        assert.equal(run.status, 'finished', run.error ?? '')
        assert.deepEqual(trashed, [], 'nothing goes to the shell trash on a share')
        assert.equal(await readFile(join(root, ...target.split('/')), 'utf8'), 'synthetic ' + incoming)
        assert.equal(await readFile(join(root, ...backup.split('/')), 'utf8'), 'synthetic ' + library)
        const rollback = await journal.rollbackPlan(workspace, run)
        assert.deepEqual(rollback.excluded, [])
        assert.equal((await journal.execute(workspace, rollback, () => {})).status, 'finished')
        assert.equal(await readFile(join(root, ...library.split('/')), 'utf8'), 'synthetic ' + library, 'the copy set aside is back')
        assert.equal(await readFile(join(root, ...incoming.split('/')), 'utf8'), 'synthetic ' + incoming)
    } finally { await rm(journal.file, { force: true }) }
}

test('on a network share a copy set aside is backed up beside the library and restored from History', () => sandbox(root => keepOnShare(root, sharedDisk)))

test('"delete this copy" on a share backs it up too, and a trash step is refused without touching the file', () => sandbox(async root => {
    const first = 'a/Example.Show.S01E02.mkv'
    const second = 'b/Example.Show.S01E02.mp4'
    await write(root, first)
    await write(root, second)
    const workspace = await Workspace.open(root, sharedDisk)
    const plan = await makePlan(workspace, [await row(workspace, first), await row(workspace, second)], choices, [], details)
    const deleted = await resolveConflict(workspace, plan, second, 'delete', 'backup')
    assert.deepEqual(deleted.operations.filter(item => item.action !== 'remove-folder').map(item => [item.source, item.action ?? 'move']),
        [[second, 'backup'], [first, 'move']])
    // A trash step (an older plan) never reaches the shell on a share.
    const trash: Plan = { id: 'x', excluded: [], operations: [{ ...plan.operations.find(item => item.source === second)!, action: 'trash', destination: '', issue: null, competingPath: first }] }
    let called = false
    await assert.rejects(() => workspace.apply(trash.operations[0]!, async () => { called = true }), { message: 'TRASH_UNAVAILABLE' })
    assert.equal(called, false)
    assert.equal(await readFile(join(root, 'b', 'Example.Show.S01E02.mp4'), 'utf8'), 'synthetic ' + second)
}))

test('without hard links a move copies under a partial name, checks the copy, then removes the source', () => sandbox(async root => {
    const big = Buffer.alloc(17 * 1024 * 1024, 7)
    big.write('end', big.length - 3)
    await write(root, 'in/Example.Show.S01E02.mkv', big)
    await write(root, 'in/small.mkv', 'small file')
    const old = new Date('2020-01-02T03:04:05Z')
    await utimes(join(root, 'in', 'Example.Show.S01E02.mkv'), old, old)
    await mkdir(join(root, 'out'))
    // A partial copy left by a stopped run is replaced, never taken for the file.
    await writeFile(partialName(join(root, 'out', 'big.mkv')), 'half')
    const create = hardLinks.create
    hardLinks.create = async () => { throw errno('ENOTSUP') }
    try {
        await localFileSystem.move(join(root, 'in', 'Example.Show.S01E02.mkv'), join(root, 'out', 'big.mkv'))
        await localFileSystem.move(join(root, 'in', 'small.mkv'), join(root, 'out', 'small.mkv'))
        await writeFile(join(root, 'out', 'taken.mkv'), 'other')
        await write(root, 'in/third.mkv', 'third')
        await assert.rejects(() => localFileSystem.move(join(root, 'in', 'third.mkv'), join(root, 'out', 'taken.mkv')))
    } finally { hardLinks.create = create }
    assert.deepEqual((await readdir(join(root, 'in'))).sort(), ['third.mkv'])
    assert.deepEqual((await readdir(join(root, 'out'))).sort(), ['big.mkv', 'small.mkv', 'taken.mkv'], 'no partial file is left')
    assert.equal(await contentHash(join(root, 'out', 'big.mkv'), big.length), await (async () => {
        await writeFile(join(root, 'check.bin'), big)
        return contentHash(join(root, 'check.bin'), big.length)
    })())
    assert.equal((await stat(join(root, 'out', 'big.mkv'))).mtime.getTime(), old.getTime(), 'the date is kept')
    assert.equal(await readFile(join(root, 'out', 'taken.mkv'), 'utf8'), 'other', 'an existing file is never replaced')
}))

test('a run stopped by a share that went away says so and resumes from History once it is back', () => sandbox(async root => {
    await write(root, 'in/Example.Show.S01E02.mkv')
    await write(root, 'in/Example.Show.S01E03.mkv')
    let down = false
    let moves = 0
    const flaky: FileSystem = {
        ...sharedDisk,
        info: file => down ? Promise.reject(errno('UNKNOWN')) : localFileSystem.info(file),
        move: async (source, destination) => {
            if (++moves === 2) { down = true; throw errno('ECONNRESET') }
            return localFileSystem.move(source, destination)
        },
    }
    const workspace = await Workspace.open(root, flaky)
    const rows = [await row(workspace, 'in/Example.Show.S01E02.mkv'), { ...await row(workspace, 'in/Example.Show.S01E03.mkv'), episodes: [3] }]
    const plan = await makePlan(workspace, rows, choices, [], async () => ({ identity, groups: [], episodes: [...episodes, { id: 6, season: 1, number: 3, title: 'Third', date: null }] }))
    const journal = new Journal(join(root, '..', path.basename(root) + '-journal.jsonl'))
    try {
        const run = await journal.execute(workspace, plan, () => {})
        assert.equal(run.status, 'failed')
        assert.equal(run.error, 'SHARE_DISCONNECTED')
        down = false
        const resume = await journal.resumePlan(workspace, (await journal.run(run.id))!)
        assert.deepEqual(resume.excluded, [])
        assert.equal((await journal.execute(workspace, resume, () => {})).status, 'finished')
        assert.deepEqual(await readdir(join(root, 'Example Show (2020)', 'Season 01')), [
            'Example Show (2020) - S01E02 - Pilot.mkv', 'Example Show (2020) - S01E03 - Third.mkv',
        ])
    } finally { await rm(journal.file, { force: true }) }
}))

test('a case variant the listing does not hold is the same entry: renamed, never unlinked as a second name', () => sandbox(async root => {
    await write(root, 'Shows/example.show.s01e02.mkv', 'only copy')
    // A share that resolves names without case but whose listing spells the entry once, and reports no file ids.
    const noIds: FileSystem = { ...sharedDisk, info: async file => { const info = await localFileSystem.info(file); return info && { ...info, id: null } } }
    const workspace = await Workspace.open(root, noIds)
    const operation = { source: 'Shows/example.show.s01e02.mkv', destination: 'Shows/Example.Show.S01E02.mkv', size: 9, modified: (await workspace.inspect('Shows/example.show.s01e02.mkv'))!.modified, fileId: null, issue: null }
    assert.equal(await workspace.courseOfMove(operation), 'pending')
    await workspace.apply(operation)
    assert.deepEqual(await readdir(join(root, 'Shows')), ['Example.Show.S01E02.mkv'])
    assert.equal(await readFile(join(root, 'Shows', 'Example.Show.S01E02.mkv'), 'utf8'), 'only copy')
    assert.equal(await workspace.courseOfMove(operation), 'done')
}))

// Real SMB: the same flows through \\localhost\<drive>$ (skipped where the administrative share is not reachable).

function harness(config: string, preferences: Preferences) {
    const events: { name: string; value: unknown }[] = []
    const trashed: string[] = []
    let saved = preferences
    const main: MainServices = {
        updateSettings: async change => (saved = { ...saved, ...change }),
        secret: async () => '', openDialog: async () => [],
        trash: async file => { trashed.push(file) },
        reveal: async () => {}, openPath: async () => {}, copyText: async () => {},
    }
    const service = new WorkspaceService(main, {
        emit: (name, value) => events.push({ name, value }), busy: () => {}, progress: () => {}, log: () => {},
    }, { config, preferences, client })
    return { service, events, trashed, get preferences() { return saved } }
}

const local = (preferences: Partial<Preferences> = {}): Preferences => ({ language: 'en', lastLocalFolder: null, remote: null, workspace: 'local', ...preferences })

test('SMB: a UNC folder is analysed, sorted, restored, and linked to, like a local one', smb, () => sandbox(async base => {
    const share = uncOf(base)!
    const media = join(share, 'Médias')
    await write(base, 'Médias/Séries/example.show.s01e02.mkv', 'episode')
    await mkdir(join(base, 'config'))
    const setup = harness(join(base, 'config'), local())
    const { service } = setup
    // A drop from Explorer gives the UNC path; another spelling of the same share is the same item.
    const added = await service.addItems([join(media, 'Séries'), join(media.replace('localhost', 'LOCALHOST'), 'Séries')], 'local')
    assert.deepEqual(added.refused, [])
    const state = added.state
    assert.equal(state.items?.length, 1)
    assert.equal(state.folder, join(media, 'Séries'))
    assert.equal(setup.preferences.lastLocalFolder, join(media, 'Séries'))
    assert.ok(typeof state.available === 'number' && typeof state.total === 'number', 'free space is known on the share')
    // The local spelling of the same folder is another volume: Windows cannot link a share to a disk.
    const mixed = await service.addItems([join(base, 'Médias')], 'local')
    assert.equal(mixed.state.items?.length, 2, 'no folder holds both')
    assert.equal(mixed.state.destinationRequired, true)
    const chosen = await service.setDestination(join(media, 'Séries'))
    assert.deepEqual(chosen.items?.map(item => item.error), [null, 'ITEM_OTHER_VOLUME'])
    await service.clearItems()
    await service.analyseFolder(join(media, 'Séries'), 'local')
    const scan = JSON.parse(await service.scan()) as ScanResult
    assert.equal(scan.rows.length, 1)
    const review = JSON.parse(await service.validatePattern(scan.id, '[]')) as { id: string }
    const plan = await service.plan(review.id, [{ group: scan.rows[0]!.group, identity, order: 'aired', episodeGroup: '' }], [])
    assert.equal(plan.removal, 'backup')
    const run = await service.execute(plan.id)
    assert.equal(run.status, 'finished', run.error ?? '')
    assert.equal(run.destination, join(media, 'Séries'))
    assert.equal(await readFile(join(base, 'Médias', 'Séries', ...target.split('/')), 'utf8'), 'episode')
    const undo = await service.rollbackPlan(run.id)
    assert.equal((await service.rollback(undo.id)).status, 'finished')
    assert.equal(await readFile(join(base, 'Médias', 'Séries', 'example.show.s01e02.mkv'), 'utf8'), 'episode')
    // A link resolves under the last local folder, a UNC path here.
    await service.clearItems()
    await service.link('episort://open?file=example.show.s01e02.mkv')
    const linked = await service.workspace()
    assert.equal(setup.events.at(-1)?.value, null)
    assert.deepEqual(linked.items?.map(item => item.path), [join(media, 'Séries', 'example.show.s01e02.mkv')])
    assert.deepEqual(setup.trashed, [])
}))

test('SMB: keeping a copy backs the other one up on the share and History restores it', smb, () => sandbox(async base => {
    await mkdir(join(base, 'share'))
    await keepOnShare(join(uncOf(base)!, 'share'), localFileSystem)
}))

test('SMB: a case-only rename on the share is verified in the listing and rolls back', smb, () => sandbox(async base => {
    const root = uncOf(base)!
    await write(base, 'example show (2020)/Season 01/example show (2020) - s01e02 - pilot.mkv', 'only copy')
    const workspace = await Workspace.open(root, localFileSystem)
    const source = 'example show (2020)/Season 01/example show (2020) - s01e02 - pilot.mkv'
    const plan = await makePlan(workspace, [await row(workspace, source)], choices, [], details)
    assert.deepEqual(plan.operations.filter(item => !item.action).map(item => [item.destination, item.issue]), [[target, null]])
    const journal = new Journal(join(base, 'journal.jsonl'))
    const run = await journal.execute(workspace, plan, () => {})
    assert.equal(run.status, 'finished', run.error ?? '')
    assert.deepEqual((await readdir(base)).filter(name => name !== 'journal.jsonl'), ['Example Show (2020)'])
    assert.deepEqual(await readdir(join(base, 'Example Show (2020)', 'Season 01')), ['Example Show (2020) - S01E02 - Pilot.mkv'])
    const rollback = await journal.rollbackPlan(workspace, run)
    assert.equal((await journal.execute(workspace, rollback, () => {})).status, 'finished')
    assert.deepEqual(await readdir(join(base, 'example show (2020)', 'Season 01')), ['example show (2020) - s01e02 - pilot.mkv'])
}))

test('SMB: without hard links a move over the share copies, checks and removes; a deep path over 260 characters moves too', smb, () => sandbox(async base => {
    const root = uncOf(base)!
    const deep = Array.from({ length: 6 }, (_, index) => `Dossier très long numéro ${index} pour dépasser la limite`).join('/')
    await write(base, `${deep}/Example.Show.S01E02.mkv`, Buffer.alloc(3 * 1024 * 1024, 1))
    const source = join(root, ...deep.split('/'), 'Example.Show.S01E02.mkv')
    assert.ok(source.length > 260)
    const create = hardLinks.create
    hardLinks.create = async () => { throw errno('ENOTSUP') }
    try { await localFileSystem.move(source, join(root, 'moved.mkv')) } finally { hardLinks.create = create }
    assert.equal((await stat(join(base, 'moved.mkv'))).size, 3 * 1024 * 1024)
    await assert.rejects(() => stat(source))
    // The folder rename helper takes long paths too.
    await localFileSystem.renameFolder!(join(root, ...deep.split('/')), join(root, ...deep.split('/').slice(0, -1), '[TRI] renamed'))
    assert.deepEqual(await readdir(join(base, ...deep.split('/').slice(0, -1))), ['[TRI] renamed'])
}))

test('SMB: an unreachable last folder never holds the welcome screen', smb, () => sandbox(async base => {
    await mkdir(join(base, 'config'))
    const { service } = harness(join(base, 'config'), local({ lastLocalFolder: '\\\\nonexistent-host-episort\\media\\Séries' }))
    await service.start()
    const started = performance.now()
    const state = await service.workspace()
    assert.equal(state.startingFolder, null)
    // The check gives up after 1 s; slow CI runners get more room around it.
    assert.ok(performance.now() - started < (process.env.CI ? 3000 : 1500), `${Math.round(performance.now() - started)} ms`)
}))

test('SMB: scanning 2,000 files through the share', smb, async t => sandbox(async base => {
    for (let show = 0; show < 20; show++) {
        await mkdir(join(base, 'Media', `Show ${show}`, 'Season 01'), { recursive: true })
        await Promise.all(Array.from({ length: 100 }, (_, index) =>
            writeFile(join(base, 'Media', `Show ${show}`, 'Season 01', `Show.${show}.S01E${String(index + 1).padStart(3, '0')}.mkv`), 'x')))
    }
    const timing = async (root: string, parallel: number) => {
        const workspace = await Workspace.open(root, localFileSystem)
        const started = performance.now()
        const scan = await scanWorkspace(workspace, '', [], AbortSignal.timeout(120_000), () => {}, parallel)
        assert.equal(scan.rows.length, 2000)
        return Math.round(performance.now() - started)
    }
    const local = await timing(join(base, 'Media'), 32)
    const shared8 = await timing(join(uncOf(base)!, 'Media'), 8)
    const shared32 = await timing(join(uncOf(base)!, 'Media'), 32)
    t.diagnostic(`2,000 files: local disk ${local} ms, \\\\localhost share ${shared8} ms (8 at a time), ${shared32} ms (32 at a time)`)
}))
