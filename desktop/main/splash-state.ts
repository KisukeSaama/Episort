import type { DownloadProgress } from './updater.ts'

/** What the launch splash says. Texts live in desktop/splash/text.ts. */
export type SplashPhase = 'welcome' | 'checking' | 'downloading' | 'installing' | 'restarting'

/** Everything the splash page renders; sent whole on every change. */
export interface SplashView {
    phase: SplashPhase
    language: 'en' | 'fr'
    /** 0 to 100 while downloading; null when the progress is not known (indeterminate bar). */
    percent: number | null
    transferred: number | null
    total: number | null
    /** The running version, or the one being downloaded. */
    version: string | null
    /** The system asks for reduced motion: no breathing, no sway, no shimmer. */
    reducedMotion: boolean
}

export interface LaunchEffects {
    /** Shows the splash (creating it if needed) and renders the view. */
    splash(view: SplashView): void
    showMain(): void
    hideMain(): void
    /** Fades the splash out and closes it. */
    closeSplash(): void
}

export interface LaunchOptions {
    /** Packaged build without EPISORT_DISABLE_UPDATES. Otherwise the main window opens as soon as it is ready. */
    enabled: boolean
    /** An update check runs at launch (Windows, AppImage). */
    updates: boolean
    /** No settings existed: the installer just ran. The splash says welcome. */
    firstRun: boolean
    /** A link opened the app or the user started working: never hold the main window for an update. */
    hold: () => boolean
    language: () => 'en' | 'fr'
    reducedMotion: () => boolean
    version: string
    /** The splash appears only when the check is still running after this long. */
    revealDelay?: number
    /** Once shown, the splash stays at least this long, so it never flashes. */
    minVisible?: number
    /** The welcome stays at least this long. */
    welcomeTime?: number
    /** The main window opens after this long even when the check has not answered. */
    checkTimeout?: number
    /** A download without progress for this long releases the main window; it goes on in the background. */
    stallTimeout?: number
    /** Each step of the relaunch (installing, then restarting). */
    installStep?: number
    now?: () => number
    setTimer?: (callback: () => void, ms: number) => unknown
    clearTimer?: (timer: unknown) => void
}

/**
 * The launch sequence of the main window and the update splash. Offline and up-to-date launches open the main
 * window as soon as it is ready; the splash appears only for a slow check, a download, the first run or a relaunch.
 * It never blocks: a failed check or a stalled download opens the app.
 */
export class LaunchSequence {
    private phase: SplashPhase | null = null
    private shownAt: number | null = null
    private mainReady = false
    private opened = false
    private checkDone: boolean
    private timedOut = false
    private downloading = false
    private released = false
    /** A link asked for the app: no minimum splash time. */
    private immediate = false
    private progress: DownloadProgress | null = null
    private updateVersion: string | null = null
    private readonly started: number
    private readonly timers = new Set<unknown>()
    private stallTimer: unknown = null
    private retryTimer: unknown = null

    constructor(private readonly effects: LaunchEffects, private readonly options: LaunchOptions) {
        this.started = this.now()
        this.checkDone = !options.enabled || !options.updates
        if (!options.enabled) return
        if (options.firstRun) this.show('welcome')
        if (options.updates) {
            this.later(() => { if (!this.checkDone && !this.opened && !this.options.hold()) this.show(this.phase ?? 'checking') }, options.revealDelay ?? 400)
            this.later(() => { this.timedOut = true; this.tryOpen() }, options.checkTimeout ?? 3000)
        }
    }

    /** The main window would be shown: true once it is (or it opens at once). */
    get mainShown(): boolean { return this.opened }

    /** The splash holds the main window back (the second instance focuses the splash instead). */
    get holding(): boolean { return this.phase !== null && !this.opened }

    /** The main window is ready to show. */
    ready(): void {
        this.mainReady = true
        this.tryOpen()
    }

    /** The launch check ended. */
    checked(outcome: 'available' | 'none' | 'error'): void {
        this.checkDone = true
        if (outcome !== 'available') this.downloading = false
        this.tryOpen()
    }

    /** electron-updater started downloading a newer version. */
    available(version: string | null): void {
        if (!this.options.enabled || this.opened || this.options.hold()) return
        this.downloading = true
        this.updateVersion = version
        this.show('downloading')
        this.watchStall()
    }

    downloadProgress(value: DownloadProgress): void {
        this.progress = value
        if (this.phase !== 'downloading' || this.opened) return
        this.watchStall()
        this.render()
    }

    /** The download failed: open the app; the next periodic check tries again. */
    failed(): void {
        this.downloading = false
        this.checkDone = true
        this.tryOpen()
    }

    /** A link arrived: the user wants the app now. Stop holding the main window; the download goes on. */
    release(): void {
        this.released = true
        this.immediate = true
        this.downloading = false
        this.checkDone = true
        this.tryOpen()
    }

    /**
     * The update is about to relaunch (at launch or from the in-app button): the splash takes over from the main
     * window, says it is installing, then restarting. Resolves when the relaunch may start.
     */
    async beforeInstall(): Promise<void> {
        if (!this.options.enabled) return
        this.clearStall()
        this.progress = this.progress ? { ...this.progress, percent: 100 } : { percent: 100, transferred: null, total: null, bytesPerSecond: null }
        this.show('installing')
        if (this.opened) this.effects.hideMain()
        const step = this.options.installStep ?? 600
        await new Promise<void>(resolve => this.later(resolve, step))
        this.show('restarting')
        await new Promise<void>(resolve => this.later(resolve, Math.round(step * 2 / 3)))
    }

    /** The view the splash renders now (null when it is not shown). */
    view(): SplashView | null {
        if (!this.phase) return null
        const downloading = this.phase === 'downloading' || this.phase === 'installing' || this.phase === 'restarting'
        return {
            phase: this.phase,
            language: this.options.language(),
            percent: this.phase === 'downloading' ? (this.progress ? Math.round(this.progress.percent) : 0) : this.phase === 'installing' ? 100 : null,
            transferred: downloading ? this.progress?.transferred ?? null : null,
            total: downloading ? this.progress?.total ?? null : null,
            version: downloading && this.updateVersion ? this.updateVersion : this.options.version,
            reducedMotion: this.options.reducedMotion(),
        }
    }

    dispose(): void {
        for (const timer of this.timers) (this.options.clearTimer ?? clearTimeout)(timer as ReturnType<typeof setTimeout>)
        this.timers.clear()
    }

    private show(phase: SplashPhase): void {
        this.phase = phase
        if (this.shownAt === null) this.shownAt = this.now()
        this.render()
    }

    private render(): void {
        const view = this.view()
        if (view) this.effects.splash(view)
    }

    private tryOpen(): void {
        if (this.opened || !this.mainReady) return
        if (!this.options.enabled) { this.open(); return }
        if (this.downloading && !this.released && !this.options.hold()) return
        if (!this.checkDone && !this.timedOut) return
        if (this.phase === 'installing' || this.phase === 'restarting') return
        const now = this.now()
        const welcomeEnd = this.phase === 'welcome' ? this.started + (this.options.welcomeTime ?? 1400) : 0
        const visibleEnd = this.shownAt === null ? 0 : this.shownAt + (this.options.minVisible ?? 500)
        const wait = this.immediate ? 0 : Math.max(welcomeEnd, visibleEnd) - now
        if (wait > 0) {
            if (this.retryTimer === null) this.retryTimer = this.later(() => { this.retryTimer = null; this.tryOpen() }, wait)
            return
        }
        this.open()
    }

    private open(): void {
        this.opened = true
        this.clearStall()
        this.effects.showMain()
        if (this.phase) {
            this.phase = null
            this.effects.closeSplash()
        }
    }

    private watchStall(): void {
        this.clearStall()
        this.stallTimer = this.later(() => {
            this.stallTimer = null
            this.released = true
            this.tryOpen()
        }, this.options.stallTimeout ?? 20_000)
    }

    private clearStall(): void {
        if (this.stallTimer === null) return
        (this.options.clearTimer ?? clearTimeout)(this.stallTimer as ReturnType<typeof setTimeout>)
        this.timers.delete(this.stallTimer)
        this.stallTimer = null
    }

    private later(callback: () => void, ms: number): unknown {
        const timer: unknown = (this.options.setTimer ?? setTimeout)(() => { this.timers.delete(timer); callback() }, ms)
        this.timers.add(timer)
        return timer
    }

    private now(): number { return (this.options.now ?? Date.now)() }
}
