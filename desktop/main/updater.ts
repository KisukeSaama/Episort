import type { UpdateStatus } from '../shared/model.ts'

/**
 * What electron-updater reports with its events: a version, or download progress (percent from 0 to 100, bytes).
 * action comes with update-manual (macOS feed, desktop/main/mac-update.ts): the bundle cannot be replaced in place.
 */
export type FeedValue = { version?: string; percent?: number; transferred?: number; total?: number; bytesPerSecond?: number; action?: 'move' | 'download' } | Error

/** The part of electron-updater's autoUpdater the policy uses, so it can be tested without a release feed. */
export interface UpdateFeed {
    checkForUpdates(): Promise<unknown>
    quitAndInstall(isSilent: boolean, isForceRunAfter: boolean): void
    /** update-manual: a newer version exists but must be installed by the user (macOS only). */
    on(event: 'update-available' | 'update-downloaded' | 'download-progress' | 'error' | 'update-manual', listener: (value: FeedValue) => void): unknown
}

/** Download progress as the launch splash shows it. */
export interface DownloadProgress { percent: number; transferred: number | null; total: number | null; bytesPerSecond: number | null }

export interface UpdatePolicy {
    /** File operations are running: never install now. */
    busy(): boolean
    notify(status: UpdateStatus): void
    log(message: string): void
    now?: () => number
    /** Between periodic checks. */
    interval?: number
    /** An update downloaded this soon after launch installs at once, before the user started working. */
    startupWindow?: number
    /** How long the first check may take before startup goes on without it. */
    startupTimeout?: number
    /**
     * True when an update downloaded at launch must not relaunch on its own: a link opened the app, or the user
     * already started a scan. It then waits for the relaunch button like a later update.
     */
    holdLaunchInstall?: () => boolean
    /** The launch check ended: an update is downloading, none is available, or the check failed. */
    checked?: (outcome: 'available' | 'none' | 'error') => void
    progress?: (value: DownloadProgress) => void
    /** Runs before the relaunch (the splash says it is installing); the relaunch waits for it. */
    beforeInstall?: () => Promise<void>
    /** False shows the installer's own progress window during the relaunch (Windows). Default true. */
    silentInstall?: boolean
}

/**
 * Discord-style updates: a quick check at launch that installs right away, then periodic checks while running
 * that offer a restart. Installation always waits for file operations to end.
 */
export class Updater {
    private current: UpdateStatus = { status: 'none', version: null }
    private lastCheck = 0
    private readonly started: number
    private deferred = false
    private timer: ReturnType<typeof setInterval> | null = null
    private checking: Promise<boolean> | null = null

    constructor(private readonly feed: UpdateFeed, private readonly policy: UpdatePolicy) {
        this.started = this.now()
        feed.on('update-available', value => this.set({ status: 'downloading', version: versionOf(value) }))
        feed.on('update-downloaded', value => {
            this.set({ status: 'ready', version: versionOf(value) ?? this.current.version })
            if (this.now() - this.started <= (policy.startupWindow ?? 60_000) && !policy.holdLaunchInstall?.()) this.install()
        })
        feed.on('download-progress', value => {
            const progress = downloadProgress(value)
            if (progress) this.policy.progress?.(progress)
        })
        feed.on('update-manual', value => {
            if (this.current.status === 'none' || this.current.status === 'manual') {
                this.set({ status: 'manual', version: versionOf(value), action: !(value instanceof Error) && value.action === 'move' ? 'move' : 'download' })
            }
        })
        feed.on('error', error => {
            this.policy.log('update: ' + (error instanceof Error ? error.message : 'failed'))
            // A failed download is not in progress any more; a downloaded update stays ready.
            if (this.current.status === 'downloading') this.set({ status: 'none', version: null })
        })
    }

    get status(): UpdateStatus { return this.current }

    /** Starts the launch check without ever holding the window back longer than startupTimeout. */
    async start(): Promise<void> {
        const first = this.check().then(failed => {
            this.policy.checked?.(failed ? 'error' : this.current.status === 'none' ? 'none' : 'available')
        })
        const interval = this.policy.interval ?? 4 * 60 * 60_000
        this.timer = setInterval(() => void this.check(), interval)
        this.timer.unref?.()
        await Promise.race([first, new Promise(resolve => setTimeout(resolve, this.policy.startupTimeout ?? 3000).unref?.())])
    }

    /** Window focus: check again when the last check is older than the interval. */
    focused(): void {
        if (this.now() - this.lastCheck >= (this.policy.interval ?? 4 * 60 * 60_000)) void this.check()
    }

    /** Relaunches into the downloaded version, or as soon as running file operations end. */
    install(): void {
        if (this.current.status !== 'ready') return
        if (this.policy.busy()) { this.deferred = true; return }
        this.deferred = false
        this.stop()
        const relaunch = () => this.feed.quitAndInstall(this.policy.silentInstall ?? true, true)
        const prepared = this.policy.beforeInstall?.()
        if (prepared) void prepared.catch(() => {}).then(relaunch)
        else relaunch()
    }

    /** File operations ended. */
    idle(): void {
        if (this.deferred) this.install()
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer)
        this.timer = null
    }

    /** Resolves true when the check failed. */
    private check(): Promise<boolean> {
        if (this.checking || this.current.status === 'ready') return this.checking ?? Promise.resolve(false)
        this.lastCheck = this.now()
        this.checking = this.feed.checkForUpdates().then(() => false, error => {
            this.policy.log('update check: ' + (error instanceof Error ? error.message : 'failed'))
            return true
        }).finally(() => { this.checking = null })
        return this.checking
    }

    private set(status: UpdateStatus): void {
        this.current = status
        this.policy.notify(status)
    }

    private now(): number { return (this.policy.now ?? Date.now)() }
}

/** Maps electron-updater's download-progress event; anything malformed is dropped. */
export function downloadProgress(value: FeedValue): DownloadProgress | null {
    if (value instanceof Error || !value || typeof value.percent !== 'number' || !Number.isFinite(value.percent)) return null
    const bytes = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null
    return { percent: Math.min(100, Math.max(0, value.percent)), transferred: bytes(value.transferred), total: bytes(value.total), bytesPerSecond: bytes(value.bytesPerSecond) }
}

function versionOf(value: FeedValue): string | null {
    return !(value instanceof Error) && typeof value?.version === 'string' ? value.version : null
}
