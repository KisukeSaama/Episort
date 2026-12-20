import { enableCompileCache } from 'node:module'
import {
    app, BrowserWindow, clipboard, dialog, ipcMain, Menu, MessageChannelMain, nativeTheme, net, protocol, screen, session, shell, utilityProcess,
} from 'electron'
import type { IpcMainEvent, IpcMainInvokeEvent, UtilityProcess, WebContents, WebFrameMain } from 'electron'
import path from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { Candidate, ConfirmAnswer, ConfirmKind, DesktopApi, PanelKind, Preferences, UpdateStatus } from '../shared/model.ts'
import { configDirectory, Settings } from '../persistence/settings.ts'
import type { HostInit } from './host.ts'
import { Endpoint, errorCodeOf } from './rpc.ts'
import { publicPreferences } from './preferences.ts'
import type { SettingsChange } from './preferences.ts'
import { chrome, dialogText, startupFailure } from './chrome.ts'
import { confirmBox, testResponse } from './confirm.ts'
import { PanelWindows } from './panels.ts'
import { aboutText } from '../panels/content.ts'
import type { Updater } from './updater.ts'
import { LaunchSequence } from './splash-state.ts'
import { prefersReducedMotion, SplashWindow } from './splash.ts'
import { testDialogAnswer, testSeamsEnabled } from './test-seams.ts'

const config = path.resolve(process.env.EPISORT_CONFIG_DIRECTORY || configDirectory())
const compileCache = path.join(config, 'electron', 'compile-cache')
// Later chunks (SFTP, legacy history) and the workspace host start faster from V8's code cache.
enableCompileCache?.(compileCache)

const scheme = 'episort-ui'
const rendererUrl = `${scheme}://app/index.html`
const here = path.dirname(fileURLToPath(import.meta.url))
const devUrl = app.isPackaged ? undefined : process.env.ELECTRON_RENDERER_URL
const updatesEnabled = app.isPackaged && process.env.EPISORT_DISABLE_UPDATES !== '1'
    && (process.platform === 'win32' || process.platform === 'darwin' || (process.platform === 'linux' && !!process.env.APPIMAGE))
/** The launch and update splash (desktop/main/splash.ts): release builds only, never in tests. */
const splashEnabled = app.isPackaged && process.env.EPISORT_DISABLE_UPDATES !== '1'

let mainWindow: BrowserWindow | null = null
let settings: Settings | null = null
let host: { process: UtilityProcess; endpoint: Endpoint; spawned: Promise<void> } | null = null
let hostBusy = false
let closeWhenIdle = false
let quitting = false
/** The host stopped too often and is not restarted: the renderer fails every host call with WORKSPACE_HOST_FAILED. */
let hostFailed = false
/** A link opened the app or the user started a scan, plan or run: a launch update must not relaunch on its own. */
let holdLaunchUpdate = false
let hostReady = false
let updater: Updater | null = null
let launch: LaunchSequence | null = null
let splash: SplashWindow | null = null
let panels: PanelWindows | null = null
/** Shows the main window once it is ready (set at ready-to-show); the launch sequence decides when. */
let revealMain: () => void = () => {}
const pendingLinks: string[] = []
const crashes: number[] = []

protocol.registerSchemesAsPrivileged([{ scheme, privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true } }])
// Keep Chromium caches distinct from the original application and launcher.
app.setPath('userData', path.join(config, 'electron'))
// No application menu: building the default one costs startup time and the window has its own controls.
Menu.setApplicationMenu(null)
void import('./menu.ts').then(menu => menu.installApplicationMenu({ config, language, main: () => mainWindow }))
// The theme always follows the operating system.
nativeTheme.themeSource = 'system'

function linkFrom(args: string[]): string | null {
    return args.find(arg => /^episort:/iu.test(arg)) ?? null
}

function language(): Preferences['language'] {
    return settings?.preferences().language ?? (app.getLocale().startsWith('fr') ? 'fr' : 'en')
}

/** Main-process events for the renderer (the host sends its own over the port). */
function send(name: string, value: unknown): void {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('episort:event', name, value)
}

/**
 * Development runs and the packaged smoke twin only (desktop/main/test-seams.ts): a release build has no
 * episortSmokeBuild mark in the package.json of its asar, so no environment variable turns these seams on.
 */
function appMetadata(): unknown {
    try { return JSON.parse(readFileSync(path.join(app.getAppPath(), 'package.json'), 'utf8')) } catch { return null }
}
const testSeams = testSeamsEnabled({ packaged: app.isPackaged, metadata: app.isPackaged ? appMetadata() : null })

/**
 * Test seams only: EPISORT_TEST_DIALOG_ANSWER=confirm|cancel answers every confirmation without showing it (a test
 * cannot press a native button), and each one asked is recorded for the test to read.
 */
const testDialogs: { kind: string; message: string }[] = []
if (testSeams) (globalThis as { episortTestDialogs?: typeof testDialogs }).episortTestDialogs = testDialogs

/** A confirmation as a native message box attached to the main window (a sheet on macOS), worded here from its kind. */
async function ask(kind: unknown, details: unknown): Promise<ConfirmAnswer> {
    const box = confirmBox(kind, details, language())
    if (!box) throw new Error('IPC_FORBIDDEN')
    const seam = testDialogAnswer(testSeams, process.env)
    const scripted = seam ? testResponse(box, seam) : null
    if (scripted !== null) {
        testDialogs.push({ kind: kind as ConfirmKind, message: box.message })
        return box.answers[scripted] ?? 'cancel'
    }
    const window = mainWindow
    if (!window || window.isDestroyed()) return 'cancel'
    const { answers: _answers, ...options } = box
    const { response } = await dialog.showMessageBox(window, options)
    return box.answers[response] ?? 'cancel'
}

function trustedFrame(sender: WebContents, frame: WebFrameMain | null): boolean {
    return !!frame && sender === mainWindow?.webContents && frame === sender.mainFrame
        && (frame.url === rendererUrl || (!!devUrl && new URL(frame.url).origin === new URL(devUrl).origin))
}

// Workspace host

function hostPreferences(): Preferences {
    return settings!.preferences()
}

const hostServices = {
    async updateSettings(change: SettingsChange, secret?: string): Promise<Preferences> {
        const allowed: SettingsChange = {}
        if (change.workspace === 'local' || change.workspace === 'sftp') allowed.workspace = change.workspace
        if ('lastLocalFolder' in change) allowed.lastLocalFolder = change.lastLocalFolder ?? null
        if ('remote' in change) allowed.remote = change.remote ?? null
        if (change.mode === 'series' || change.mode === 'movies') allowed.mode = change.mode
        await settings!.set({ ...allowed, ...(typeof secret === 'string' ? { secret: await settings!.protect(secret) } : {}) })
        return hostPreferences()
    },
    secret: () => settings!.secret(),
    async openDialog(kind: 'workspace' | 'folder' | 'folders' | 'files' | 'key', defaultPath?: string): Promise<string[]> {
        if (!mainWindow) return []
        const text = dialogText(language())
        const options: Electron.OpenDialogOptions = kind === 'files'
            ? { title: text.files, properties: ['openFile', 'multiSelections'], filters: [{ name: text.videos, extensions: ['avi', 'mp4', 'mkv'] }] }
            : kind === 'folders' ? { title: text.folders, properties: ['openDirectory', 'multiSelections'] }
            : kind === 'key' ? { properties: ['openFile'] }
            : { ...(kind === 'folder' ? { title: text.folder } : {}), properties: ['openDirectory'] }
        if (typeof defaultPath === 'string' && path.isAbsolute(defaultPath)) options.defaultPath = defaultPath
        const result = await dialog.showOpenDialog(mainWindow, options)
        return result.canceled ? [] : result.filePaths
    },
    trash: (file: string) => shell.trashItem(file),
    async reveal(file: string) { shell.showItemInFolder(file) },
    async openPath(file: string) { if (await shell.openPath(file)) throw new Error('FILE_UNAVAILABLE') },
    async copyText(value: string) { clipboard.writeText(String(value)) },
}

function startHost(): void {
    const child = utilityProcess.fork(path.join(here, 'host.js'), [], {
        serviceName: 'Episort workspace', stdio: 'inherit',
        env: { ...process.env, EPISORT_COMPILE_CACHE: compileCache },
    })
    const endpoint = new Endpoint(message => child.postMessage(message), {
        handlers: hostServices as unknown as Record<string, (...args: never[]) => unknown>,
        onEvent(name, value) {
            if (name === 'busy') busyChanged(value === true)
            else if (name === 'progress' && typeof value === 'number') {
                // The host reports progress for scans, plans and runs only: the user is at work.
                if (value !== -1) holdLaunchUpdate = true
                mainWindow?.setProgressBar(value)
            }
            else if (name === 'log') console.warn('[workspace]', String(value))
        },
        toCode: error => errorCodeOf(error),
    })
    const spawned = new Promise<void>(resolve => child.once('spawn', () => resolve()))
    const current = { process: child, endpoint, spawned }
    host = current
    child.on('message', message => endpoint.receive(message))
    child.once('exit', code => {
        endpoint.close('WORKSPACE_HOST_RESTARTED')
        if (host !== current) return
        host = null
        busyChanged(false)
        if (quitting) return
        console.warn('[workspace] host exited', code)
        const now = Date.now()
        crashes.push(now)
        while (crashes.length && now - crashes[0]! > 60_000) crashes.shift()
        mainWindow?.webContents.send('episort:host-lost')
        if (crashes.length > 3) {
            // Restarting in a loop would hide the problem: tell the renderer, which shows a stable error.
            hostFailed = true
            mainWindow?.webContents.send('episort:host-failed')
            send('workspace-change', 'WORKSPACE_HOST_FAILED')
            return
        }
        startHost()
        // Navigation is refused, so the main frame is still our page whenever its address is: give it the new port.
        // (A refused navigation, such as a file dropped on the window, must never leave the renderer without a host.)
        const frame = mainWindow?.webContents.mainFrame
        if (mainWindow && frame && trustedFrame(mainWindow.webContents, frame)) connectRenderer(frame)
        send('workspace-change', 'WORKSPACE_HOST_RESTARTED')
    })
    const init: HostInit = {
        config, preferences: hostPreferences(),
        janusResource: app.isPackaged ? path.join(process.resourcesPath, 'janus-client.properties') : path.join(app.getAppPath(), 'assets/janus-client.properties'),
        envFile: app.isPackaged ? '' : path.join(app.getAppPath(), '.env'),
        serialScan: process.env.EPISORT_SERIAL_SCAN === '1',
    }
    hostReady = false
    void spawned.then(() => endpoint.call('init', init)).then(() => {
        if (host !== current) return
        hostReady = true
        flushLinks()
    }, error => console.warn('[workspace] init', errorCodeOf(error)))
}

function flushLinks(): void {
    const current = host
    if (!current) return
    for (const link of pendingLinks.splice(0)) void current.endpoint.call('link', link).catch(() => {})
}

/** The latest link wins. One received before the host is initialized waits and is flushed after init. */
function deliverLink(link: string): void {
    pendingLinks.splice(0, pendingLinks.length, link)
    holdLaunchUpdate = true
    if (hostReady) flushLinks()
}

/** Gives the main frame of our window a direct channel to the workspace host. Other frames get nothing. */
function connectRenderer(frame: WebFrameMain): void {
    const current = host
    if (!current) {
        // A page loaded after the host gave up learns it at once instead of waiting.
        if (hostFailed) frame.send('episort:host-failed')
        return
    }
    const { port1, port2 } = new MessageChannelMain()
    void current.spawned.then(() => {
        current.process.postMessage({ kind: 'event', name: 'renderer', value: null }, [port1])
        // The page may have gone in the meantime; a new one asks for its own port.
        try { frame.postMessage('episort:port', null, [port2]) } catch { port2.close() }
    })
}

function busyChanged(value: boolean): void {
    hostBusy = value
    if (value) return
    mainWindow?.setProgressBar(-1)
    updater?.idle()
    if (closeWhenIdle) mainWindow?.close()
}

// Main-process IPC (preferences, external links, window, updates)

type MainKey = 'preferences' | 'appearance' | 'openTmdb' | 'quit' | 'updateStatus' | 'installUpdate' | 'confirm' | 'openWindow'

function bind<Key extends MainKey>(key: Key, handler: (...args: unknown[]) => ReturnType<DesktopApi[Key]>): void {
    ipcMain.handle('episort:' + key, async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
        if (!trustedFrame(event.sender, event.senderFrame)) throw new Error('IPC_FORBIDDEN')
        try { return await handler(...args) } catch (error) {
            const code = errorCodeOf(error)
            if (code === 'OPERATION_FAILED') console.warn('[main]', key, error)
            throw new Error(code)
        }
    })
}

function installIpc(): void {
    ipcMain.on('episort:connect', (event: IpcMainEvent) => {
        if (trustedFrame(event.sender, event.senderFrame)) connectRenderer(event.senderFrame!)
    })
    bind('preferences', async () => publicPreferences(settings!.preferences()))
    bind('appearance', async next => {
        if (next !== 'en' && next !== 'fr') throw new Error('PREFERENCES_INVALID')
        await settings!.set({ language: next })
        if (process.platform === 'darwin') aboutPanel()
        void host?.endpoint.call('preferences', hostPreferences()).catch(() => {})
        return publicPreferences(settings!.preferences())
    })
    bind('openTmdb', async (kind, id) => {
        if (!Number.isSafeInteger(id) || (id as number) < 1 || !['series', 'movie'].includes(kind as string)) throw new Error('TMDB_ID_INVALID')
        await shell.openExternal(`https://www.themoviedb.org/${(kind as Candidate['kind']) === 'series' ? 'tv' : 'movie'}/${id as number}`)
    })
    bind('quit', async () => { mainWindow?.close() })
    bind('confirm', async (kind, details) => ask(kind, details))
    bind('openWindow', async kind => {
        if (kind !== 'about' && kind !== 'shortcuts') throw new Error('IPC_FORBIDDEN')
        panels?.open(kind as PanelKind)
    })
    bind('updateStatus', async (): Promise<UpdateStatus> => updater?.status ?? { status: 'none', version: null })
    bind('installUpdate', async () => { updater?.install() })
}

function registerProtocol(): void {
    if (process.env.EPISORT_SKIP_PROTOCOL_REGISTRATION === '1') return
    if (!app.isPackaged && !process.env.EPISORT_REGISTER_PROTOCOL) return
    if (process.platform !== 'win32') return
    // Current user only (HKCU). Re-registering at each launch keeps the path right after an update.
    if (app.isPackaged) app.setAsDefaultProtocolClient('episort')
    else app.setAsDefaultProtocolClient('episort', process.execPath, [path.resolve(process.argv[1] ?? '.')])
}

/** The macOS feed: our own download, checks and bundle swap behind the same events as electron-updater. */
async function macUpdateFeed(checker: unknown): Promise<unknown> {
    const [{ MacUpdateFeed, placement }, { execFile, spawn }, { promisify }] = await Promise.all([
        import('./mac-update.ts'), import('node:child_process'), import('node:util'),
    ])
    const run = promisify(execFile)
    return new MacUpdateFeed({
        checker: checker as ConstructorParameters<typeof MacUpdateFeed>[0]['checker'],
        placement: () => placement(process.execPath),
        fetch: (url, init) => net.fetch(url, init),
        run: async (file, args) => ({ stdout: (await run(file, [...args], { encoding: 'utf8', timeout: 120_000 })).stdout }),
        workDirectory: path.join(app.getPath('temp'), 'episort-update'),
        logFile: path.join(app.getPath('logs'), 'update.log'),
        arch: process.arch, pid: process.pid,
        spawnDetached: (file, args) => spawn(file, args, { detached: true, stdio: 'ignore' }).unref(),
        quit: () => app.quit(),
        log: message => console.warn('[update]', message),
    })
}

async function startUpdates(): Promise<void> {
    if (!updatesEnabled) return
    try {
        const [{ default: updates }, { Updater: Policy }] = await Promise.all([import('electron-updater'), import('./updater.ts')])
        const feed = updates.autoUpdater
        feed.logger = { info() {}, warn() {}, debug() {}, error: (message: unknown) => console.warn('[update]', String(message)) }
        // macOS: Squirrel.Mac refuses unsigned updates, so electron-updater only checks and Episort installs (mac-update.ts).
        const mac = process.platform === 'darwin'
        feed.autoDownload = !mac
        feed.autoInstallOnAppQuit = !mac
        const source = mac ? await macUpdateFeed(feed) : feed
        updater = new Policy(source as unknown as ConstructorParameters<typeof Policy>[0], {
            busy: () => hostBusy, log: message => console.warn('[update]', message),
            // Once the app is open, a launch update waits for the relaunch button instead of closing the app under the user.
            holdLaunchInstall: () => holdLaunchUpdate || !!launch?.mainShown,
            notify: (status: UpdateStatus) => {
                send('update', status)
                if (status.status === 'downloading') launch?.available(status.version)
                else if (status.status === 'none') launch?.failed()
            },
            checked: outcome => {
                if (outcome === 'error') console.warn('[update] could not check for updates')
                launch?.checked(outcome)
            },
            progress: value => launch?.downloadProgress(value),
            ...(launch ? { beforeInstall: () => launch!.beforeInstall() } : {}),
            // Windows: the installer shows its small branded progress window between the splash and the relaunch.
            silentInstall: process.platform !== 'win32',
        })
        await updater.start()
    } catch (error) { console.warn('[update] unavailable', errorCodeOf(error)) }
}

function createWindow(): BrowserWindow {
    const saved = settings!.window()
    const visible = saved && screen.getAllDisplays().some(({ workArea }) => (
        saved.x < workArea.x + workArea.width - 80 && saved.x + saved.width > workArea.x + 80
        && saved.y < workArea.y + workArea.height - 60 && saved.y + saved.height > workArea.y + 60
    ))
    const colors = chrome(nativeTheme.shouldUseDarkColors)
    const window = new BrowserWindow({
        width: 1280, height: 800, minWidth: 720, minHeight: 520, ...(visible && saved ? { x: saved.x, y: saved.y, width: saved.width, height: saved.height } : {}),
        show: false, fullscreenable: false, autoHideMenuBar: true, backgroundColor: colors.canvas,
        titleBarStyle: 'hidden', titleBarOverlay: colors.overlay,
        webPreferences: {
            preload: path.resolve(here, '../preload/index.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false,
            additionalArguments: [`--episort-theme=${colors.theme}`],
        },
    })
    window.removeMenu()
    const recolor = () => {
        const next = chrome(nativeTheme.shouldUseDarkColors)
        window.setBackgroundColor(next.canvas)
        window.setTitleBarOverlay(next.overlay)
    }
    nativeTheme.on('updated', recolor)
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('will-navigate', event => event.preventDefault())
    window.webContents.on('will-attach-webview', event => event.preventDefault())
    window.on('focus', () => updater?.focused())
    window.once('ready-to-show', () => {
        revealMain = () => {
            if (window.isDestroyed() || window.isVisible()) return
            if (saved?.maximized) window.maximize()
            window.show()
        }
        if (launch) launch.ready()
        else revealMain()
    })
    let closing = false
    let asking = false
    window.on('close', event => {
        if (closing) return
        event.preventDefault()
        if (hostBusy) {
            // Never leave a run half done, and never ignore the request silently: explain and close at the end.
            if (closeWhenIdle || asking) return
            asking = true
            void ask('close-during-sort', null).then(answer => {
                closeWhenIdle = answer === 'confirm'
                if (closeWhenIdle && !hostBusy) window.close()
            }, () => {}).finally(() => { asking = false })
            return
        }
        closing = true
        panels?.close()
        const bounds = { ...window.getNormalBounds(), maximized: window.isMaximized() }
        void settings!.set({ window: bounds }).catch(() => {}).finally(() => window.destroy())
    })
    window.on('closed', () => { mainWindow = null; nativeTheme.off('updated', recolor) })
    return window
}

/** Measured open times of the About and shortcuts windows, read by the smoke test (test seams only). */
const testPanels: { kind: PanelKind; milliseconds: number }[] = []
if (testSeams) (globalThis as { episortTestPanels?: typeof testPanels }).episortTestPanels = testPanels

/** macOS: the system About panel, with the TMDB attribution and the licence line of the About window. */
function aboutPanel(): void {
    const text = aboutText(language(), app.getVersion())
    app.setAboutPanelOptions({
        applicationName: 'Episort', applicationVersion: app.getVersion(), version: '', credits: `${text.tmdb}\n${text.license}`,
        ...(app.isPackaged ? {} : { iconPath: path.join(app.getAppPath(), 'assets/branding/episort-logo.png') }),
    })
}

/** The launch sequence: the main window waits for a slow update check, a download or the first-run welcome. */
function createLaunch(firstRun: boolean): LaunchSequence {
    const page = devUrl ? new URL('splash.html', devUrl).href : `${scheme}://app/splash.html`
    const current = new SplashWindow(page, () => mainWindow?.getBounds() ?? settings?.window() ?? null, () => {
        // Closing the splash before the app opened closes Episort, as it would close any window.
        if (!launch?.mainShown) app.quit()
    })
    splash = current
    return new LaunchSequence({
        splash: view => current.show(view),
        showMain: () => revealMain(),
        hideMain: () => mainWindow?.hide(),
        closeSplash: () => current.close(),
    }, {
        enabled: splashEnabled, updates: updatesEnabled, firstRun, hold: () => holdLaunchUpdate,
        language, reducedMotion: prefersReducedMotion, version: app.getVersion(),
    })
}

async function start(): Promise<void> {
    // No settings yet: the installer just ran (it starts the app when done). The splash says welcome, once.
    const welcomed = path.join(config, 'electron', 'welcomed')
    const firstRun = splashEnabled && ![path.join(config, 'desktop-settings.json'), path.join(config, 'settings.properties'), welcomed].some(file => existsSync(file))
    if (firstRun) void mkdir(path.dirname(welcomed), { recursive: true }).then(() => writeFile(welcomed, '')).catch(() => {})
    settings = await Settings.load(config)
    installIpc()
    startHost()
    const rendererDir = path.resolve(here, '../renderer')
    protocol.handle(scheme, async request => {
        const url = new URL(request.url)
        if (url.host !== 'app' || request.method !== 'GET' || !/^\/(?:index\.html|splash\.html|about\.html|shortcuts\.html|assets\/[\w.-]+)$/u.test(url.pathname)) return new Response(null, { status: 404 })
        const response = await net.fetch(pathToFileURL(path.join(rendererDir, url.pathname.slice(1))).href)
        const headers = new Headers(response.headers)
        headers.set('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://image.tmdb.org; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
        return new Response(response.body, { status: response.status, headers })
    })
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    session.defaultSession.setPermissionCheckHandler(() => false)
    const startupLink = linkFrom(process.argv)
    if (startupLink) {
        pendingLinks.push(startupLink)
        // Relaunching would lose the link (the update restarts without arguments).
        holdLaunchUpdate = true
    }
    if (splashEnabled) launch = createLaunch(firstRun)
    mainWindow = createWindow()
    panels = new PanelWindows({
        base: devUrl ?? `${scheme}://app/`, preload: path.resolve(here, '../preload/panel.cjs'), parent: () => mainWindow, language, logs: config,
        onShown: (kind, milliseconds) => { if (testSeams) testPanels.push({ kind, milliseconds: Math.round(milliseconds) }) },
    })
    if (process.platform === 'darwin') aboutPanel()
    registerProtocol()
    if (hostReady) flushLinks()
    // With the splash, the launch check runs while the main window loads; it decides when the window shows.
    if (launch) void startUpdates()
    await mainWindow.loadURL(devUrl ?? rendererUrl)
    if (!launch) void startUpdates()
}

if (!app.requestSingleInstanceLock()) {
    app.quit()
} else {
    app.on('second-instance', (_event, args) => {
        const link = linkFrom(args)
        // The splash holds the main window back: a link opens the app now, a plain launch brings the splash forward.
        if (launch?.holding) {
            if (link) { deliverLink(link); launch.release() } else splash?.focus()
            return
        }
        if (mainWindow?.isMinimized()) mainWindow.restore()
        mainWindow?.focus()
        if (link) deliverLink(link)
    })
    app.on('open-url', (event, link) => {
        event.preventDefault()
        deliverLink(link)
    })
    app.on('window-all-closed', () => app.quit())
    app.on('before-quit', () => {
        quitting = true
        updater?.stop()
        void host?.endpoint.call('shutdown').catch(() => {})
    })
    void app.whenReady().then(start).catch(error => {
        console.error('[main] startup failed', error)
        dialog.showErrorBox('Episort', startupFailure(language()))
        app.quit()
    })
}
