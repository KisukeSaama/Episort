import { BrowserWindow, nativeTheme, screen, systemPreferences } from 'electron'
import type { Rectangle } from 'electron'
import { chrome } from './chrome.ts'
import type { SplashView } from './splash-state.ts'

/** The splash window: 360 × 420 at the centre of the display the main window opens on. */
export const splashSize = { width: 360, height: 420 } as const

/** How long the page's closing fade lasts before the window closes (desktop/splash/splash.css, --splash-exit). */
const exitFade = 180

export function prefersReducedMotion(): boolean {
    try {
        return systemPreferences.getAnimationSettings().prefersReducedMotion
    } catch {
        return false
    }
}

/**
 * The launch and update splash: its own small page (desktop/renderer/splash.html) without preload, IPC or Node. Main
 * pushes each view by dispatching an event in the page; the page has nothing to send back.
 */
export class SplashWindow {
    private window: BrowserWindow | null = null
    private loaded: Promise<void> | null = null
    private pending: SplashView | null = null
    private closing = false

    /**
     * @param url the splash page (episort-ui://app/splash.html)
     * @param near where the main window opens, to centre the splash on the same display
     * @param closedByUser the user closed the splash (Alt+F4, taskbar) before the app opened
     */
    constructor(private readonly url: string, private readonly near: () => Rectangle | null, private readonly closedByUser: () => void) {}

    get visible(): boolean { return !!this.window && !this.window.isDestroyed() && this.window.isVisible() }

    show(view: SplashView): void {
        this.pending = view
        if (!this.window || this.window.isDestroyed()) this.create(view)
        else if (!this.closing) void this.loaded?.then(() => this.push())
        // A download keeps the splash for a while: give it a taskbar button with the download progress.
        if (this.window && !this.window.isDestroyed()) {
            const long = view.phase === 'downloading' || view.phase === 'installing' || view.phase === 'restarting'
            this.window.setSkipTaskbar(!long)
            this.window.setProgressBar(view.phase === 'downloading' && view.percent !== null ? view.percent / 100 : view.phase === 'restarting' ? 2 : -1,
                { mode: view.phase === 'restarting' ? 'indeterminate' : 'normal' })
        }
    }

    focus(): boolean {
        if (!this.visible) return false
        this.window!.focus()
        return true
    }

    /** Fades out, then closes. */
    close(): void {
        const window = this.window
        if (!window || window.isDestroyed() || this.closing) return
        this.closing = true
        if (!window.isVisible()) { window.destroy(); return }
        void window.webContents.executeJavaScript(`window.dispatchEvent(new Event('episort-splash-exit'))`, false).catch(() => {})
        setTimeout(() => { if (!window.isDestroyed()) window.destroy() }, exitFade)
    }

    private create(view: SplashView): void {
        const colors = chrome(nativeTheme.shouldUseDarkColors)
        const area = screen.getDisplayMatching(this.near() ?? screen.getPrimaryDisplay().workArea).workArea
        const window = new BrowserWindow({
            ...splashSize,
            x: Math.round(area.x + (area.width - splashSize.width) / 2), y: Math.round(area.y + (area.height - splashSize.height) / 2),
            show: false, frame: false, roundedCorners: true, resizable: false, maximizable: false, minimizable: true, fullscreenable: false,
            skipTaskbar: true, title: 'Episort', backgroundColor: colors.canvas, autoHideMenuBar: true,
            webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false, backgroundThrottling: false },
        })
        this.window = window
        this.closing = false
        window.removeMenu()
        window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
        window.webContents.on('will-navigate', event => event.preventDefault())
        window.webContents.on('will-attach-webview', event => event.preventDefault())
        window.on('closed', () => {
            const byUser = !this.closing
            if (this.window === window) this.window = null
            if (byUser) this.closedByUser()
        })
        // The first view travels in the address so the first paint already says the right thing.
        this.loaded = window.loadURL(`${this.url}#${encodeURIComponent(JSON.stringify(view))}`).then(() => this.push(), () => {})
        window.once('ready-to-show', () => {
            if (!window.isDestroyed() && !this.closing) window.show()
        })
    }

    private push(): void {
        const window = this.window
        if (!window || window.isDestroyed() || !this.pending) return
        const detail = JSON.stringify(this.pending)
        void window.webContents.executeJavaScript(`window.dispatchEvent(new CustomEvent('episort-splash', { detail: ${detail} }))`, false).catch(() => {})
    }
}
