import { app, BrowserWindow, ipcMain, nativeTheme, shell } from 'electron'
import type { IpcMainInvokeEvent } from 'electron'
import type { PanelKind } from '../shared/model.ts'
import type { Language } from '../shared/commands.ts'
import { externalLinks } from '../shared/commands.ts'
import { chrome } from './chrome.ts'

/** Sizes of the two small windows. About is fixed; the shortcuts list can be resized and left open beside the app. */
export const panelSizes = {
    about: { width: 420, height: 520, resizable: false },
    shortcuts: { width: 460, height: 620, resizable: true, minWidth: 360, minHeight: 320 },
} as const

/** The only places the About window opens, decided here: the page names a target, never an address. */
const targets = { notes: externalLinks['help.notes'], tmdb: 'https://www.themoviedb.org/' } as const

export interface PanelOptions {
    /** episort-ui://app/ (or the development server): the pages are about.html and shortcuts.html below it. */
    base: string
    /** The built panel preload (dist/preload/panel.cjs). */
    preload: string
    parent: () => BrowserWindow | null
    language: () => Language
    /** The folder of the settings and logs, for "Open the logs folder". */
    logs: string
    /** Measures for the smoke test and the profile: when a window was asked for and when it first showed. */
    onShown?: (kind: PanelKind, milliseconds: number) => void
}

/**
 * The About window (Windows and Linux; macOS shows the system About panel) and the keyboard shortcuts window: small
 * child windows of the main one, one of each at most, built like the splash (sandbox, context isolation, CSP of the
 * episort-ui protocol) with a preload that only forwards the About links. They follow the OS theme live and never
 * flash white: the canvas colour is painted before the page, and a window shows only once it has painted.
 */
export class PanelWindows {
    private readonly windows = new Map<PanelKind, BrowserWindow>()

    constructor(private readonly options: PanelOptions) {
        ipcMain.handle('episort-panel:open', (event: IpcMainInvokeEvent, target: unknown) => {
            const about = this.windows.get('about')
            if (!about || about.isDestroyed() || event.sender !== about.webContents || event.senderFrame !== about.webContents.mainFrame) throw new Error('IPC_FORBIDDEN')
            if (target === 'logs') return void shell.openPath(this.options.logs)
            if (target === 'notes' || target === 'tmdb') return shell.openExternal(targets[target])
            throw new Error('IPC_FORBIDDEN')
        })
    }

    /** Whether the window of this kind is open (for tests). */
    isOpen(kind: PanelKind): boolean {
        const window = this.windows.get(kind)
        return !!window && !window.isDestroyed()
    }

    open(kind: PanelKind): void {
        if (kind === 'about' && process.platform === 'darwin') { app.showAboutPanel(); return }
        const existing = this.windows.get(kind)
        if (existing && !existing.isDestroyed()) {
            if (existing.isMinimized()) existing.restore()
            existing.show()
            existing.focus()
            return
        }
        this.create(kind)
    }

    close(): void {
        for (const window of this.windows.values()) if (!window.isDestroyed()) window.close()
    }

    private create(kind: PanelKind): void {
        const asked = performance.now()
        const parent = this.options.parent()
        const colors = chrome(nativeTheme.shouldUseDarkColors)
        const language = this.options.language()
        const size = panelSizes[kind]
        const title = kind === 'about' ? (language === 'fr' ? 'À propos d’Episort' : 'About Episort') : (language === 'fr' ? 'Raccourcis clavier' : 'Keyboard shortcuts')
        // Centred on the main window, kept inside its display by the system.
        const bounds = parent?.getBounds()
        const position = bounds ? { x: Math.round(bounds.x + (bounds.width - size.width) / 2), y: Math.round(bounds.y + Math.max(0, (bounds.height - size.height) / 2)) } : {}
        const window = new BrowserWindow({
            width: size.width, height: size.height, ...position,
            ...(size.resizable ? { minWidth: size.minWidth, minHeight: size.minHeight } : {}),
            ...(parent && !parent.isDestroyed() ? { parent } : {}), modal: false,
            show: false, resizable: size.resizable, maximizable: false, minimizable: kind === 'shortcuts', fullscreenable: false,
            skipTaskbar: true, title, backgroundColor: colors.canvas, autoHideMenuBar: true,
            titleBarStyle: 'hidden', titleBarOverlay: { ...colors.overlay },
            webPreferences: {
                ...(kind === 'about' ? { preload: this.options.preload } : {}),
                sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false,
            },
        })
        this.windows.set(kind, window)
        window.removeMenu()
        window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
        window.webContents.on('will-navigate', event => event.preventDefault())
        window.webContents.on('will-attach-webview', event => event.preventDefault())
        // Escape closes, as it closes any small window of the system.
        window.webContents.on('before-input-event', (event, input) => {
            if (input.type === 'keyDown' && input.key === 'Escape' && !input.control && !input.alt && !input.meta && !input.shift) {
                event.preventDefault()
                window.close()
            }
        })
        const recolor = () => {
            if (window.isDestroyed()) return
            const next = chrome(nativeTheme.shouldUseDarkColors)
            window.setBackgroundColor(next.canvas)
            window.setTitleBarOverlay(next.overlay)
        }
        nativeTheme.on('updated', recolor)
        window.on('closed', () => {
            nativeTheme.off('updated', recolor)
            if (this.windows.get(kind) === window) this.windows.delete(kind)
            // Back to the app, where the user was.
            const main = this.options.parent()
            if (main && !main.isDestroyed() && main.isVisible()) main.focus()
        })
        window.once('ready-to-show', () => {
            if (window.isDestroyed()) return
            window.show()
            this.options.onShown?.(kind, performance.now() - asked)
        })
        const view = encodeURIComponent(JSON.stringify({ language, version: app.getVersion() }))
        void window.loadURL(`${new URL(`${kind}.html`, this.options.base).href}#${view}`).catch(() => {})
    }
}
