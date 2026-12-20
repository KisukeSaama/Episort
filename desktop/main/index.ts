import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeTheme, net, protocol, screen, session, shell } from 'electron'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseEnv } from 'node:util'
import { parseLaunchRequest } from '../shared/launch.ts'
import type { Candidate, DesktopApi, Order, RemoteProfile, RunEntry, WorkspaceState } from '../shared/model.ts'
import { localFileSystem, Workspace, joinRelative } from '../filesystem/workspace.ts'
import { completedSources } from '../domain/run-inventory.ts'
import type { FileSystem } from '../filesystem/workspace.ts'
import { scanWorkspace } from '../domain/scan.ts'
import type { ScanSource } from '../domain/scan.ts'
import { parseFilename, videoExtension } from '../domain/filename.ts'
import { configDirectory, javaProperties, Settings } from '../persistence/settings.ts'
import { Journal } from '../persistence/journal.ts'
import { TmdbClient } from '../tmdb/client.ts'
import { matchInventory } from '../tmdb/batch.ts'
import { Workflow } from './workflow.ts'

const scheme = 'episort-ui'
const rendererUrl = `${scheme}://app/index.html`
const here = path.dirname(fileURLToPath(import.meta.url))
const config = path.resolve(process.env.EPISORT_CONFIG_DIRECTORY || configDirectory())
const devUrl = app.isPackaged ? undefined : process.env.ELECTRON_RENDERER_URL
let mainWindow: BrowserWindow | null = null
let active: Workspace | null = null
let remoteFileSystem: FileSystem | null = null
let remoteScope = ''
let selected = ''
let selectedFiles: string[] = []
let selectedInputs: ScanSource[] = []
let changing = false
let connecting = false
let scan: AbortController | null = null
let startupLink = linkFrom(process.argv)
let linkRevision = 0
let workspaceNotice: string | null = null
const chosenKeys = new Set<string>()
const workflow = new Workflow()

protocol.registerSchemesAsPrivileged([{ scheme, privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true } }])
// Keep Chromium caches distinct from the original application and launcher.
app.setPath('userData', path.join(config, 'electron'))

function linkFrom(args: string[]): string | null {
    return args.find(arg => /^episort:/iu.test(arg)) ?? null
}

function send(channel: string, value: unknown): void {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('episort:' + channel, value)
}

function activeWorkspace(): Workspace {
    if (!active) throw new Error('WORKSPACE_UNAVAILABLE')
    return active
}

function ensureIdle(): void {
    if (changing || workflow.busy || scan) throw new Error('WORKSPACE_BUSY')
}

function switchWorkspace(workspace: Workspace | null): void {
    active = workspace
    selected = ''
    selectedFiles = []
    selectedInputs = []
    workspaceNotice = null
    workflow.reset()
}

async function applyLink(link: string): Promise<void> {
    try {
        ensureIdle()
        const request = parseLaunchRequest(link)
        if (!request) throw new Error('LINK_INVALID')
        changing = true
        try {
            const workspace = activeWorkspace()
            const folder = request.folder.join('/')
            if ((await workspace.inspect(folder))?.type !== 'folder') throw new Error('FOLDER_UNAVAILABLE')
            for (const file of request.files) {
                if (!videoExtension.test(file) || (await workspace.inspect(joinRelative(folder, file)))?.type !== 'file') {
                    throw new Error('LINK_SELECTION_UNAVAILABLE')
                }
            }
            if (workspace !== active) throw new Error('WORKSPACE_UNAVAILABLE')
            selected = folder
            selectedFiles = request.files
            selectedInputs = request.files.length ? [] : [{ path: folder, folder: true }]
            linkRevision++
            workflow.reset()
            workspaceNotice = null
        } finally { changing = false }
    } catch (error) {
        workspaceNotice = error instanceof Error ? error.message : 'LINK_INVALID'
    }
    send('workspace-change', workspaceNotice)
}

async function workspaceState(settings: Settings): Promise<WorkspaceState> {
    const saved = settings.preferences()
    const workspace = active
    const space = await workspace?.fs.space(workspace.root).catch(() => null)
    return {
        root: workspace?.root ?? (saved.workspace === 'sftp' ? saved.remote?.root ?? null : saved.localRoot),
        selected, connected: workspace !== null, connecting, inputs: selectedInputs.length || selectedFiles.length,
        inputSelected: selectedInputs.length > 0 || selectedFiles.length > 0 || selected !== '',
        linkRevision,
        total: space?.total ?? null, available: space?.available ?? null,
    }
}

async function openRemote(settings: Settings, profile: RemoteProfile, password: string, remember: boolean): Promise<void> {
    const { connectSftp } = await import('../filesystem/sftp.ts')
    const scope = JSON.stringify(['sftp', profile.host, profile.port, profile.username])
    let closed = false
    let sessionFileSystem: FileSystem | null = null
    const fs = await connectSftp(profile, password, path.join(config, 'known_hosts'), () => {
        closed = true
        if (sessionFileSystem && remoteFileSystem === sessionFileSystem) {
            remoteFileSystem = null
            scan?.abort()
            switchWorkspace(null)
            send('workspace-change', 'SFTP_DISCONNECTED')
        }
    })
    sessionFileSystem = fs
    try {
        const workspace = await Workspace.open(profile.root, fs, scope, true)
        if (closed) throw new Error('SFTP_DISCONNECTED')
        if (remember) {
            const secret = await settings.protect(password)
            await settings.set({ workspace: 'sftp', remote: { ...profile, root: workspace.root }, secret })
        }
        if (closed) throw new Error('SFTP_DISCONNECTED')
        const previous = remoteFileSystem
        remoteFileSystem = fs
        remoteScope = scope
        previous?.close()
        switchWorkspace(workspace)
    } catch (error) { fs.close(); throw error }
}

async function loadTmdb(): Promise<TmdbClient> {
    const base = app.isPackaged ? process.resourcesPath : app.getAppPath()
    const resource = app.isPackaged ? path.join(base, 'janus-client.properties') : path.join(base, 'assets/janus-client.properties')
    const defaults = javaProperties(await readFile(resource, 'utf8').catch(() => ''))
    const env = parseEnv(await readFile(path.join(app.getAppPath(), '.env'), 'utf8').catch(() => ''))
    const value = (name: string) => process.env[name]?.trim() || env[name]?.trim() || defaults.get(name)?.trim() || ''
    const url = value('JANUS_URL')
    const applicationId = value('JANUS_APPLICATION_ID')
    const callerKey = value('JANUS_API_KEY')
    try {
        const parsed = new URL(url)
        if (!applicationId || !callerKey || !['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) return new TmdbClient(null)
        return new TmdbClient({ url, applicationId, callerKey })
    } catch { return new TmdbClient(null) }
}

type HandlerKey = Exclude<keyof DesktopApi, 'onScanProgress' | 'onWorkspace' | 'onExecution'>

function bind<Key extends HandlerKey>(key: Key, handler: DesktopApi[Key]): void {
    ipcMain.handle('episort:' + key, async (event, ...args: Parameters<DesktopApi[Key]>) => {
        const frame = event.senderFrame
        if (!frame || event.sender !== mainWindow?.webContents || frame !== event.sender.mainFrame
            || !(frame.url === rendererUrl || (devUrl && new URL(frame.url).origin === new URL(devUrl).origin))) throw new Error('IPC_FORBIDDEN')
        try {
            const fn = handler as (...arguments_: Parameters<DesktopApi[Key]>) => ReturnType<DesktopApi[Key]>
            return await fn(...args)
        } catch (error) {
            const message = error instanceof Error ? error.message : ''
            if (error instanceof Error && error.name === 'AbortError') throw new Error('SCAN_CANCELLED')
            throw new Error(/^[A-Z_\d]+(?: \([\w /-]+\))?$/u.test(message) ? message : 'OPERATION_FAILED')
        }
    })
}

function installIpc(settings: Settings, journal: Journal, client: Promise<TmdbClient>): void {
    const history = async () => {
        const { legacyEvents, legacyRollbacks } = await import('../persistence/legacy.ts')
        const workspace = active
        const [events, plans] = await Promise.all([
            legacyEvents(config), workspace ? legacyRollbacks(config, workspace) : [],
        ])
        return journal.history([...events, ...plans])
    }
    const exclusive = async <T>(action: () => Promise<T>): Promise<T> => {
        ensureIdle()
        changing = true
        try { return await action() } finally { changing = false }
    }
    const deliver = (run: RunEntry) => {
        mainWindow?.setProgressBar(run.status === 'running' ? run.completed.length / run.operations.length : -1)
        send('execution-progress', run)
    }
    bind('preferences', async () => settings.preferences())
    bind('appearance', async (language, theme) => {
        if (!['en', 'fr'].includes(language) || !['system', 'dark', 'light'].includes(theme)) throw new Error('PREFERENCES_INVALID')
        await settings.set({ language, theme })
        nativeTheme.themeSource = theme
        return settings.preferences()
    })
    bind('workspace', () => workspaceState(settings))
    bind('chooseLocal', () => exclusive(async () => {
        const result = await dialog.showOpenDialog(mainWindow!, { properties: ['openDirectory'] })
        const root = result.canceled ? undefined : result.filePaths[0]
        if (!root) return settings.preferences()
        const workspace = await Workspace.open(root, localFileSystem)
        await settings.set({ workspace: 'local', localRoot: workspace.root })
        const previous = remoteFileSystem
        remoteFileSystem = null
        previous?.close()
        switchWorkspace(workspace)
        return settings.preferences()
    }))
    bind('chooseKey', async () => {
        const result = await dialog.showOpenDialog(mainWindow!, { properties: ['openFile'] })
        const file = result.canceled ? undefined : result.filePaths[0]
        if (file) chosenKeys.add(file)
        return file ?? null
    })
    bind('connectRemote', (input, secret) => exclusive(async () => {
        const { host, port, username, root, auth, keyFile }: RemoteProfile = input
        const profile = { host: host.trim(), port, username: username.trim(), root: root.trim() || '/', auth, keyFile }
        if (!profile.root.startsWith('/') || !['password', 'key'].includes(auth) || typeof secret !== 'string'
            || (auth === 'key' && !chosenKeys.has(keyFile) && settings.preferences().remote?.keyFile !== keyFile)) throw new Error('SFTP_PROFILE_INVALID')
        const saved = settings.preferences().remote
        const sameAccount = saved && saved.host === profile.host && saved.port === port && saved.username === profile.username
            && saved.auth === auth && (auth !== 'key' || saved.keyFile === keyFile)
        const password = secret || (sameAccount ? await settings.secret() : '')
        await openRemote(settings, profile, password, true)
        return settings.preferences()
    }))
    bind('disconnectRemote', () => exclusive(async () => {
        if (!remoteFileSystem) return
        const previous = remoteFileSystem
        remoteFileSystem = null
        previous.close()
        switchWorkspace(null)
    }))
    bind('remoteFolders', async directory => {
        if (!remoteFileSystem || typeof directory !== 'string' || !directory.startsWith('/') || /(?:^|\/)\.\.(?:\/|$)/u.test(directory)) throw new Error('FOLDER_UNAVAILABLE')
        const browser = await Workspace.open(directory, remoteFileSystem, remoteScope, true)
        return (await browser.directories('')).map(entry => ({ ...entry, path: path.posix.join(browser.root, entry.name) }))
    })
    bind('remoteRoot', directory => exclusive(async () => {
        const remote = settings.preferences().remote
        if (!remote || !remoteFileSystem || typeof directory !== 'string' || !directory.startsWith('/')) throw new Error('FOLDER_UNAVAILABLE')
        const workspace = await Workspace.open(directory, remoteFileSystem, remoteScope, true)
        if (workspace.fs !== remoteFileSystem) throw new Error('SFTP_DISCONNECTED')
        await settings.set({ remote: { ...remote, root: workspace.root } })
        if (workspace.fs !== remoteFileSystem) throw new Error('SFTP_DISCONNECTED')
        switchWorkspace(workspace)
        return settings.preferences()
    }))
    bind('folders', async folder => activeWorkspace().directories(folder))
    bind('mediaFiles', async folder => (await activeWorkspace().list(folder))
        .filter(entry => entry.type === 'file' && videoExtension.test(entry.name))
        .map(entry => ({ name: entry.name, path: joinRelative(folder, entry.name) })).sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true })))
    bind('chooseLocalInputs', files => exclusive(async () => {
        const workspace = activeWorkspace()
        if (typeof files !== 'boolean' || workspace.fs !== localFileSystem || !mainWindow) throw new Error('WORKSPACE_UNAVAILABLE')
        const language = settings.preferences().language
        const title = files ? (language === 'fr' ? 'Charger des fichiers' : 'Load files')
            : (language === 'fr' ? 'Charger un dossier' : 'Load folder')
        const result = await dialog.showOpenDialog(mainWindow, {
            title, defaultPath: workspace.root,
            properties: files ? ['openFile', 'multiSelections'] : ['openDirectory'],
            ...(files ? { filters: [{ name: language === 'fr' ? 'Fichiers vidéo' : 'Video files', extensions: ['avi', 'mp4', 'mkv'] }] } : {}),
        })
        if (result.canceled) return []
        const validated: string[] = []
        for (const chosen of result.filePaths) {
            if (!path.isAbsolute(chosen)) throw new Error('UNSAFE_PATH')
            const relative = path.relative(workspace.root, chosen).split(path.sep).join('/')
            const checked = await workspace.inspect(relative)
            if (files ? checked?.type !== 'file' || !videoExtension.test(relative) : checked?.type !== 'folder') {
                throw new Error('FILE_UNAVAILABLE')
            }
            validated.push(relative)
        }
        return validated
    }))
    bind('selectFolder', folder => exclusive(async () => {
        const workspace = activeWorkspace()
        if ((await workspace.inspect(folder))?.type !== 'folder' || workspace !== active) throw new Error('FOLDER_UNAVAILABLE')
        selected = folder
        selectedFiles = []
        selectedInputs = [{ path: folder, folder: true }]
        workflow.reset()
        return workspaceState(settings)
    }))
    bind('selectInputs', (paths, add) => exclusive(async () => {
        if (!Array.isArray(paths) || !paths.length || paths.length > 10_000 || typeof add !== 'boolean') throw new Error('FOLDER_UNAVAILABLE')
        const workspace = activeWorkspace()
        const proposed: ScanSource[] = []
        for (const path of new Set(paths)) {
            const info = await workspace.inspect(path)
            if (!info || (info.type !== 'folder' && (info.type !== 'file' || !videoExtension.test(path)))) throw new Error('FILE_UNAVAILABLE')
            proposed.push({ path, folder: info.type === 'folder' })
        }
        if (workspace !== active) throw new Error('WORKSPACE_UNAVAILABLE')
        const prior = selectedInputs.length ? selectedInputs : selectedFiles.length
            ? selectedFiles.map(name => ({ path: joinRelative(selected, name), folder: false }))
            : selected ? [{ path: selected, folder: true }] : []
        selectedInputs = [...new Map([...(add ? prior : []), ...proposed].map(item => [item.path, item])).values()]
        selectedFiles = []
        const last = proposed.at(-1)!
        selected = last.folder ? last.path : last.path.split('/').slice(0, -1).join('/')
        workflow.reset()
        return workspaceState(settings)
    }))
    bind('clearInputs', () => exclusive(async () => {
        switchWorkspace(active)
        return workspaceState(settings)
    }))
    bind('scan', async () => {
        ensureIdle()
        const workspace = activeWorkspace()
        if (!selectedInputs.length && !selectedFiles.length && !selected) throw new Error('INPUT_FOLDER_REQUIRED')
        workflow.reset()
        const request = new AbortController()
        scan = request
        mainWindow?.setProgressBar(2)
        try {
            // The serial mode provides a repeatable comparison for profiling.
            const concurrency = process.env.EPISORT_SERIAL_SCAN === '1' ? 1 : workspace.fs === localFileSystem ? 32 : 16
            let latest = { files: 0, directories: 0 }
            const result = await scanWorkspace(workspace, selected, selectedFiles, request.signal, progress => {
                latest = progress
                send('scan-progress', progress)
            }, concurrency, selectedInputs)
            let lastMatchUpdate = 0
            const gateway = await client
            let matching: { done: number; total: number } | undefined
            const publishMatch = () => {
                if (!matching) return
                const retryAt = gateway.quotaRetryAt
                send('scan-progress', { ...latest, matching: { ...matching, ...(retryAt > Date.now() ? { retryAt } : {}) } })
            }
            const stopQuota = gateway.onQuotaPause(publishMatch)
            try {
                result.matches = await matchInventory(result.rows, gateway, request.signal, (done, total) => {
                    matching = { done, total }
                    const now = performance.now()
                    if (done !== 0 && done !== total && now - lastMatchUpdate < 80) return
                    lastMatchUpdate = now
                    publishMatch()
                })
            } finally { stopQuota() }
            request.signal.throwIfAborted()
            workflow.scan = result
            await journal.scanResult(workspace, 'SCAN_COMPLETED', { files: String(result.rows.length), warnings: String(result.warnings.length) }, null, selected || workspace.root)
            return JSON.stringify(result)
        } catch (error) {
            if (!(error instanceof Error && error.name === 'AbortError')) await journal.scanResult(workspace, 'SCAN_FAILED', {}, 'OPERATION_FAILED').catch(() => {})
            throw error
        } finally { scan = null; mainWindow?.setProgressBar(-1) }
    })
    bind('cancelScan', async () => { scan?.abort() })
    bind('fileTags', async relative => {
        const row = workflow.scan?.rows.find(item => item.path === relative)
        return row ? parseFilename(row.path.split('/').at(-1) ?? '').tags : []
    })
    bind('validatePattern', async (id, serializedEdits) => {
        const edits: unknown = JSON.parse(serializedEdits)
        if (!Array.isArray(edits)) throw new Error('PATTERN_INVALID')
        return JSON.stringify(workflow.validate(id, edits))
    })
    bind('search', async (query, kind, year) => (await client).search(query, kind, year))
    const details = async (candidate: Candidate, order: Order, group: string) => {
        const matched = order === 'aired' && !group && workflow.scan?.matches?.find(match =>
            match.details?.identity.id === candidate.id && match.details.identity.kind === candidate.kind)
        return (matched && matched.details) || (await client).details(candidate, order, group)
    }
    bind('details', details)
    bind('gateway', async () => (await client).status())
    bind('plan', async (id, choices, excluded) => {
        ensureIdle()
        const tmdb = await client
        return workflow.plan(activeWorkspace(), id, choices, excluded, details)
    })
    bind('resolveConflict', (id, source, resolution) => exclusive(async () => {
        const workspace = activeWorkspace()
        return workflow.resolve(workspace, id, source, resolution, workspace.fs === localFileSystem)
    }))
    bind('execute', async id => {
        ensureIdle()
        const workspace = activeWorkspace()
        const approved = workflow.approved(id)
        workflow.busy = true
        try {
            const result = await journal.execute(workspace, approved, deliver, file => shell.trashItem(file))
            workflow.recordExecution(result)
            const processed = completedSources(result)
            if (selectedFiles.length) {
                selectedFiles = selectedFiles.filter(file => !processed(joinRelative(selected, file)))
                if (!selectedFiles.length) selected = ''
            } else if (selectedInputs.length) {
                selectedInputs = selectedInputs.filter(input => !processed(input.path))
                const lastInput = selectedInputs.at(-1)
                selected = lastInput?.folder ? lastInput.path : lastInput?.path.split('/').slice(0, -1).join('/') ?? ''
            }
            return result
        } finally { workflow.busy = false; mainWindow?.setProgressBar(-1) }
    })
    bind('history', history)
    bind('clearHistory', () => exclusive(() => journal.clear()))
    bind('rollbackPlan', async id => {
        ensureIdle()
        const workspace = activeWorkspace()
        const legacy = id.startsWith('legacy-plan:') ? (await history()).find(entry => entry.id === id) : undefined
        if (workspace !== active) throw new Error('STALE_PLAN')
        return workflow.prepareRollback(workspace, journal, id, legacy)
    })
    bind('resumePlan', id => exclusive(() => workflow.prepareResume(activeWorkspace(), journal, id)))
    bind('rollback', async id => {
        ensureIdle()
        const workspace = activeWorkspace()
        const { plan, runId } = workflow.approvedRollback(id)
        workflow.busy = true
        try {
            const result = await journal.execute(workspace, plan, deliver)
            if (result.status === 'finished') await journal.markUndone(runId)
            return result
        } finally { workflow.busy = false; mainWindow?.setProgressBar(-1) }
    })
    bind('reveal', async relative => {
        const workspace = activeWorkspace()
        if (workspace.fs !== localFileSystem || !await workspace.inspect(relative)) throw new Error('FILE_UNAVAILABLE')
        shell.showItemInFolder(workspace.absolute(relative))
    })
    bind('openVideo', async relative => {
        const workspace = activeWorkspace()
        if (workspace.fs !== localFileSystem || !videoExtension.test(relative)
            || (await workspace.inspect(relative))?.type !== 'file') throw new Error('FILE_UNAVAILABLE')
        if (await shell.openPath(workspace.absolute(relative))) throw new Error('FILE_UNAVAILABLE')
    })
    bind('copyMediaPath', async relative => {
        const workspace = activeWorkspace()
        if ((await workspace.inspect(relative))?.type !== 'file') throw new Error('FILE_UNAVAILABLE')
        clipboard.writeText(workspace.absolute(relative))
    })
    bind('quit', async () => { mainWindow?.close() })
    bind('openTmdb', async (kind, id) => {
        if (!Number.isSafeInteger(id) || id < 1 || !['series', 'movie'].includes(kind)) throw new Error('TMDB_ID_INVALID')
        await shell.openExternal(`https://www.themoviedb.org/${kind === 'series' ? 'tv' : 'movie'}/${id}`)
    })
}

function registerProtocol(): void {
    if (process.env.EPISORT_SKIP_PROTOCOL_REGISTRATION === '1') return
    if (!app.isPackaged && !process.env.EPISORT_REGISTER_PROTOCOL) return
    if (process.platform !== 'win32') return
    const portable = process.env.PORTABLE_EXECUTABLE_FILE
    if (portable && path.isAbsolute(portable)) app.setAsDefaultProtocolClient('episort', portable)
    else app.setAsDefaultProtocolClient('episort')
}

async function start(): Promise<void> {
    const settings = await Settings.load(config)
    nativeTheme.themeSource = settings.preferences().theme
    const journal = new Journal(path.join(config, 'desktop-run-history.jsonl'))
    installIpc(settings, journal, loadTmdb())
    const preferences = settings.preferences()
    const reconnect = preferences.workspace === 'sftp' ? preferences.remote : null
    connecting = reconnect !== null
    changing = connecting
    if (preferences.workspace === 'local' && preferences.localRoot) {
        active = await Workspace.open(preferences.localRoot, localFileSystem).catch(() => null)
    }
    if (!reconnect) {
        if (startupLink) await applyLink(startupLink)
        startupLink = null
    }
    const rendererDir = path.resolve(here, '../renderer')
    protocol.handle(scheme, async request => {
        const url = new URL(request.url)
        if (url.host !== 'app' || request.method !== 'GET' || !/^\/(?:index\.html|assets\/[\w.-]+)$/u.test(url.pathname)) return new Response(null, { status: 404 })
        const response = await net.fetch(pathToFileURL(path.join(rendererDir, url.pathname.slice(1))).href)
        const headers = new Headers(response.headers)
        headers.set('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://image.tmdb.org; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
        return new Response(response.body, { status: response.status, headers })
    })
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    session.defaultSession.setPermissionCheckHandler(() => false)
    const saved = settings.window()
    const visible = saved && screen.getAllDisplays().some(({ workArea }) => (
        saved.x < workArea.x + workArea.width - 80 && saved.x + saved.width > workArea.x + 80
        && saved.y < workArea.y + workArea.height - 60 && saved.y + saved.height > workArea.y + 60
    ))
    const window = new BrowserWindow({
        width: 1280, height: 800, minWidth: 720, minHeight: 520, ...(visible && saved ? { x: saved.x, y: saved.y, width: saved.width, height: saved.height } : {}),
        show: false, autoHideMenuBar: true,
        titleBarStyle: 'hidden', titleBarOverlay: { color: 'rgb(13, 15, 20)', symbolColor: 'rgb(245, 247, 251)', height: 38 },
        webPreferences: { preload: path.resolve(here, '../preload/index.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false },
    })
    mainWindow = window
    window.removeMenu()
    const recolor = () => {
        const dark = nativeTheme.shouldUseDarkColors
        window.setTitleBarOverlay({ color: dark ? 'rgb(13, 15, 20)' : 'rgb(248, 245, 241)', symbolColor: dark ? 'rgb(245, 247, 251)' : 'rgb(33, 29, 26)', height: 38 })
    }
    nativeTheme.on('updated', recolor)
    recolor()
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('will-navigate', event => event.preventDefault())
    window.webContents.on('will-attach-webview', event => event.preventDefault())
    window.once('ready-to-show', () => {
        if (saved?.maximized) window.maximize()
        window.show()
        if (workspaceNotice) send('workspace-change', workspaceNotice)
    })
    let closing = false
    window.on('close', event => {
        if (closing) return
        event.preventDefault()
        if (workflow.busy) return
        closing = true
        const bounds = { ...window.getNormalBounds(), maximized: window.isMaximized() }
        void settings.set({ window: bounds }).catch(() => {}).finally(() => window.destroy())
    })
    window.on('closed', () => { mainWindow = null; nativeTheme.off('updated', recolor) })
    registerProtocol()
    await window.loadURL(devUrl ?? rendererUrl)
    if (reconnect) {
        try {
            await openRemote(settings, reconnect, await settings.secret(), false)
        } catch (error) {
            workspaceNotice = error instanceof Error && /^SFTP_[A-Z_]+$/u.test(error.message) ? error.message : 'SFTP_CONNECTION_FAILED'
        } finally {
            changing = false
            connecting = false
        }
        const link = startupLink
        startupLink = null
        if (link && active) await applyLink(link)
        else send('workspace-change', workspaceNotice)
    }
}

if (!app.requestSingleInstanceLock()) {
    app.quit()
} else {
    app.on('second-instance', (_event, args) => {
        const link = linkFrom(args)
        if (!mainWindow) {
            if (link) startupLink = link
        } else {
            if (mainWindow.isMinimized()) mainWindow.restore()
            mainWindow.focus()
            if (link && connecting) startupLink = link
            else if (link) void applyLink(link)
        }
    })
    app.on('open-url', (event, link) => {
        event.preventDefault()
        if (mainWindow && !connecting) void applyLink(link)
        else startupLink = link
    })
    app.on('window-all-closed', () => app.quit())
    app.on('before-quit', () => { scan?.abort(); if (!workflow.busy) remoteFileSystem?.close() })
    void app.whenReady().then(start).catch(() => {
        dialog.showErrorBox('Episort', 'Episort could not start. Check the application configuration and try again.')
        app.quit()
    })
}
