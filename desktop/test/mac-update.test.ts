import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
    bundleOf, download, MacUpdateFeed, placement, releaseBase, swapArguments, swapScript, translocated, updateArchive, verifyBundle,
} from '../main/mac-update.ts'
import type { MacFeedOptions, Run, UpdateArchive } from '../main/mac-update.ts'
import { Updater } from '../main/updater.ts'
import type { FeedValue, UpdateFeed } from '../main/updater.ts'

const sha512 = (data: Buffer) => createHash('sha512').update(data).digest('base64')
const payload = Buffer.alloc(300_000, 7)
const respond = (body: Buffer, status = 200) => async () => new Response(status === 200 ? new Uint8Array(body) : null, { status, headers: { 'content-length': String(body.length) } })

async function temporary(): Promise<string> {
    return mkdtemp(path.join(tmpdir(), 'episort-mac-update-'))
}

test('the bundle is found from the executable and translocation is recognised', () => {
    assert.equal(bundleOf('/Applications/Episort.app/Contents/MacOS/Episort'), '/Applications/Episort.app')
    assert.equal(bundleOf('/Users/me/dev/node_modules/electron/dist/Electron'), null)
    assert.equal(bundleOf('/Applications/Episort.app/Contents/Frameworks/x'), null)
    assert.ok(translocated('/private/var/folders/ab/xyz/T/AppTranslocation/1234-ABCD/d/Episort.app'))
    assert.ok(!translocated('/Applications/Episort.app'))
})

test('placement: writable Applications updates, a disk image or translocated copy asks to move, a locked bundle asks to download', async () => {
    const writable = (paths: string[]) => async (target: string) => paths.includes(target)
    assert.deepEqual(await placement('/Applications/Episort.app/Contents/MacOS/Episort', writable(['/Applications/Episort.app', '/Applications'])),
        { kind: 'ok', bundle: '/Applications/Episort.app' })
    assert.deepEqual(await placement('/Volumes/Episort 0.5.0/Episort.app/Contents/MacOS/Episort', writable([])), { kind: 'move' })
    assert.deepEqual(await placement('/private/var/folders/x/y/T/AppTranslocation/ID/d/Episort.app/Contents/MacOS/Episort', writable(['anything'])), { kind: 'move' })
    // Installed by an administrator: the folder is not the user's.
    assert.deepEqual(await placement('/Applications/Episort.app/Contents/MacOS/Episort', writable(['/Applications/Episort.app'])), { kind: 'download' })
    assert.deepEqual(await placement('/Volumes/External/Apps/Episort.app/Contents/MacOS/Episort', writable(['/Volumes/External/Apps/Episort.app', '/Volumes/External/Apps'])),
        { kind: 'ok', bundle: '/Volumes/External/Apps/Episort.app' })
    assert.deepEqual(await placement('/usr/local/bin/electron', writable([])), { kind: 'unsupported' })
})

test('the archive comes from latest-mac.yml but its address is always this repository release', () => {
    const hash = sha512(payload)
    const info = {
        version: '0.5.0', tag: 'v0.5.0',
        files: [
            { url: 'Episort-0.5.0-mac-universal.dmg', sha512: hash, size: 10 },
            { url: 'Episort-0.5.0-mac-universal.zip', sha512: hash, size: payload.length },
        ],
    }
    assert.deepEqual(updateArchive(info, 'arm64'), {
        name: 'Episort-0.5.0-mac-universal.zip', sha512: hash, size: payload.length,
        url: `${releaseBase}/download/v0.5.0/Episort-0.5.0-mac-universal.zip`,
    })
    assert.equal(releaseBase, 'https://github.com/KisukeSaama/Episort/releases')
    // Separate builds: the one for this processor.
    const split = { version: '0.5.0', files: [{ url: 'Episort-0.5.0-mac-x64.zip', sha512: hash }, { url: 'Episort-0.5.0-mac-arm64.zip', sha512: hash }] }
    assert.equal(updateArchive(split, 'arm64')?.name, 'Episort-0.5.0-mac-arm64.zip')
    assert.equal(updateArchive(split, 'arm64')?.url, `${releaseBase}/download/v0.5.0/Episort-0.5.0-mac-arm64.zip`)
    for (const url of ['https://evil.example/Episort.zip', '../Episort.zip', 'dir/Episort.zip', 'Episort.dmg']) {
        assert.equal(updateArchive({ version: '0.5.0', files: [{ url, sha512: hash }] }, 'arm64'), null, url)
    }
    assert.equal(updateArchive({ version: '0.5.0', files: [{ url: 'Episort.zip', sha512: 'not-a-hash' }] }, 'arm64'), null)
    assert.equal(updateArchive({ version: '0.5.0/../x', files: [{ url: 'Episort.zip', sha512: hash }] }, 'arm64'), null)
    assert.equal(updateArchive({ version: '0.5.0', tag: 'v0.5.0/../../x', files: [{ url: 'Episort.zip', sha512: hash }] }, 'arm64'), null)
})

test('the download is kept only when its SHA-512 and size match', async () => {
    const folder = await temporary()
    try {
        const file = path.join(folder, 'update.zip')
        const archive: UpdateArchive = { name: 'Episort.zip', url: 'https://example.invalid/Episort.zip', sha512: sha512(payload), size: payload.length }
        const seen: number[] = []
        await download(respond(payload), archive, file, value => seen.push(value.percent))
        assert.deepEqual(await readFile(file), payload)
        assert.equal(seen.at(-1), 100)
        assert.ok(seen.every((value, index) => index === 0 || value >= seen[index - 1]!))

        await assert.rejects(download(respond(payload), { ...archive, sha512: sha512(Buffer.from('other')) }, file, () => {}), /UPDATE_CHECKSUM/u)
        await assert.rejects(download(respond(payload), { ...archive, size: payload.length + 1 }, file, () => {}), /UPDATE_SIZE/u)
        await assert.rejects(download(respond(payload), { ...archive, size: 10 }, file, () => {}), /UPDATE_SIZE/u)
        await assert.rejects(download(respond(payload, 404), archive, file, () => {}), /UPDATE_HTTP_404/u)
    } finally {
        await rm(folder, { recursive: true, force: true })
    }
})

test('the extracted bundle must be Episort, at the announced version, with an intact signature', async () => {
    const calls: [string, readonly string[]][] = []
    const fake = (values: Record<string, string>, signature = true): Run => async (file, args) => {
        calls.push([file, args])
        if (file === '/usr/bin/plutil') return { stdout: (values[args[1]!] ?? '') + '\n' }
        if (file === '/usr/bin/codesign' && !signature) throw new Error('invalid signature')
        return { stdout: '' }
    }
    const good = { CFBundleIdentifier: 'com.episort.desktop', CFBundleShortVersionString: '0.5.0' }
    const bundle = '/tmp/work/extracted/Episort.app'
    await verifyBundle(bundle, '0.5.0', fake(good))
    const plist = path.join(bundle, 'Contents', 'Info.plist')
    assert.deepEqual(calls, [
        ['/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', plist]],
        ['/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', plist]],
        ['/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle]],
        ['/usr/bin/xattr', ['-dr', 'com.apple.quarantine', bundle]],
    ])
    await assert.rejects(verifyBundle(bundle, '0.5.0', fake({ ...good, CFBundleIdentifier: 'com.example.other' })), /UPDATE_BUNDLE_IDENTIFIER/u)
    await assert.rejects(verifyBundle(bundle, '0.5.0', fake({ ...good, CFBundleShortVersionString: '0.4.0' })), /UPDATE_BUNDLE_VERSION/u)
    await assert.rejects(verifyBundle(bundle, '0.5.0', fake(good, false)), /UPDATE_BUNDLE_SIGNATURE/u)
})

test('the swap script takes every value as a positional parameter and restores the old bundle on failure', () => {
    const args = swapArguments('/tmp/episort-update/install.sh', {
        pid: 4242, current: '/Applications/Episort.app', next: '/tmp/episort-update/extracted/Episort.app',
        work: '/tmp/episort-update', log: '/Users/me/Library/Logs/Episort/update.log',
    })
    assert.deepEqual(args, [
        '/tmp/episort-update/install.sh', '4242', '/Applications/Episort.app', '/tmp/episort-update/extracted/Episort.app',
        '/Applications/.Episort-update-4242.app', '/Applications/.Episort-previous-4242.app', '/usr/bin/open', '/tmp/episort-update',
        '/Users/me/Library/Logs/Episort/update.log',
    ])
    for (const value of args.slice(1)) assert.ok(!swapScript.includes(value), value)
    assert.ok(!/\$\{|`|\beval\b/u.test(swapScript))
    // Every expansion is quoted.
    for (const line of swapScript.split('\n').filter(line => !/^\s*(?:#|\w+=\$\d$)/u.test(line))) {
        assert.ok(!/(?<!")\$(?:\w+)(?!["\w])/u.test(line.replace(/\$\(\([^)]*\)\)/gu, '')), line)
    }
    const restore = swapScript.indexOf('mv "$backup" "$current"')
    assert.ok(restore > swapScript.indexOf('if mv "$staging" "$current"; then'))
    assert.ok(swapScript.indexOf('kill -0 "$pid"') < swapScript.indexOf('mv "$next" "$staging"'))
})

const shell = spawnSync('sh', ['-c', 'command -v mv'], { encoding: 'utf8' })
test('the swap script replaces a bundle and reopens it', { skip: shell.status !== 0 && 'no POSIX shell' }, async () => {
    const folder = await temporary()
    try {
        const apps = path.join(folder, 'Applications')
        const work = path.join(folder, 'work')
        const current = path.join(apps, 'Episort.app')
        const next = path.join(work, 'extracted', 'Episort.app')
        await mkdir(path.join(current, 'Contents'), { recursive: true })
        await writeFile(path.join(current, 'Contents', 'version'), 'old')
        await mkdir(path.join(next, 'Contents'), { recursive: true })
        await writeFile(path.join(next, 'Contents', 'version'), 'new')
        const script = path.join(work, 'install.sh')
        await writeFile(script, swapScript)
        const log = path.join(folder, 'update.log')
        const posix = (value: string) => value.replaceAll('\\', '/')
        const args = swapArguments(posix(script), { pid: 999_999, current: posix(current), next: posix(next), work: posix(work), log: posix(log), relaunch: 'echo' })
        const result = spawnSync('sh', args, { encoding: 'utf8' })
        assert.equal(result.status, 0, await readFile(log, 'utf8').catch(() => ''))
        assert.equal(await readFile(path.join(current, 'Contents', 'version'), 'utf8'), 'new')
        assert.ok(!existsSync(work))
        const written = await readFile(log, 'utf8')
        assert.match(written, /update: installed/u)
        assert.ok(written.trimEnd().endsWith(posix(current)), written)
        assert.deepEqual((await import('node:fs')).readdirSync(apps), ['Episort.app'])

        // A missing new bundle leaves the installed one alone and reopens it.
        await mkdir(work, { recursive: true })
        await writeFile(script, swapScript)
        const failed = spawnSync('sh', swapArguments(posix(script), { pid: 999_999, current: posix(current), next: posix(next), work: posix(work), log: posix(log), relaunch: 'echo' }))
        assert.equal(failed.status, 1)
        assert.equal(await readFile(path.join(current, 'Contents', 'version'), 'utf8'), 'new')
        assert.deepEqual((await import('node:fs')).readdirSync(apps), ['Episort.app'])
    } finally {
        await rm(folder, { recursive: true, force: true })
    }
})

function feedFixture(folder: string, overrides: Partial<MacFeedOptions> = {}) {
    const events: [string, FeedValue | { version: string; action: string }][] = []
    const spawned: [string, string[]][] = []
    let quit = 0
    const hash = sha512(payload)
    const options: MacFeedOptions = {
        checker: {
            checkForUpdates: async () => ({ isUpdateAvailable: true, updateInfo: { version: '0.5.0', tag: 'v0.5.0', files: [{ url: 'Episort-0.5.0-mac-universal.zip', sha512: hash, size: payload.length }] } }),
            on: () => {},
        },
        placement: async () => ({ kind: 'ok', bundle: '/Applications/Episort.app' }),
        fetch: respond(payload),
        run: async (file, args) => {
            if (file === '/usr/bin/ditto') await mkdir(path.join(args[3]!, 'Episort.app', 'Contents'), { recursive: true })
            if (file === '/usr/bin/plutil') return { stdout: args[1] === 'CFBundleIdentifier' ? 'com.episort.desktop' : '0.5.0' }
            return { stdout: '' }
        },
        workDirectory: path.join(folder, 'episort-update'),
        logFile: path.join(folder, 'logs', 'update.log'),
        arch: 'arm64', pid: 4242,
        spawnDetached: (file, args) => { spawned.push([file, args]) },
        quit: () => { quit += 1 },
        log: () => {},
        ...overrides,
    }
    const feed = new MacUpdateFeed(options)
    for (const event of ['update-available', 'download-progress', 'update-downloaded', 'error', 'update-manual'] as const) {
        feed.on(event, value => events.push([event, value]))
    }
    const settled = () => new Promise<void>(resolve => {
        const wait = () => events.some(([event]) => event === 'update-downloaded' || event === 'error') ? resolve() : setTimeout(wait, 5)
        wait()
    })
    return { feed, events, spawned, quits: () => quit, settled, options }
}

test('macOS feed: download, verification, then the swap script and quit', async () => {
    const folder = await temporary()
    try {
        const { feed, events, spawned, quits, settled, options } = feedFixture(folder)
        await feed.checkForUpdates()
        await settled()
        const names = events.map(([event]) => event)
        assert.equal(names[0], 'update-available')
        assert.equal(names.at(-1), 'update-downloaded')
        assert.ok(names.includes('download-progress'))
        assert.ok(!existsSync(path.join(options.workDirectory, 'update.zip')))
        // A second check for the same version downloads nothing again.
        await feed.checkForUpdates()
        assert.equal(events.filter(([event]) => event === 'update-available').length, 1)

        feed.quitAndInstall()
        await new Promise(resolve => setTimeout(resolve, 50))
        assert.equal(quits(), 1)
        const [[file, args]] = spawned as [[string, string[]]]
        assert.equal(file, '/bin/sh')
        assert.equal(args[0], path.join(options.workDirectory, 'install.sh'))
        assert.deepEqual(args.slice(1, 4), ['4242', '/Applications/Episort.app', path.join(options.workDirectory, 'extracted', 'Episort.app')])
        assert.equal(await readFile(args[0]!, 'utf8'), swapScript)
    } finally {
        await rm(folder, { recursive: true, force: true })
    }
})

test('macOS feed: a bad checksum reports an error and cleans the download folder', async () => {
    const folder = await temporary()
    try {
        const { feed, events, settled, options } = feedFixture(folder, { fetch: respond(Buffer.alloc(payload.length, 1)) })
        await feed.checkForUpdates()
        await settled()
        const failure = events.find(([event]) => event === 'error')?.[1]
        assert.ok(failure instanceof Error && /UPDATE_CHECKSUM/u.test(failure.message))
        assert.ok(!existsSync(options.workDirectory))
    } finally {
        await rm(folder, { recursive: true, force: true })
    }
})

test('macOS feed: a bundle that cannot be replaced is announced, never downloaded', async () => {
    const folder = await temporary()
    try {
        let fetched = false
        const { feed, events } = feedFixture(folder, {
            placement: async () => ({ kind: 'move' }),
            fetch: async () => { fetched = true; return new Response(null) },
        })
        await feed.checkForUpdates()
        assert.deepEqual(events, [['update-manual', { version: '0.5.0', action: 'move' }]])
        assert.ok(!fetched)
    } finally {
        await rm(folder, { recursive: true, force: true })
    }
})

test('the policy shows a manual update and keeps a running download first', () => {
    const listeners = new Map<string, (value: FeedValue) => void>()
    const feed: UpdateFeed = {
        checkForUpdates: async () => undefined,
        quitAndInstall: () => {},
        on: (event, listener) => { listeners.set(event, listener) },
    }
    const statuses: unknown[] = []
    const updater = new Updater(feed, { busy: () => false, notify: status => statuses.push(status), log: () => {} })
    listeners.get('update-manual')!({ version: '0.5.0', action: 'download' })
    assert.deepEqual(updater.status, { status: 'manual', version: '0.5.0', action: 'download' })
    listeners.get('update-available')!({ version: '0.6.0' })
    listeners.get('update-manual')!({ version: '0.6.0', action: 'move' })
    assert.deepEqual(updater.status, { status: 'downloading', version: '0.6.0' })
    // install() does nothing for a manual update.
    assert.equal(statuses.length, 2)
})
