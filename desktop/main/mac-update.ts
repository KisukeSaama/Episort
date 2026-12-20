import { createHash } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { createWriteStream } from 'node:fs'
import { access, chmod, constants, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { FeedValue, UpdateFeed } from './updater.ts'

/**
 * macOS updates without an Apple Developer certificate.
 *
 * Squirrel.Mac (electron-updater's MacUpdater) refuses an update that is not signed by a Developer ID, so on macOS
 * electron-updater only checks latest-mac.yml. Episort then downloads the zip itself, verifies its SHA-512, extracts it
 * with ditto, checks the bundle (identifier, version, ad-hoc signature), and swaps the bundle in place with a small
 * detached shell script once the app has quit. Trust is the same as the unsigned Windows build: HTTPS from GitHub
 * Releases plus the SHA-512 published in latest-mac.yml.
 */

export const bundleIdentifier = 'com.episort.desktop'
/** Same repository as electron-builder.yml publish. */
export const releaseBase = 'https://github.com/KisukeSaama/Episort/releases'

/** Runs a program with an argument array (execFile, never a shell). Rejects on a non-zero exit. */
export type Run = (file: string, args: readonly string[]) => Promise<{ stdout: string }>

/**
 * Where the running bundle lives, and whether Episort may replace it.
 * ok: writable bundle; move: translocated or on a disk image, the user must move it to Applications;
 * download: a bundle the user cannot replace (another account installed it), the release page is the way;
 * unsupported: not a packaged bundle.
 */
export type Placement = { kind: 'ok'; bundle: string } | { kind: 'move' } | { kind: 'download' } | { kind: 'unsupported' }

/** The .app bundle that contains the executable (…/Episort.app/Contents/MacOS/Episort), or null. */
export function bundleOf(executable: string): string | null {
    const match = /^(\/.+\.app)\/Contents\/MacOS\/[^/]+$/u.exec(executable)
    return match ? match[1]! : null
}

/** Gatekeeper runs a quarantined app from a random read-only copy: /private/var/folders/…/AppTranslocation/…. */
export function translocated(bundle: string): boolean {
    return /^\/private\/var\/folders\/.+\/AppTranslocation\//u.test(bundle)
}

export async function placement(executable: string, writable: (target: string) => Promise<boolean> = isWritable): Promise<Placement> {
    const bundle = bundleOf(executable)
    if (!bundle) return { kind: 'unsupported' }
    if (translocated(bundle)) return { kind: 'move' }
    // Renaming the bundle needs write access to its folder and, for a folder, to the bundle itself.
    if (await writable(bundle) && await writable(path.posix.dirname(bundle))) return { kind: 'ok', bundle }
    // A read-only volume under /Volumes is the mounted disk image.
    return bundle.startsWith('/Volumes/') ? { kind: 'move' } : { kind: 'download' }
}

async function isWritable(target: string): Promise<boolean> {
    try {
        await access(target, constants.W_OK)
        return true
    } catch {
        return false
    }
}

/** The fields of electron-updater's UpdateInfo this path reads (GitHub adds tag). */
export interface MacUpdateInfo {
    version?: unknown
    tag?: unknown
    files?: unknown
}

export interface UpdateArchive { name: string; url: string; sha512: string; size: number | null }

/**
 * The zip of latest-mac.yml and its download address. Only a bare file name is accepted: the address is always built
 * on the release of this repository, never taken from the feed.
 */
export function updateArchive(info: MacUpdateInfo, arch: string): UpdateArchive | null {
    const version = typeof info.version === 'string' && /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u.test(info.version) ? info.version : null
    if (!version) return null
    const tag = typeof info.tag === 'string' ? info.tag : 'v' + version
    if (!/^v?\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u.test(tag)) return null
    const files = Array.isArray(info.files) ? info.files as unknown[] : []
    const zips = files.flatMap(file => {
        if (!file || typeof file !== 'object') return []
        const { url, sha512, size } = file as { url?: unknown; sha512?: unknown; size?: unknown }
        if (typeof url !== 'string' || typeof sha512 !== 'string') return []
        // electron-updater publishes names with spaces as dashes.
        const name = url.replace(/ /gu, '-')
        if (!/^[\w.+-]+\.zip$/u.test(name) || !/^[A-Za-z0-9+/]{86}==$/u.test(sha512)) return []
        return [{ name, sha512, size: typeof size === 'number' && Number.isSafeInteger(size) && size > 0 ? size : null }]
    })
    const chosen = zips.find(zip => zip.name.includes('universal')) ?? zips.find(zip => zip.name.includes(arch)) ?? (zips.length === 1 ? zips[0] : undefined)
    if (!chosen) return null
    return { ...chosen, url: `${releaseBase}/download/${encodeURIComponent(tag)}/${encodeURIComponent(chosen.name)}` }
}

export interface Progress { percent: number; transferred: number; total: number | null; bytesPerSecond: number }

/**
 * Streams the archive to `file`, hashing it on the way, and rejects unless the SHA-512 (base64, as in latest-mac.yml)
 * and the announced size match. A download without data for `idleTimeout` is aborted.
 */
export async function download(
    fetcher: (url: string, init: { signal: AbortSignal }) => Promise<Response>, archive: UpdateArchive, file: string,
    progress: (value: Progress) => void, options: { idleTimeout?: number; now?: () => number } = {},
): Promise<void> {
    const now = options.now ?? Date.now
    const abort = new AbortController()
    let idle: ReturnType<typeof setTimeout> | null = null
    const touch = () => {
        if (idle) clearTimeout(idle)
        idle = setTimeout(() => abort.abort(new Error('UPDATE_STALLED')), options.idleTimeout ?? 60_000)
        idle.unref?.()
    }
    touch()
    const out = createWriteStream(file, { mode: 0o600 })
    const closed = new Promise<void>((resolve, reject) => { out.on('close', resolve); out.on('error', reject) })
    closed.catch(() => {})
    try {
        const response = await fetcher(archive.url, { signal: abort.signal })
        if (!response.ok || !response.body) throw new Error('UPDATE_HTTP_' + response.status)
        const announced = Number(response.headers.get('content-length'))
        const total = archive.size ?? (Number.isSafeInteger(announced) && announced > 0 ? announced : null)
        const hash = createHash('sha512')
        const started = now()
        let transferred = 0
        let shown = -1
        for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
            touch()
            hash.update(chunk)
            transferred += chunk.byteLength
            if (total !== null && transferred > total) throw new Error('UPDATE_SIZE')
            if (!out.write(chunk)) await once(out, 'drain')
            const percent = total ? Math.min(100, transferred / total * 100) : 0
            if (Math.floor(percent) !== shown) {
                shown = Math.floor(percent)
                const seconds = Math.max(0.001, (now() - started) / 1000)
                progress({ percent, transferred, total, bytesPerSecond: Math.round(transferred / seconds) })
            }
        }
        if (total !== null && transferred !== total) throw new Error('UPDATE_SIZE')
        if (hash.digest('base64') !== archive.sha512) throw new Error('UPDATE_CHECKSUM')
    } finally {
        if (idle) clearTimeout(idle)
        out.end()
        await closed
    }
}

/**
 * Checks an extracted bundle before it may replace the running one: Episort's identifier, the announced version, and an
 * intact (ad-hoc) signature. Then strips the quarantine flag, defensively: Episort's own download never sets it.
 */
export async function verifyBundle(bundle: string, version: string, run: Run): Promise<void> {
    const plist = path.join(bundle, 'Contents', 'Info.plist')
    const read = async (key: string) => (await run('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', plist])).stdout.trim()
    if (await read('CFBundleIdentifier') !== bundleIdentifier) throw new Error('UPDATE_BUNDLE_IDENTIFIER')
    if (await read('CFBundleShortVersionString') !== version) throw new Error('UPDATE_BUNDLE_VERSION')
    await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle]).catch(() => { throw new Error('UPDATE_BUNDLE_SIGNATURE') })
    await run('/usr/bin/xattr', ['-dr', 'com.apple.quarantine', bundle]).catch(() => {})
}

/**
 * Replaces the bundle once Episort has quit. Every value arrives as a positional parameter and none is ever written
 * into this text: $1 PID to wait for, $2 installed bundle, $3 new bundle, $4 staging path and $5 backup path (both
 * beside $2, so the final renames stay on one volume), $6 relaunch program, $7 work folder to delete, $8 log file.
 * Any failure keeps or restores the previous bundle and reopens it.
 */
export const swapScript = `#!/bin/sh
PATH=/usr/bin:/bin:/usr/sbin:/sbin
export PATH
pid=$1
current=$2
next=$3
staging=$4
backup=$5
relaunch=$6
work=$7
log=$8
exec >>"$log" 2>&1
echo "update: waiting for Episort to quit"
waited=0
while kill -0 "$pid" 2>/dev/null; do
    waited=$((waited + 1))
    if [ "$waited" -gt 600 ]; then
        echo "update: Episort did not quit, update skipped"
        exit 1
    fi
    sleep 0.1
done
rm -rf "$staging" "$backup"
if ! mv "$next" "$staging"; then
    echo "update: could not copy the new version"
    rm -rf "$staging" "$work"
    "$relaunch" "$current"
    exit 1
fi
if ! mv "$current" "$backup"; then
    echo "update: could not move the current version aside"
    rm -rf "$staging" "$work"
    "$relaunch" "$current"
    exit 1
fi
if mv "$staging" "$current"; then
    rm -rf "$backup"
    echo "update: installed"
    status=0
else
    echo "update: could not install, restoring the previous version"
    mv "$backup" "$current"
    rm -rf "$staging"
    status=1
fi
rm -rf "$work"
"$relaunch" "$current"
exit "$status"
`

export interface SwapPaths { pid: number; current: string; next: string; work: string; log: string; relaunch?: string }

/** The arguments of `/bin/sh <script> …` for swapScript. */
export function swapArguments(script: string, paths: SwapPaths): string[] {
    const folder = path.posix.dirname(paths.current)
    const name = path.posix.basename(paths.current, '.app')
    return [
        script, String(paths.pid), paths.current, paths.next,
        path.posix.join(folder, `.${name}-update-${paths.pid}.app`), path.posix.join(folder, `.${name}-previous-${paths.pid}.app`),
        paths.relaunch ?? '/usr/bin/open', paths.work, paths.log,
    ]
}

/** electron-updater's autoUpdater, with autoDownload and autoInstallOnAppQuit off: it only checks. */
export interface UpdateChecker {
    checkForUpdates(): Promise<{ isUpdateAvailable?: boolean; updateInfo?: MacUpdateInfo } | null | undefined>
    on(event: 'error', listener: (error: unknown) => void): unknown
}

export interface MacFeedOptions {
    checker: UpdateChecker
    /** Where the running bundle is and whether it may be replaced. */
    placement: () => Promise<Placement>
    fetch: (url: string, init: { signal: AbortSignal }) => Promise<Response>
    run: Run
    /** app.getPath('temp')/episort-update: emptied before each download and after a failure. */
    workDirectory: string
    /** The swap script appends here (Episort's logs folder). */
    logFile: string
    arch: string
    pid: number
    /** Starts `/bin/sh` detached from Episort, so it outlives the quit. */
    spawnDetached: (file: string, args: string[]) => void
    quit: () => void
    log: (message: string) => void
}

/**
 * The UpdateFeed the Updater policy drives on macOS: same events as electron-updater (update-available,
 * download-progress, update-downloaded, error), plus update-manual when the bundle cannot be replaced.
 */
export class MacUpdateFeed implements UpdateFeed {
    private readonly events = new EventEmitter()
    private downloading: string | null = null
    private ready: { version: string; bundle: string; installed: string } | null = null
    private cleaned = false

    constructor(private readonly options: MacFeedOptions) {
        // electron-updater also emits its check failures; the rejected promise reports them.
        options.checker.on('error', () => {})
    }

    on(event: 'update-available' | 'update-downloaded' | 'download-progress' | 'error' | 'update-manual', listener: (value: FeedValue) => void): this {
        this.events.on(event, listener)
        return this
    }

    async checkForUpdates(): Promise<void> {
        if (!this.cleaned) {
            // Leftovers of an earlier launch (an interrupted download, a failed install).
            this.cleaned = true
            if (!this.downloading && !this.ready) await rm(this.options.workDirectory, { recursive: true, force: true }).catch(() => {})
        }
        const result = await this.options.checker.checkForUpdates()
        const info = result?.updateInfo
        if (!result?.isUpdateAvailable || !info || typeof info.version !== 'string') return
        const version = info.version
        if (this.downloading === version || this.ready?.version === version) return
        const where = await this.options.placement()
        if (where.kind === 'unsupported') return
        if (where.kind !== 'ok') {
            this.emit('update-manual', { version, action: where.kind })
            return
        }
        const archive = updateArchive(info, this.options.arch)
        if (!archive) throw new Error('UPDATE_FEED_INVALID')
        if (this.downloading) return
        this.downloading = version
        this.emit('update-available', { version })
        void this.fetchUpdate(archive, version, where.bundle).then(bundle => {
            this.ready = { version, bundle, installed: where.bundle }
            this.emit('update-downloaded', { version })
        }, async (error: unknown) => {
            await rm(this.options.workDirectory, { recursive: true, force: true }).catch(() => {})
            this.emit('error', error instanceof Error ? error : new Error('UPDATE_FAILED'))
        }).finally(() => { this.downloading = null })
    }

    /** Starts the swap script and quits; the script reopens Episort. */
    quitAndInstall(): void {
        const ready = this.ready
        if (!ready) return
        void (async () => {
            const script = path.join(this.options.workDirectory, 'install.sh')
            await writeFile(script, swapScript, { mode: 0o700 })
            await chmod(script, 0o700)
            await mkdir(path.dirname(this.options.logFile), { recursive: true })
            this.options.spawnDetached('/bin/sh', swapArguments(script, {
                pid: this.options.pid, current: ready.installed, next: ready.bundle, work: this.options.workDirectory, log: this.options.logFile,
            }))
            this.options.quit()
        })().catch(error => {
            this.ready = null
            this.options.log('install: ' + (error instanceof Error ? error.message : 'failed'))
            this.emit('error', error instanceof Error ? error : new Error('UPDATE_INSTALL_FAILED'))
        })
    }

    private async fetchUpdate(archive: UpdateArchive, version: string, installed: string): Promise<string> {
        const work = this.options.workDirectory
        await rm(work, { recursive: true, force: true })
        await mkdir(work, { recursive: true, mode: 0o700 })
        const zip = path.join(work, 'update.zip')
        await download(this.options.fetch, archive, zip, ({ total, ...value }) => this.emit('download-progress', total === null ? value : { ...value, total }))
        const extracted = path.join(work, 'extracted')
        await this.options.run('/usr/bin/ditto', ['-x', '-k', zip, extracted])
        await rm(zip, { force: true })
        const bundles = (await readdir(extracted)).filter(name => name.endsWith('.app'))
        if (bundles.length !== 1) throw new Error('UPDATE_BUNDLE_MISSING')
        const bundle = path.join(extracted, bundles[0]!)
        await verifyBundle(bundle, version, this.options.run)
        this.options.log(`downloaded ${version} for ${path.posix.basename(installed)}`)
        return bundle
    }

    private emit(event: string, value: FeedValue | { version: string; action: 'move' | 'download' }): void {
        this.events.emit(event, value)
    }
}
