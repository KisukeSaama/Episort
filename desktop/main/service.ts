import path from 'node:path'
import type {
    AnalysisItem, AnalysisItemRef, Candidate, ConflictAnswer, ConnectionIdentity, DirectoryEntry, ExecutionProgress, GroupChoice, ItemsChange, MatchProgress,
    MatchResult, MediaRow, Order, Plan, Preferences, RemoteListing, RemoteProfile, RunEntry, RunSummary, ScanMatch, ScanResult, SeriesDetails, WorkspaceState,
} from '../shared/model.ts'
import { sessionChanged } from '../shared/model.ts'
import { RemotePlayer } from './player.ts'
import { parseLaunchRequest } from '../shared/launch.ts'
import { joinRelative, localFileSystem, translateError, Workspace } from '../filesystem/workspace.ts'
import {
    absoluteKey, commonFolder, insideFolder, localFolderPath, relativeInside, remoteFolderPath, remoteParent,
} from '../filesystem/folder-path.ts'
import { commonHolder, defaultDestination, holderOf, itemName, mergeItems } from './selection.ts'
import type { FileSystem } from '../filesystem/workspace.ts'
import { completedSources } from '../domain/run-inventory.ts'
import { scanWorkspace } from '../domain/scan.ts'
import type { ScanSource } from '../domain/scan.ts'
import { parseFilename, videoExtension } from '../domain/filename.ts'
import { Journal, locationOf } from '../persistence/journal.ts'
import type { TmdbClient } from '../tmdb/client.ts'
import { matchInventory } from '../tmdb/batch.ts'
import { Workflow } from './workflow.ts'
import { describeCompeting } from './competing.ts'
import { pathLines } from './copy-paths.ts'
import { removalOf } from '../domain/plan.ts'
import { errorCodeOf } from './rpc.ts'
import { publicPreferences } from './preferences.ts'
import type { SettingsChange } from './preferences.ts'

export { publicPreferences } from './preferences.ts'
export type { SettingsChange } from './preferences.ts'

/** What the main process does for the workspace host: everything that needs a window, the shell or safeStorage. */
export interface MainServices {
    /** Saves part of the settings, protecting `secret` with safeStorage when it is given. Returns the new preferences. */
    updateSettings(change: SettingsChange, secret?: string): Promise<Preferences>
    secret(): Promise<string>
    /** Native picker. workspace: one folder; folder: one input folder; folders: several folders; files: video files; key: a private key file. */
    openDialog(kind: 'workspace' | 'folder' | 'folders' | 'files' | 'key', defaultPath?: string): Promise<string[]>
    trash(absolute: string): Promise<void>
    reveal(absolute: string): Promise<void>
    openPath(absolute: string): Promise<void>
    copyText(text: string): Promise<void>
}

export interface HostSignals {
    /** Event for the renderer. */
    emit(name: 'scan-progress' | 'match-progress' | 'plan-progress' | 'execution-progress' | 'workspace-change' | 'folders-change', value: unknown): void
    /** File operations started or ended: main defers closing and updates while busy. */
    busy(value: boolean): void
    /** Taskbar progress: 0..1, 2 for indeterminate, -1 for none. */
    progress(value: number): void
    log(message: string): void
}

export type Connector = (profile: RemoteProfile, secret: string, knownHosts: string, onClose: () => void) => Promise<FileSystem>

export interface ServiceOptions {
    config: string
    preferences: Preferences
    client: TmdbClient
    journal?: Journal
    /** Replaces connectSftp in tests. */
    connect?: Connector
    serialScan?: boolean
    /** Local folder checks use this filesystem (tests). */
    local?: FileSystem
}

const maxPath = 4096
/** How long the presence of the last local folder is trusted, in ms. */
const lastFolderRecheck = 5000
/** How long the window waits for a network share to answer a status lookup (presence, free space). */
const networkWait = 1000

/** `promise`, or undefined when it has not settled after `wait` ms (null: no limit). */
function withinTime<T>(promise: Promise<T>, wait: number | null): Promise<T | undefined> {
    if (wait === null) return promise
    return new Promise<T | undefined>((resolve, reject) => {
        const timer = setTimeout(() => resolve(undefined), wait)
        timer.unref?.()
        promise.then(resolve, reject).finally(() => clearTimeout(timer))
    })
}

/** The plan as the renderer receives it: with how copies set aside leave its folder. */
function withRemoval(workspace: Pick<Workspace, 'remote' | 'network'>, plan: Plan): Plan {
    return { ...plan, removal: removalOf(workspace) }
}
const ids = /^[\w:.-]{1,200}$/u
const orders: readonly Order[] = ['aired', 'dvd', 'absolute', 'digital', 'storyArc', 'production', 'tv']
const answers: readonly ConflictAnswer[] = ['keep', 'delete', 'ignore', 'replace']

function text(value: unknown, code: string, max = maxPath): string {
    if (typeof value !== 'string' || value.length > max || value.includes('\u0000')) throw new Error(code)
    return value
}

/** A path relative to the workspace as the renderer sends it. Workspace still checks every segment. */
function relativePath(value: unknown, code = 'FILE_UNAVAILABLE'): string {
    const relative = text(value, code)
    if (relative.startsWith('/') || relative.includes('\\') || /^[a-z]:/iu.test(relative)) throw new Error(code)
    return relative
}

function identifier(value: unknown, code: string): string {
    if (typeof value !== 'string' || !ids.test(value)) throw new Error(code)
    return value
}

function candidateOf(value: unknown): Candidate {
    const item = value as Partial<Candidate> | null
    if (!item || typeof item !== 'object' || !Number.isSafeInteger(item.id) || item.id! < 1 || !['series', 'movie'].includes(item.kind as string)) throw new Error('TMDB_ID_INVALID')
    const short = (field: unknown, max: number) => typeof field === 'string' ? field.slice(0, max) : ''
    const year = item.year === null || item.year === undefined ? null : Number.isSafeInteger(item.year) ? item.year : null
    const image = (field: unknown) => typeof field === 'string' && /^https:\/\/image\.tmdb\.org\/t\/p\/w\d+\/[a-z\d_.-]+$/iu.test(field) ? field : null
    return {
        id: item.id!, kind: item.kind!, title: short(item.title, 500), original: short(item.original, 500), year, overview: short(item.overview, 5000),
        poster: image(item.poster), backdrop: image(item.backdrop),
    }
}

function orderOf(value: unknown): Order {
    if (!orders.includes(value as Order)) throw new Error('TMDB_ORDER_INVALID')
    return value as Order
}

function choicesOf(value: unknown): GroupChoice[] {
    if (!Array.isArray(value) || value.length > 10_000) throw new Error('PATTERN_INVALID')
    return value.map(item => {
        const choice = item as Partial<GroupChoice> | null
        if (!choice || typeof choice !== 'object') throw new Error('PATTERN_INVALID')
        return { group: text(choice.group, 'PATTERN_INVALID', 2000), identity: candidateOf(choice.identity), order: orderOf(choice.order),
            episodeGroup: text(choice.episodeGroup ?? '', 'PATTERN_INVALID', 200) }
    })
}

function paths(value: unknown, code: string, max = 100_000): string[] {
    if (!Array.isArray(value) || value.length > max) throw new Error(code)
    return value.map(item => text(item, code))
}

export function profileOf(value: unknown): RemoteProfile {
    const input = value as Partial<RemoteProfile> | null
    if (!input || typeof input !== 'object') throw new Error('SFTP_PROFILE_INVALID')
    const field = (item: unknown, max = 1000) => text(item ?? '', 'SFTP_PROFILE_INVALID', max)
    const profile: RemoteProfile = {
        host: field(input.host, 255).trim(), port: input.port as number, username: field(input.username, 255).trim(),
        root: field(input.root).trim() || '/', auth: input.auth as RemoteProfile['auth'], keyFile: field(input.keyFile),
    }
    if (!profile.host || !profile.username || !Number.isInteger(profile.port) || profile.port < 1 || profile.port > 65535
        || !['password', 'key'].includes(profile.auth)) throw new Error('SFTP_PROFILE_INVALID')
    try { profile.root = remoteFolderPath(profile.root) } catch { throw new Error('SFTP_PROFILE_INVALID') }
    if (profile.auth === 'password') profile.keyFile = ''
    return profile
}

export function matchResult(match: ScanMatch): MatchResult {
    const status = match.error ? 'error' : match.candidate && match.automatic ? 'matched' : match.candidates.length ? 'choice' : 'none'
    return { group: match.group, status, candidate: match.candidate, candidates: match.candidates, confidence: match.confidence, error: match.error }
}

/** Replaces the folder prefix `from` by `to` in a relative path. */
export function renamedPath(value: string, from: string, to: string): string {
    return value === from ? to : value.startsWith(from + '/') ? to + value.slice(from.length) : value
}

interface Attempt {
    cancelled: boolean
    profile: RemoteProfile
}

interface PendingHostKey {
    host: string
    fingerprint: string
    keyType: string
    key: string
    profile: RemoteProfile
    secret: string
    remember: boolean
}

function parentOf(relative: string): string {
    const separator = relative.lastIndexOf('/')
    return separator < 0 ? '' : relative.slice(0, separator)
}

/** Scope tag of an SFTP account, as runs record it. */
function sftpScope(identity: ConnectionIdentity): string {
    return JSON.stringify(['sftp', identity.host, identity.port, identity.username])
}

/**
 * Owns the analysis: filesystem access, SFTP session, selection, scans, TMDB matching, plans, execution and the journal.
 * There is no imposed root: an analysis is the items the user selected plus a destination folder, and `active` is the
 * deepest folder holding them, bounded to exactly those (Workspace bounds). History runs are undone or resumed in their
 * own recorded locations (see runWorkspace). Every public method is reachable from the renderer, so each one validates
 * its arguments.
 */
export class WorkspaceService {
    /** The folder relative paths start from, bounded to the destination and the selected items once there are some. */
    private active: Workspace | null = null
    private remoteFileSystem: FileSystem | null = null
    private remoteScope = ''
    private remoteIdentity: ConnectionIdentity | null = null
    /** Selected folders and files, absolute and resolved on disk, all on the current side. */
    private items: AnalysisItemRef[] = []
    /** The side the analysis is on. An open SFTP session does not prevent a local analysis. */
    private side: 'local' | 'sftp' = 'local'
    /** The destination the user picked, or null for the default one. */
    private chosenDestination: string | null = null
    /** Why an item cannot be analysed now, by absoluteKey of its path. */
    private itemErrors = new Map<string, string>()
    /** The items share no folder and no destination was picked. */
    private destinationRequired = false
    /** Why the destination cannot receive the library (DESTINATION_READ_ONLY), or null. */
    private destinationError: string | null = null
    private changing = false
    private attempt: Attempt | null = null
    private scanning: AbortController | null = null
    private matching: { controller: AbortController; scan: string } | null = null
    private planning: AbortController | null = null
    private linkRevision = 0
    private notice: string | null = null
    private lastFolderCheck: { folder: string; at: number; present: Promise<boolean> } | null = null
    private unavailable = false
    private pendingHostKey: PendingHostKey | null = null
    private pendingLink: string | null = null
    /** Disconnected while files were moving: switch once the run ends. */
    private lostDuringRun = false
    private readonly chosenKeys = new Set<string>()
    private readonly workflow = new Workflow()
    private readonly journal: Journal
    private readonly player: RemotePlayer
    private readonly details = new Map<string, Promise<SeriesDetails>>()
    private readonly local: FileSystem
    private preferences: Preferences

    constructor(private readonly main: MainServices, private readonly signals: HostSignals, private readonly options: ServiceOptions) {
        this.preferences = options.preferences
        this.journal = options.journal ?? new Journal(path.join(options.config, 'desktop-run-history.jsonl'))
        this.player = new RemotePlayer(path.join(options.config, 'episort-player.m3u8'), message => signals.log(message))
        this.local = options.local ?? localFileSystem
    }

    // Lifecycle (called by the host, not by the renderer)

    /**
     * Connects to the remembered server in the background without blocking the window. Locally nothing is opened: the
     * window starts on the welcome, which offers the last local folder only while it is there.
     */
    async start(): Promise<void> {
        const saved = this.preferences
        if (saved.workspace === 'sftp' && saved.remote) {
            void this.reconnectSaved()
            return
        }
        void this.lastLocalFolder()
    }

    setPreferences(preferences: Preferences): void { this.preferences = preferences }

    /** An episort:// link from the command line, a second instance or the OS. */
    async link(value: string): Promise<void> {
        if (this.attempt) { this.pendingLink = value; return }
        await this.applyLink(value)
    }

    /** The notice to replay when a renderer attaches (startup reconnect failure, unavailable folder, link refused). */
    currentNotice(): string | null { return this.notice }

    get busy(): boolean { return this.workflow.busy }

    shutdown(): void {
        this.player.close()
        this.scanning?.abort()
        this.matching?.controller.abort()
        if (this.attempt) this.attempt.cancelled = true
        if (!this.workflow.busy) this.remoteFileSystem?.close()
    }

    // Workspace

    async workspace(): Promise<WorkspaceState> {
        const saved = this.preferences
        const workspace = this.active
        if (workspace && !workspace.remote && !this.workflow.busy && !this.changing && !this.scanning) {
            // An analysed folder that vanished (renamed, unplugged) drops the analysis with a notice; the welcome stays usable.
            // A network share that does not answer within a moment is left as it is: it may come back, and the window must not wait.
            const info = await withinTime(this.local.info(workspace.root), workspace.network ? networkWait : null)
                .catch(() => workspace.network ? undefined : null)
            if (info !== undefined && info?.type !== 'folder' && this.active === workspace) this.lose()
        }
        const current = this.active
        const destination = this.destinationPath()
        // Unknown free space (a share that does not say, or does not answer in time) is shown as unknown, never guessed.
        const space = current ? await withinTime(current.fs.space(destination ?? current.root), current.network ? networkWait : null).catch(() => null) ?? null : null
        const hostKey = current?.remote ? current.fs.hostKey ?? null : null
        const kind = current || this.items.length || this.remoteFileSystem ? this.side : saved.workspace
        const startingFolder = kind === 'sftp' ? saved.remote?.root ?? null : await this.lastLocalFolder()
        const items = this.itemStates()
        const last = items.at(-1)
        const selected = last?.relative === null || !last ? '' : last.kind === 'folder' ? last.relative : parentOf(last.relative)
        return {
            folder: current?.root ?? null, startingFolder,
            connection: this.remoteFileSystem && this.remoteIdentity ? { ...this.remoteIdentity } : null,
            items, destination: destination ? { path: destination, isDefault: this.chosenDestination === null, error: this.destinationError } : null,
            destinationRequired: this.destinationRequired,
            root: current?.root ?? startingFolder,
            selected, connected: current !== null, connecting: this.attempt !== null,
            inputs: this.items.length, inputSelected: this.items.length > 0,
            linkRevision: this.linkRevision, total: space?.total ?? null, available: space?.available ?? null,
            kind, unavailable: current === null && this.unavailable,
            hostKey: hostKey ? { fingerprint: hostKey.fingerprint, firstUse: hostKey.firstUse } : null,
            hostKeyChanged: this.pendingHostKey ? { host: this.pendingHostKey.host, fingerprint: this.pendingHostKey.fingerprint } : null,
        }
    }

    /** Shortcut: clears the selection, adds one absolute folder and uses the default destination. */
    async analyseFolder(input: unknown, kind: unknown): Promise<WorkspaceState> {
        if (kind !== 'local' && kind !== 'sftp') throw new Error('IPC_FORBIDDEN')
        if (kind === 'local') this.cancelPendingConnect()
        await this.exclusive(async () => {
            if (kind === 'local') {
                // A folder that went away since: check the last local folder again so the welcome stops offering it.
                await this.openLocal(localFolderPath(input), true, true).catch(error => { this.lastFolderCheck = null; throw error })
                return
            }
            const folder = remoteFolderPath(input)
            const fs = this.remoteFileSystem
            if (!fs) throw new Error('SFTP_DISCONNECTED')
            const workspace = await Workspace.open(folder, fs, this.remoteScope, true).catch(error => { throw this.folderError(error) })
            if (fs !== this.remoteFileSystem) throw new Error('SFTP_DISCONNECTED')
            this.switchWorkspace(workspace)
            await this.select('sftp', [{ path: workspace.root, kind: 'folder' }], null)
            await this.rememberSide('sftp')
        })
        return this.workspace()
    }

    // Selection

    /** Adds absolute folders and files (dialog, drop or server browser). Paths are untrusted; refused ones are listed. */
    async addItems(input: unknown, kind: unknown): Promise<ItemsChange> {
        if (kind !== 'local' && kind !== 'sftp') throw new Error('IPC_FORBIDDEN')
        if (!Array.isArray(input) || input.length > 10_000) throw new Error('UNSAFE_PATH')
        const list: unknown[] = [...input]
        if (kind === 'local') this.cancelPendingConnect()
        return this.exclusive(() => this.addResolved(list, kind, kind === 'local'))
    }

    /** Native multi-selection dialog for folders or video files. Local only: Windows cannot mix both in one dialog. */
    async chooseItems(kind: unknown): Promise<ItemsChange> {
        if (kind !== 'folders' && kind !== 'files') throw new Error('IPC_FORBIDDEN')
        this.cancelPendingConnect()
        return this.exclusive(async () => {
            const here = this.side === 'local' ? this.destinationPath() ?? this.active?.root : null
            const chosen = await this.main.openDialog(kind, here ?? this.localStart())
            if (!chosen.length) return { state: await this.workspace(), refused: [] }
            return this.addResolved(chosen, 'local', true)
        })
    }

    async removeItem(input: unknown): Promise<WorkspaceState> {
        const wanted = text(input, 'ITEM_UNAVAILABLE')
        await this.exclusive(async () => {
            const remote = this.side === 'sftp'
            const key = absoluteKey(wanted, remote)
            const rest = this.items.filter(item => absoluteKey(item.path, remote) !== key)
            if (rest.length === this.items.length) throw new Error('ITEM_UNAVAILABLE')
            await this.select(this.side, rest, this.chosenDestination)
        })
        return this.workspace()
    }

    async clearItems(): Promise<WorkspaceState> {
        await this.exclusive(() => this.select(this.side, [], null))
        return this.workspace()
    }

    /** Sorts the library into another existing, writable folder, or back into the default one with null. */
    async setDestination(input: unknown): Promise<WorkspaceState> {
        if (input !== null) text(input, 'UNSAFE_PATH')
        await this.exclusive(() => this.applyDestination(input))
        return this.workspace()
    }

    async chooseDestination(): Promise<WorkspaceState> {
        await this.exclusive(async () => {
            if (this.side === 'sftp') throw new Error('IPC_FORBIDDEN')
            const [chosen] = await this.main.openDialog('workspace', this.destinationPath() ?? this.active?.root ?? this.localStart())
            if (chosen) await this.applyDestination(chosen)
        })
        return this.workspace()
    }

    async chooseKey(): Promise<string | null> {
        const [file] = await this.main.openDialog('key')
        if (file) this.chosenKeys.add(file)
        return file ?? null
    }

    async connectRemote(input: unknown, secret: unknown): Promise<Preferences> {
        if (this.changing || this.workflow.busy || this.scanning) throw new Error('WORKSPACE_BUSY')
        const profile = profileOf(input)
        if (typeof secret !== 'string' || secret.length > 64 * 1024) throw new Error('SFTP_PROFILE_INVALID')
        const saved = this.preferences.remote
        if (profile.auth === 'key' && !this.chosenKeys.has(profile.keyFile) && saved?.keyFile !== profile.keyFile) throw new Error('SFTP_PROFILE_INVALID')
        const sameAccount = saved && saved.host === profile.host && saved.port === profile.port && saved.username === profile.username
            && saved.auth === profile.auth && (profile.auth !== 'key' || saved.keyFile === profile.keyFile)
        const password = secret || (sameAccount ? await this.main.secret() : '')
        await this.connect(profile, password, true)
        return publicPreferences(this.preferences)
    }

    async cancelConnect(): Promise<void> { this.cancelPendingConnect() }

    async trustHostKey(fingerprint: unknown): Promise<Preferences> {
        const pending = this.pendingHostKey
        if (!pending || typeof fingerprint !== 'string' || fingerprint !== pending.fingerprint) throw new Error('SFTP_HOST_KEY_INVALID')
        if (this.changing || this.workflow.busy || this.scanning) throw new Error('WORKSPACE_BUSY')
        const { trustHostKey } = await import('../filesystem/sftp.ts')
        await trustHostKey(this.knownHosts, pending.profile, pending.keyType, pending.key)
        this.pendingHostKey = null
        await this.connect(pending.profile, pending.secret, pending.remember)
        return publicPreferences(this.preferences)
    }

    async disconnectRemote(): Promise<void> {
        this.cancelPendingConnect()
        await this.exclusive(async () => {
            // Disconnect sticks: the next launch no longer reconnects on its own. The profile and secret stay for Connect.
            if (this.preferences.workspace === 'sftp') this.preferences = await this.main.updateSettings({ workspace: 'local' })
            this.pendingHostKey = null
            if (!this.remoteFileSystem) return
            const previous = this.remoteFileSystem
            this.remoteFileSystem = null
            this.remoteIdentity = null
            previous.close()
            // A local analysis does not depend on the session.
            if (this.side === 'local') return
            this.unavailable = false
            this.switchWorkspace(null)
        })
    }

    /** Lists any folder of the connected server, above the starting folder too, through SFTP only. */
    async browseRemote(directory: unknown): Promise<RemoteListing> {
        const fs = this.remoteFileSystem
        if (!fs) throw new Error('SFTP_DISCONNECTED')
        const folder = remoteFolderPath(directory)
        const browser = await Workspace.open(folder, fs, this.remoteScope, true).catch(error => { throw this.folderError(error) })
        const listed = await browser.list('')
        const sorted = (type: 'folder' | 'file') => listed.filter(entry => entry.type === type && (type === 'folder' || videoExtension.test(entry.name)))
            .map(entry => ({ name: entry.name, path: path.posix.join(browser.root, entry.name) }))
            .sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }))
        return { folder: browser.root, parent: remoteParent(browser.root), entries: sorted('folder'), files: sorted('file') }
    }

    async remoteFolders(directory: unknown): Promise<DirectoryEntry[]> {
        return (await this.browseRemote(directory)).entries
    }

    /** Remembers where browsing starts on the server. The analysed folder does not change. */
    async setStartingFolder(directory: unknown): Promise<Preferences> {
        return this.exclusive(async () => {
            await this.rememberStart(directory)
            return publicPreferences(this.preferences)
        })
    }

    /** Older contract: remembers the starting folder and analyses it. */
    async remoteRoot(directory: unknown): Promise<Preferences> {
        return this.exclusive(async () => {
            const workspace = await this.rememberStart(directory)
            this.switchWorkspace(workspace)
            return publicPreferences(this.preferences)
        })
    }

    private async rememberStart(directory: unknown): Promise<Workspace> {
        const remote = this.preferences.remote
        const fs = this.remoteFileSystem
        if (!remote) throw new Error('SFTP_PROFILE_INVALID')
        if (!fs) throw new Error('SFTP_DISCONNECTED')
        const workspace = await Workspace.open(remoteFolderPath(directory), fs, this.remoteScope, true).catch(error => { throw this.folderError(error) })
        if (fs !== this.remoteFileSystem) throw new Error('SFTP_DISCONNECTED')
        this.preferences = await this.main.updateSettings({ remote: { ...remote, root: workspace.root } })
        if (fs !== this.remoteFileSystem) throw new Error('SFTP_DISCONNECTED')
        return workspace
    }

    async folders(folder: unknown): Promise<DirectoryEntry[]> {
        return this.activeWorkspace().directories(relativePath(folder, 'FOLDER_UNAVAILABLE'))
    }

    async mediaFiles(input: unknown): Promise<DirectoryEntry[]> {
        const folder = relativePath(input, 'FOLDER_UNAVAILABLE')
        return (await this.activeWorkspace().list(folder))
            .filter(entry => entry.type === 'file' && videoExtension.test(entry.name))
            .map(entry => ({ name: entry.name, path: joinRelative(folder, entry.name) }))
            .sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }))
    }

    async chooseLocalInputs(files: unknown): Promise<string[]> {
        if (typeof files !== 'boolean' || this.active?.remote || (!this.active && this.preferences.workspace === 'sftp')) throw new Error('IPC_FORBIDDEN')
        return this.exclusive(async () => {
            // A malformed request or a remote folder: refuse it without treating the folder as lost.
            if (this.active?.remote) throw new Error('IPC_FORBIDDEN')
            const chosen = await this.main.openDialog(files ? 'files' : 'folder', this.active?.root ?? this.localStart())
            if (!chosen.length) return []
            if (!chosen.every(item => path.isAbsolute(item))) throw new Error('UNSAFE_PATH')
            // A choice outside the analysed folder moves the analysis to the folder holding it.
            const holder = files ? path.dirname(chosen[0]!) : chosen[0]!
            const outside = !this.active || chosen.some(item => !insideFolder(this.active!.root, item, false))
            if (outside) {
                if (files && chosen.some(item => path.dirname(item) !== holder)) throw new Error('UNSAFE_PATH')
                await this.openLocal(holder, true, false)
            }
            const workspace = this.activeWorkspace()
            const validated: string[] = []
            for (const item of chosen) {
                const relative = path.relative(workspace.root, item).split(path.sep).join('/')
                const checked = await workspace.inspect(relative)
                if (files ? checked?.type !== 'file' || !videoExtension.test(relative) : checked?.type !== 'folder') throw new Error('FILE_UNAVAILABLE')
                validated.push(await workspace.canonical(relative) ?? relative)
            }
            return validated
        })
    }

    /** Older contract: selects one folder relative to the current folder; the library stays in the current destination. */
    async selectFolder(input: unknown): Promise<WorkspaceState> {
        const folder = relativePath(input, 'FOLDER_UNAVAILABLE')
        await this.exclusive(async () => {
            const workspace = this.activeWorkspace()
            if ((await workspace.inspect(folder))?.type !== 'folder' || workspace !== this.active) throw new Error('FOLDER_UNAVAILABLE')
            const spelled = await workspace.canonical(folder) ?? folder
            await this.select(this.side, [{ path: workspace.absolute(spelled), kind: 'folder' }], this.destinationPath() ?? workspace.root)
        })
        return this.workspace()
    }

    /** Older contract: relative form of addItems (add) or of a new selection; the library stays in the current destination. */
    async selectInputs(input: unknown, add: unknown): Promise<WorkspaceState> {
        const list = paths(input, 'FOLDER_UNAVAILABLE', 10_000).map(item => relativePath(item))
        if (!list.length || typeof add !== 'boolean') throw new Error('FOLDER_UNAVAILABLE')
        await this.exclusive(async () => {
            const workspace = this.activeWorkspace()
            const proposed: AnalysisItemRef[] = []
            for (const item of new Set(list)) {
                const info = await workspace.inspect(item)
                if (!info || (info.type !== 'folder' && (info.type !== 'file' || !videoExtension.test(item)))) throw new Error('FILE_UNAVAILABLE')
                proposed.push({ path: workspace.absolute(await workspace.canonical(item) ?? item), kind: info.type === 'folder' ? 'folder' : 'file' })
            }
            if (workspace !== this.active) throw new Error('WORKSPACE_UNAVAILABLE')
            const { items } = mergeItems(add ? this.items : [], proposed, workspace.remote)
            await this.select(this.side, items, this.destinationPath() ?? workspace.root)
        })
        return this.workspace()
    }

    async clearInputs(): Promise<WorkspaceState> {
        return this.clearItems()
    }

    // Scan and matching

    async scan(): Promise<string> {
        this.ensureIdle()
        if (!this.items.length) throw new Error('INPUT_FOLDER_REQUIRED')
        if (this.destinationRequired) throw new Error('DESTINATION_REQUIRED')
        if (this.destinationError) throw new Error(this.destinationError)
        // Items that were missing are checked again below; an item on another volume stays refused.
        for (const [key, code] of this.itemErrors) if (code === 'ITEM_UNAVAILABLE') this.itemErrors.delete(key)
        const refusal = [...this.itemErrors.values()][0]
        if (refusal) throw new Error(refusal)
        const workspace = this.activeWorkspace()
        const sources: ScanSource[] = (workspace.bounds?.items ?? []).map(item => ({ path: item.path, folder: item.folder }))
        if (!sources.length) throw new Error('INPUT_FOLDER_REQUIRED')
        this.resetWorkflow()
        const request = new AbortController()
        this.scanning = request
        this.signals.progress(2)
        try {
            // Every item must still be there: a missing one is named rather than failing the whole scan without a reason.
            const view = workspace.snapshot()
            for (const source of sources) {
                const info = await view.inspect(source.path).catch(() => null)
                if (info?.type === (source.folder ? 'folder' : 'file')) continue
                const item = this.items.find(entry => relativeInside(workspace.root, entry.path, workspace.remote) === source.path)
                if (item && workspace === this.active) this.itemErrors.set(absoluteKey(item.path, workspace.remote), 'ITEM_UNAVAILABLE')
                throw new Error('ITEM_UNAVAILABLE')
            }
            // The serial mode provides a repeatable comparison for profiling.
            const concurrency = this.options.serialScan ? 1 : workspace.remote ? 16 : workspace.network ? 8 : 32
            const result = await scanWorkspace(workspace, '', [], request.signal,
                progress => this.signals.emit('scan-progress', progress), concurrency, sources)
            request.signal.throwIfAborted()
            this.workflow.scan = result
            await this.journal.scanResult(workspace, 'SCAN_COMPLETED', { files: String(result.rows.length), warnings: String(result.warnings.length) },
                null, this.subject()).catch(error => this.signals.log('journal: ' + errorCodeOf(error)))
            // Rows are ready: the renderer shows them while TMDB lookups stream in.
            this.startMatching(result, null)
            return JSON.stringify(result)
        } catch (error) {
            if (!(error instanceof Error && error.name === 'AbortError') && !request.signal.aborted && errorCodeOf(error) !== 'ITEM_UNAVAILABLE') {
                await this.journal.scanResult(workspace, 'SCAN_FAILED', {}, 'OPERATION_FAILED').catch(() => {})
            }
            // A connection that drops reports itself instead of a plain cancellation.
            if (request.signal.aborted && request.signal.reason instanceof Error && /^[A-Z_]+$/u.test(request.signal.reason.message)) throw request.signal.reason
            throw error
        } finally {
            if (this.scanning === request) this.scanning = null
            this.signals.progress(-1)
        }
    }

    async cancelScan(): Promise<void> { this.scanning?.abort() }

    async cancelMatching(): Promise<void> { this.matching?.controller.abort() }

    async retryMatching(scanId: unknown, groups: unknown): Promise<void> {
        const scan = this.workflow.scan
        if (!scan || scan.id !== scanId) throw new Error('STALE_SCAN')
        const wanted = paths(groups, 'PATTERN_INVALID', 10_000)
        this.startMatching(scan, wanted.length ? new Set(wanted) : null)
    }

    private startMatching(scan: ScanResult, only: Set<string> | null): void {
        this.matching?.controller.abort()
        const controller = new AbortController()
        const job = { controller, scan: scan.id }
        this.matching = job
        const representatives = new Map<string, MediaRow>()
        for (const row of scan.rows) if (!row.ignored && !representatives.has(row.group) && (!only || only.has(row.group))) representatives.set(row.group, row)
        const queue = [...representatives.values()]
        const total = queue.length
        const client = this.options.client
        // One search per query and one details request per series for the whole job, as matchInventory does for a batch.
        const searches = new Map<string, Promise<Candidate[]>>()
        const facade = {
            search: (query: string, kind: 'series' | 'movie', year: number | null, signal?: AbortSignal) => {
                const key = kind + ':' + query.toLowerCase() + ':' + (year ?? '')
                const found = searches.get(key) ?? client.search(query, kind, year, signal)
                searches.set(key, found)
                return found
            },
            details: (candidate: Candidate, order: Order, group: string) => this.cachedDetails(candidate, order, group),
        } as unknown as TmdbClient
        let done = 0
        let buffer: MatchResult[] = []
        let last = 0
        const publish = (finished: boolean, error: string | null = null) => {
            if (this.matching !== job && !finished) return
            const retryAt = client.quotaRetryAt
            const value: MatchProgress = { scan: scan.id, done, total, finished, matches: buffer, ...(retryAt > Date.now() ? { retryAt } : {}), ...(error ? { error } : {}) }
            buffer = []
            last = performance.now()
            this.signals.emit('match-progress', value)
        }
        const stopQuota = client.onQuotaPause(() => publish(false))
        const worker = async () => {
            for (let row = queue.shift(); row; row = queue.shift()) {
                controller.signal.throwIfAborted()
                const [match] = await matchInventory([row], facade, controller.signal, () => {})
                controller.signal.throwIfAborted()
                if (match) buffer.push(matchResult(match))
                done++
                if (performance.now() - last >= 80) publish(false)
            }
        }
        publish(false)
        void Promise.all(Array.from({ length: Math.min(4, total) }, worker)).then(
            () => publish(true),
            error => publish(true, controller.signal.aborted ? 'MATCHING_CANCELLED' : errorCodeOf(error)),
        ).finally(() => {
            stopQuota()
            if (this.matching === job) this.matching = null
        })
    }

    /** Shared by matching, the review screen and plans, so it never takes one caller's abort signal. */
    private cachedDetails(candidate: Candidate, order: Order, group: string, page = false): Promise<SeriesDetails> {
        // Matching never needs a film's page; the interface asks for it (`page`) to show its translated overview.
        if (!page && candidate.kind === 'movie' && order === 'aired' && !group) return Promise.resolve({ identity: candidate, groups: [], episodes: [] })
        const key = [candidate.kind, candidate.id, order, group].join(':')
        const cached = this.details.get(key)
        if (cached) return cached
        const loaded = this.options.client.details(candidate, order, group)
        this.details.set(key, loaded)
        // A failed lookup is not remembered; a successful one is reused until the host restarts.
        loaded.catch(() => { if (this.details.get(key) === loaded) this.details.delete(key) })
        if (this.details.size > 500) this.details.delete(this.details.keys().next().value!)
        return loaded
    }

    async fileTags(relative: unknown): Promise<ReturnType<typeof parseFilename>['tags']> {
        const wanted = text(relative, 'FILE_UNAVAILABLE')
        const row = this.workflow.scan?.rows.find(item => item.path === wanted)
        return row ? parseFilename(row.path.split('/').at(-1) ?? '').tags : []
    }

    async validatePattern(id: unknown, serializedEdits: unknown): Promise<string> {
        const scanId = identifier(id, 'STALE_SCAN')
        const raw = text(serializedEdits, 'PATTERN_INVALID', 256 * 1024 * 1024)
        let edits: unknown
        try { edits = JSON.parse(raw) } catch { throw new Error('PATTERN_INVALID') }
        if (!Array.isArray(edits)) throw new Error('PATTERN_INVALID')
        return JSON.stringify(this.workflow.validate(scanId, edits as MediaRow[]))
    }

    // TMDB

    async search(query: unknown, kind: unknown, year: unknown): Promise<Candidate[]> {
        const words = text(query, 'TMDB_QUERY_INVALID', 300)
        if (!['series', 'movie', 'both'].includes(kind as string)) throw new Error('TMDB_QUERY_INVALID')
        if (year !== null && (!Number.isSafeInteger(year) || (year as number) < 1800 || (year as number) > 2200)) throw new Error('TMDB_QUERY_INVALID')
        return this.options.client.search(words, kind as 'series' | 'movie' | 'both', year as number | null)
    }

    async detailsOf(candidate: unknown, order: unknown, group: unknown): Promise<SeriesDetails> {
        return this.cachedDetails(candidateOf(candidate), orderOf(order), text(group ?? '', 'TMDB_ORDER_INVALID', 200), true)
    }

    async gateway(): Promise<string> { return this.options.client.status() }

    // Plans

    async plan(review: unknown, choices: unknown, excluded: unknown): Promise<Plan> {
        this.ensureIdle()
        const id = identifier(review, 'PATTERN_NOT_VALIDATED')
        const chosen = choicesOf(choices)
        const omitted = paths(excluded, 'PATTERN_INVALID')
        this.planning?.abort()
        const controller = new AbortController()
        this.planning = controller
        try {
            const workspace = this.activeWorkspace()
            return withRemoval(workspace, await describeCompeting(workspace, await this.workflow.plan(workspace, id, chosen, omitted,
                (candidate, order, group) => this.cachedDetails(candidate, order, group), {
                    signal: controller.signal,
                    onProgress: (done, total) => {
                        if (this.planning !== controller) return
                        this.signals.emit('plan-progress', { done, total })
                        this.signals.progress(total ? done / total : 2)
                    },
                })))
        } catch (error) {
            if (controller.signal.aborted) throw new Error('PLAN_CANCELLED')
            throw error
        } finally {
            if (this.planning === controller) {
                this.planning = null
                this.signals.progress(-1)
            }
        }
    }

    async cancelPlan(): Promise<void> { this.planning?.abort() }

    async resolveConflict(planId: unknown, source: unknown, resolution: unknown): Promise<Plan> {
        const id = identifier(planId, 'STALE_PLAN')
        const file = text(source, 'STALE_PLAN')
        if (!answers.includes(resolution as ConflictAnswer)) throw new Error('PLAN_BLOCKED')
        return this.exclusive(async () => {
            const workspace = this.workflow.workspaceOf(id)
            return this.inRunFolder(workspace, async () => withRemoval(workspace, await describeCompeting(workspace, await this.workflow.resolve(id, file, resolution as ConflictAnswer))))
        })
    }

    async omitOperation(planId: unknown, source: unknown): Promise<Plan> {
        this.ensureIdle()
        const id = identifier(planId, 'STALE_PLAN')
        const workspace = this.workflow.workspaceOf(id)
        const omitted = this.workflow.omit(id, text(source, 'STALE_PLAN'))
        return this.inRunFolder(workspace, async () => withRemoval(workspace, await describeCompeting(workspace, omitted)))
    }

    async execute(planId: unknown): Promise<RunEntry> {
        this.ensureIdle()
        const { plan, resumes, workspace } = this.workflow.approvedRun(identifier(planId, 'PLAN_NOT_VALIDATED'))
        const resumed = resumes ? await this.journal.run(resumes) : undefined
        // Resuming an interrupted undo is still an undo of the same run.
        const about = resumed ? {
            ...(resumed.undoes ? { undoes: resumed.undoes } : {}), ...(resumed.subject !== undefined ? { subject: resumed.subject } : {}),
        } : { subject: this.subject() }
        const result = await this.running(() => this.inRunFolder(workspace, () => this.journal.execute(workspace, plan, run => this.deliver(run),
            // No trash on a server nor on a network share: copies set aside there are deleted or backed up instead.
            workspace.remote || workspace.network ? undefined : file => this.main.trash(file), about)))
        const here = this.isActive(workspace)
        if (here) this.workflow.recordExecution(result)
        if (resumes && result.status === 'finished') {
            // The interrupted run is finished by this one: it no longer offers to resume nor shows as failed.
            await this.journal.resumed(resumes, result.id).catch(error => this.signals.log('journal: ' + errorCodeOf(error)))
            const original = resumed?.undoes ? await this.journal.run(resumed.undoes) : undefined
            if (original && original.status !== 'undone') {
                const complete = await this.journal.fullyUndone(workspace, original)
                await this.journal.undoFinished(original.id, complete).catch(error => this.signals.log('journal: ' + errorCodeOf(error)))
            }
        }
        if (here) this.followRun(result)
        // The folder tree changed on disk: views listing folders read them again.
        if (result.completed.length) this.signals.emit('folders-change', null)
        return result
    }

    async history(): Promise<RunSummary[]> {
        return this.journal.summaries(await this.legacyHistory())
    }

    async historyRun(id: unknown): Promise<RunEntry> {
        const wanted = identifier(id, 'RUN_UNAVAILABLE')
        const run = await this.journal.run(wanted, await this.legacyHistory())
        if (!run) throw new Error('RUN_UNAVAILABLE')
        return run
    }

    async clearHistory(): Promise<void> {
        await this.exclusive(() => this.journal.clear())
    }

    async dismissRun(id: unknown): Promise<void> {
        const wanted = identifier(id, 'RUN_UNAVAILABLE')
        await this.exclusive(() => this.journal.dismiss(wanted))
    }

    /** Prepares putting a run's files back, in that run's own folder, whatever folder is analysed now. */
    async rollbackPlan(id: unknown): Promise<Plan> {
        this.ensureIdle()
        const runId = identifier(id, 'ROLLBACK_UNAVAILABLE')
        const active = this.active
        // Runs of the original application are read relative to the analysed folder.
        const legacy = runId.startsWith('legacy-plan:') ? await this.journal.run(runId, await this.legacyHistory()) : undefined
        if (legacy && active !== this.active) throw new Error('STALE_PLAN')
        const run = legacy ?? await this.journal.run(runId)
        if (!run) throw new Error('ROLLBACK_UNAVAILABLE')
        const workspace = await this.runWorkspace(run, 'ROLLBACK_UNAVAILABLE')
        return this.inRunFolder(workspace, async () => withRemoval(workspace, await this.workflow.prepareRollback(workspace, this.journal, runId, legacy)))
    }

    /** Prepares finishing an interrupted run, in that run's own folder. */
    async resumePlan(id: unknown): Promise<Plan> {
        const runId = identifier(id, 'RESUME_UNAVAILABLE')
        return this.exclusive(async () => {
            const run = await this.journal.run(runId)
            if (!run) throw new Error('RESUME_UNAVAILABLE')
            const workspace = await this.runWorkspace(run, 'RESUME_UNAVAILABLE')
            return this.inRunFolder(workspace, async () => withRemoval(workspace, await this.workflow.prepareResume(workspace, this.journal, runId)))
        })
    }

    async rollback(id: unknown): Promise<RunEntry> {
        this.ensureIdle()
        const { plan, runId, omitted, workspace } = this.workflow.approvedRollback(identifier(id, 'PLAN_NOT_VALIDATED'))
        const result = await this.running(() => this.inRunFolder(workspace, () => this.journal.execute(workspace, plan, run => this.deliver(run), undefined, { undoes: runId })))
        // A partial restore keeps the run restorable so the remaining files can be restored later.
        if (result.status === 'finished') await this.journal.undoFinished(runId, !omitted && !plan.excluded.length)
        if (this.isActive(workspace)) this.followRun(result)
        // The folder tree changed on disk: views listing folders read them again.
        if (result.completed.length) this.signals.emit('folders-change', null)
        return result
    }

    // Shell

    async reveal(input: unknown): Promise<void> {
        const relative = relativePath(input)
        const workspace = this.activeWorkspace()
        if (workspace.remote || !await workspace.inspect(relative)) throw new Error('FILE_UNAVAILABLE')
        await this.main.reveal(workspace.absolute(relative))
    }

    async openVideo(input: unknown): Promise<void> {
        const relative = relativePath(input)
        const workspace = this.activeWorkspace()
        const info = videoExtension.test(relative) ? await workspace.inspect(relative) : null
        if (info?.type !== 'file') throw new Error('FILE_UNAVAILABLE')
        const file = workspace.absolute(relative)
        // The system player cannot open a server's file: it gets an address on this computer that streams it.
        await this.main.openPath(workspace.remote ? await this.player.prepare(workspace.fs, file, info.size) : file)
    }

    async copyMediaPath(input: unknown): Promise<void> {
        const relative = relativePath(input)
        const workspace = this.activeWorkspace()
        if ((await workspace.inspect(relative))?.type !== 'file') throw new Error('FILE_UNAVAILABLE')
        await this.main.copyText(workspace.absolute(relative))
    }

    /** Absolute paths of table rows, kept to the analysis bounds (or a run's own bounds) and written to the clipboard. */
    async copyPaths(entries: unknown, run?: unknown): Promise<number> {
        const workspace = run === undefined || run === null ? this.activeWorkspace() : await this.runWorkspace(await this.historyRun(run), 'RUN_UNAVAILABLE')
        const lines = pathLines(workspace, entries)
        await this.main.copyText(lines.join(process.platform === 'win32' ? '\r\n' : '\n'))
        return lines.length
    }

    /** Maps a failure to the code the renderer receives and reacts to a workspace that disappeared. */
    failure(error: unknown, method: string): string {
        if (error instanceof Error && error.name === 'AbortError') return method === 'scan' ? 'SCAN_CANCELLED' : 'OPERATION_CANCELLED'
        const code = errorCodeOf(error)
        if (code === 'OPERATION_FAILED') this.signals.log(`${method}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
        if (code === 'WORKSPACE_UNAVAILABLE' && this.active && !this.workflow.busy) this.lose()
        return code
    }

    // Internals

    private get knownHosts(): string { return path.join(this.options.config, 'known_hosts') }

    private activeWorkspace(): Workspace {
        if (!this.active) throw new Error('WORKSPACE_UNAVAILABLE')
        return this.active
    }

    private isActive(workspace: Workspace): boolean {
        return workspace === this.active || (this.active !== null && workspace.scope === this.active.scope)
    }

    /** Where the local folder dialog opens: the last local folder. */
    private localStart(): string | undefined {
        return this.preferences.lastLocalFolder ?? undefined
    }

    /**
     * The last local folder while it is there, for the welcome shortcut. Checked at most every few seconds and never
     * longer than a second, so an unplugged network share cannot hold the window; a missing folder is simply not offered.
     */
    private lastLocalFolder(): Promise<string | null> {
        const folder = this.preferences.lastLocalFolder
        if (!folder) return Promise.resolve(null)
        const now = Date.now()
        if (this.lastFolderCheck?.folder !== folder || now - this.lastFolderCheck.at > lastFolderRecheck) {
            const present = new Promise<boolean>(resolve => {
                const timer = setTimeout(() => resolve(false), 1000)
                timer.unref?.()
                this.local.info(folder).then(info => resolve(info?.type === 'folder'), () => resolve(false)).finally(() => clearTimeout(timer))
            })
            this.lastFolderCheck = { folder, at: now, present }
        }
        return this.lastFolderCheck.present.then(present => present ? folder : null)
    }

    /** A folder that cannot be opened for browsing or analysis: never mistaken for the loss of the analysed folder. */
    private folderError(error: unknown): Error {
        const code = errorCodeOf(error)
        return new Error(code === 'WORKSPACE_UNAVAILABLE' ? 'FOLDER_UNAVAILABLE' : code)
    }

    /** Errors of another folder than the analysed one must not drop the analysed folder. */
    private async inRunFolder<T>(workspace: Workspace, action: () => Promise<T>): Promise<T> {
        try { return await action() } catch (error) {
            if (!this.isActive(workspace) && errorCodeOf(error) === 'WORKSPACE_UNAVAILABLE') throw new Error('RUN_FOLDER_UNAVAILABLE')
            throw error
        }
    }

    /**
     * Opens the locations a run was bounded to: its folder, checked to still be the same folder (and, for SFTP, on the
     * same connected server), limited to the run's destination and sources, each checked to still be there.
     * RUN_FOLDER_UNAVAILABLE: a location is gone or now resolves elsewhere. RUN_SERVER_REQUIRED: connect first.
     */
    private async runWorkspace(run: RunEntry, unknownCode: string): Promise<Workspace> {
        let workspace: Workspace
        if (this.active && this.active.scope === run.workspace) workspace = this.active
        else {
            const location = locationOf(run.workspace)
            if (!location) throw new Error(unknownCode)
            if (location.kind === 'local') {
                workspace = await Workspace.open(location.folder, this.local).catch(() => { throw new Error('RUN_FOLDER_UNAVAILABLE') })
            } else {
                const fs = this.remoteFileSystem
                const scope = sftpScope(location.connection!)
                if (!fs || this.remoteScope !== scope) throw new Error('RUN_SERVER_REQUIRED')
                workspace = await Workspace.open(location.folder, fs, scope, true).catch(error => {
                    const code = errorCodeOf(error)
                    throw new Error(code === 'WORKSPACE_UNAVAILABLE' || code === 'FOLDER_UNAVAILABLE' ? 'RUN_FOLDER_UNAVAILABLE' : code)
                })
            }
            if (workspace.scope !== run.workspace) throw new Error('RUN_FOLDER_UNAVAILABLE')
        }
        return this.runBounds(workspace, run)
    }

    /** The run's own destination and sources inside its folder. Runs recorded before selections may touch their whole folder. */
    private async runBounds(workspace: Workspace, run: RunEntry): Promise<Workspace> {
        if (run.destination === undefined || !run.sources) return workspace.withBounds(null)
        const remote = workspace.remote
        const library = relativeInside(workspace.root, run.destination, remote)
        const items = run.sources.map(source => ({ path: relativeInside(workspace.root, source.path, remote), folder: source.kind === 'folder' }))
        if (library === null || items.some(item => item.path === null)) throw new Error('RUN_FOLDER_UNAVAILABLE')
        let bounded: Workspace
        try { bounded = workspace.withBounds({ library, items: items as { path: string; folder: boolean }[] }) } catch { throw new Error('RUN_FOLDER_UNAVAILABLE') }
        const view = bounded.snapshot()
        const present = async (relative: string, type: 'folder' | 'file') => (await view.inspect(relative).catch(() => null))?.type === type
        if (!await present(library, 'folder')) throw new Error('RUN_FOLDER_UNAVAILABLE')
        const done = new Set(run.completed)
        const removed = new Set(run.operations.filter(step => step.action === 'remove-folder' && done.has(step.source)).map(step => workspace.pathKey(step.source)))
        for (const item of items as { path: string; folder: boolean }[]) {
            if (await present(item.path, item.folder ? 'folder' : 'file')) continue
            // Moved, emptied and removed, or renamed "[TRI]…" by the run itself: the folder holding it must still be there.
            // A folder the run emptied and removed is looked for one level up, as long as the run removed that one too.
            let holder = parentOf(item.path)
            while (holder && removed.has(workspace.pathKey(holder))) holder = parentOf(holder)
            if (item.path === '' || !await present(holder, 'folder')) throw new Error('RUN_FOLDER_UNAVAILABLE')
        }
        return bounded
    }

    /** Opens a local folder as the analysed folder and remembers it as the last local folder. An SFTP session stays open. */
    private async openLocal(folder: string, remember: boolean, whole: boolean): Promise<void> {
        const workspace = await Workspace.open(localFolderPath(folder), this.local).catch(error => { throw this.folderError(error) })
        if (remember) this.preferences = await this.main.updateSettings({ workspace: 'local', lastLocalFolder: workspace.root })
        this.pendingHostKey = null
        this.switchWorkspace(workspace)
        if (whole) await this.select('local', [{ path: workspace.root, kind: 'folder' }], null)
    }

    /** The side in use is the one the next launch opens: 'sftp' reconnects to the remembered server. */
    private async rememberSide(side: 'local' | 'sftp'): Promise<void> {
        if (this.preferences.workspace !== side) this.preferences = await this.main.updateSettings({ workspace: side })
    }

    /** Absolute destination of the analysis, or null while there is none. */
    private destinationPath(): string | null {
        if (this.destinationRequired) return null
        const current = this.active
        if (current?.bounds) return current.absolute(current.library)
        return this.chosenDestination
    }

    /** What History calls the analysis: its only item, or its destination. */
    private subject(): string {
        if (this.items.length === 1) return this.items[0]!.path
        return this.destinationPath() ?? this.active?.root ?? ''
    }

    private itemStates(): AnalysisItem[] {
        const current = this.active
        const remote = this.side === 'sftp'
        const rows = this.workflow.scan?.rows ?? null
        const relatives = this.items.map(item => current ? relativeInside(current.root, item.path, remote) : null)
        // Rows per item, counted once over the scan: each row climbs its folders until it meets a selected one.
        const counts = new Map<string, number>()
        if (rows && current) {
            const keyed = new Map<string, string>()
            for (const [index, item] of this.items.entries()) {
                const relative = relatives[index]
                if (relative !== null) keyed.set((item.kind === 'folder' ? 'd:' : 'f:') + current.pathKey(relative!), item.path)
            }
            for (const row of rows) {
                let owner = keyed.get('f:' + current.pathKey(row.path))
                for (let folder = parentOf(row.path); !owner; folder = parentOf(folder)) {
                    owner = keyed.get('d:' + current.pathKey(folder))
                    if (!folder) break
                }
                if (owner) counts.set(owner, (counts.get(owner) ?? 0) + 1)
            }
        }
        return this.items.map((item, index) => ({
            path: item.path, kind: item.kind, name: itemName(item.path, remote), relative: relatives[index] ?? null,
            files: rows ? counts.get(item.path) ?? 0 : null, error: this.itemErrors.get(absoluteKey(item.path, remote)) ?? null,
        }))
    }

    /** One untrusted path, checked and resolved on disk: a folder, or a video file. */
    private async resolveItem(value: unknown, side: 'local' | 'sftp', fs: FileSystem): Promise<AnalysisItemRef> {
        const checked = side === 'sftp' ? remoteFolderPath(value) : localFolderPath(value)
        let resolved: string
        let info
        try {
            resolved = await fs.real(checked)
            info = await fs.info(resolved)
        } catch (error) {
            const code = translateError(error, 'ITEM_UNAVAILABLE').message
            throw new Error(code === 'FOLDER_UNAVAILABLE' || code === 'OPERATION_FAILED' ? 'ITEM_UNAVAILABLE' : code)
        }
        if (info?.type === 'folder') return { path: resolved, kind: 'folder' }
        if (info?.type === 'file' && videoExtension.test(resolved)) return { path: resolved, kind: 'file' }
        throw new Error(info ? 'FILE_UNSUPPORTED' : 'ITEM_UNAVAILABLE')
    }

    /** Adds checked items on one side. An analysis has one side: items of the other side replace the selection. */
    private async addResolved(list: readonly unknown[], kind: 'local' | 'sftp', remember: boolean): Promise<ItemsChange> {
        if (kind === 'sftp' && !this.remoteFileSystem) throw new Error('SFTP_DISCONNECTED')
        const fs = kind === 'sftp' ? this.remoteFileSystem! : this.local
        const refusals: { index: number; path: string; error: string }[] = []
        const added: AnalysisItemRef[] = []
        let next = 0
        await Promise.all(Array.from({ length: Math.min(8, list.length) }, async () => {
            while (next < list.length) {
                const index = next++
                const value = list[index]
                try { added[index] = await this.resolveItem(value, kind, fs) } catch (error) {
                    refusals.push({ index, path: typeof value === 'string' ? value.slice(0, maxPath) : '', error: errorCodeOf(error, 'UNSAFE_PATH') })
                }
            }
        }))
        if (fs !== (kind === 'sftp' ? this.remoteFileSystem : this.local)) throw new Error('SFTP_DISCONNECTED')
        const refused = refusals.sort((a, b) => a.index - b.index).map(({ path: item, error }) => ({ path: item, error }))
        const accepted = added.filter(Boolean)
        if (accepted.length) {
            const same = kind === this.side
            const { items } = mergeItems(same ? this.items : [], accepted, kind === 'sftp')
            await this.select(kind, items, same ? this.chosenDestination : null)
            await this.rememberSide(kind)
            // Where the folder dialog opens next time and where links resolve.
            const destination = this.chosenDestination ?? commonHolder(items, kind === 'sftp')
            if (remember && kind === 'local' && destination && destination !== this.preferences.lastLocalFolder) {
                this.preferences = await this.main.updateSettings({ lastLocalFolder: destination })
            }
        }
        return { state: await this.workspace(), refused }
    }

    /** Checks and applies a destination the user picked (null: the default one). */
    private async applyDestination(input: unknown): Promise<void> {
        const side = this.side
        if (input === null) { await this.select(side, this.items, null); return }
        const remote = side === 'sftp'
        const checked = remote ? remoteFolderPath(input) : localFolderPath(input)
        const fs = remote ? this.remoteFileSystem : this.local
        if (!fs) throw new Error('SFTP_DISCONNECTED')
        const opened = await Workspace.open(checked, fs, remote ? this.remoteScope : 'local', remote).catch(error => {
            const code = errorCodeOf(error)
            throw new Error(code === 'WORKSPACE_UNAVAILABLE' || code === 'FOLDER_UNAVAILABLE' ? 'DESTINATION_UNAVAILABLE' : code)
        })
        if (fs.writable && !await fs.writable(opened.root)) throw new Error('DESTINATION_READ_ONLY')
        if (remote && fs !== this.remoteFileSystem) throw new Error('SFTP_DISCONNECTED')
        await this.select(side, this.items, opened.root)
    }

    /**
     * Makes `items` and `chosen` (null: the default destination) the analysis. The workspace becomes the deepest folder
     * holding the destination and every item that shares a folder with it, bounded to exactly those. Items on another
     * drive or share than the destination are kept with ITEM_OTHER_VOLUME; items sharing no folder at all, without a
     * chosen destination, leave the destination to choose. Every change starts the workflow again.
     */
    private async select(side: 'local' | 'sftp', items: AnalysisItemRef[], chosen: string | null): Promise<void> {
        const remote = side === 'sftp'
        const fs = remote ? this.remoteFileSystem : this.local
        if (!fs) throw new Error('SFTP_DISCONNECTED')
        const destination = chosen ?? await defaultDestination(items, remote, fs)
        if (remote && fs !== this.remoteFileSystem) throw new Error('SFTP_DISCONNECTED')
        const errors = new Map<string, string>()
        let destinationError: string | null = null
        let workspace = this.active?.remote === remote ? this.active : null
        if (destination && items.length) {
            const holders: string[] = []
            for (const item of items) {
                const holder = holderOf(item, remote)
                if (commonFolder([destination, holder], remote) === null) errors.set(absoluteKey(item.path, remote), 'ITEM_OTHER_VOLUME')
                else holders.push(holder)
            }
            const root = commonFolder([destination, ...holders], remote)
            if (root === null) throw new Error('DESTINATION_UNAVAILABLE')
            const opened = await Workspace.open(root, fs, remote ? this.remoteScope : 'local', remote).catch(error => { throw this.folderError(error) })
            if (remote && fs !== this.remoteFileSystem) throw new Error('SFTP_DISCONNECTED')
            const library = relativeInside(opened.root, destination, remote)
            if (library === null) throw new Error('DESTINATION_UNAVAILABLE')
            const bounded: { path: string; folder: boolean }[] = []
            const view = opened.snapshot()
            for (const item of items) {
                const key = absoluteKey(item.path, remote)
                if (errors.has(key)) continue
                const relative = relativeInside(opened.root, item.path, remote)
                const info = relative === null ? null : await view.inspect(relative).catch(() => null)
                if (relative === null || info?.type !== item.kind) { errors.set(key, 'ITEM_UNAVAILABLE'); continue }
                bounded.push({ path: relative, folder: item.kind === 'folder' })
            }
            if ((await view.inspect(library).catch(() => null))?.type !== 'folder') throw new Error('DESTINATION_UNAVAILABLE')
            workspace = opened.withBounds({ library, items: bounded })
            // The default destination is checked like a chosen one: it must accept the library.
            destinationError = fs.writable && !await fs.writable(opened.absolute(library)) ? 'DESTINATION_READ_ONLY' : null
        } else workspace = workspace?.withBounds(null) ?? null
        this.destinationError = destinationError
        this.side = side
        this.active = workspace
        if (workspace) this.unavailable = false
        this.items = items
        this.chosenDestination = chosen
        this.itemErrors = errors
        this.destinationRequired = items.length > 0 && !destination
        this.notice = null
        this.resetWorkflow()
    }

    private ensureIdle(): void {
        if (this.changing || this.workflow.busy || this.scanning || this.attempt) throw new Error('WORKSPACE_BUSY')
    }

    private async exclusive<T>(action: () => Promise<T>): Promise<T> {
        this.ensureIdle()
        this.changing = true
        try { return await action() } finally { this.changing = false }
    }

    private async running<T>(action: () => Promise<T>): Promise<T> {
        this.workflow.busy = true
        this.signals.busy(true)
        try { return await action() } finally {
            this.workflow.busy = false
            this.signals.busy(false)
            this.signals.progress(-1)
            if (this.lostDuringRun) {
                this.lostDuringRun = false
                this.switchWorkspace(null)
                this.signals.emit('workspace-change', 'SFTP_DISCONNECTED')
            }
        }
    }

    private deliver(run: RunEntry): void {
        const progress: ExecutionProgress = {
            id: run.id, completed: run.completed.length, total: run.operations.length, pending: run.pending, status: run.status,
            ...(run.blockedBy ? { blockedBy: run.blockedBy } : {}),
        }
        this.signals.progress(run.status === 'running' && progress.total ? progress.completed / progress.total : -1)
        this.signals.emit('execution-progress', progress)
    }

    /**
     * After a run of the current analysis: drops the items it processed (files moved, folders sorted or removed) and
     * keeps the same folder and destination, so the rows left from the scan still name the same files.
     */
    private followRun(run: RunEntry): void {
        const workspace = this.active
        if (!workspace?.bounds) return
        const processed = completedSources(run)
        const done = new Set(run.completed)
        let remaining = workspace.bounds.items.filter(item => !processed(item.path))
        for (const operation of run.operations) {
            if (operation.action !== 'rename-folder' || !done.has(operation.source) || !operation.destination) continue
            remaining = remaining.map(item => ({ ...item, path: renamedPath(item.path, operation.source, operation.destination) }))
        }
        const kept = new Set(remaining.map(item => workspace.pathKey(item.path)))
        this.items = this.items.filter(item => {
            const relative = relativeInside(workspace.root, item.path, workspace.remote)
            return relative === null || kept.has(workspace.pathKey(relative))
        })
        this.active = workspace.withBounds({ library: workspace.library, items: remaining })
        // The destination of this analysis stays where it was, default or not.
        if (this.chosenDestination === null && this.items.length) {
            const fallback = commonHolder(this.items, workspace.remote)
            if (fallback === null || absoluteKey(fallback, workspace.remote) !== absoluteKey(this.destinationPath() ?? '', workspace.remote)) {
                this.chosenDestination = this.destinationPath()
            }
        }
        // Nothing left to sort: the next selection starts from the welcome screen, with its own default destination.
        if (!this.items.length) this.chosenDestination = null
    }

    /** Runs recorded by the original application, merged into the history. */
    private async legacyHistory(): Promise<RunEntry[]> {
        const { legacyEvents, legacyRollbacks } = await import('../persistence/legacy.ts')
        const workspace = this.active
        const [events, plans] = await Promise.all([
            legacyEvents(this.options.config), workspace ? legacyRollbacks(this.options.config, workspace) : [],
        ])
        return [...events, ...plans]
    }

    private resetWorkflow(): void {
        this.matching?.controller.abort()
        this.matching = null
        this.planning?.abort()
        this.workflow.reset()
    }

    /** Opens another folder (or none): the selection and the destination start empty. */
    private switchWorkspace(workspace: Workspace | null): void {
        this.active = workspace
        this.side = (workspace ? workspace.remote : this.remoteFileSystem !== null) ? 'sftp' : 'local'
        if (workspace) this.unavailable = false
        this.items = []
        this.chosenDestination = null
        this.itemErrors = new Map()
        this.destinationRequired = false
        this.destinationError = null
        this.notice = null
        this.resetWorkflow()
    }

    private lose(): void {
        this.switchWorkspace(null)
        this.unavailable = true
        this.notice = 'WORKSPACE_UNAVAILABLE'
        this.signals.emit('workspace-change', 'WORKSPACE_UNAVAILABLE')
    }

    private cancelPendingConnect(): void {
        // The abandoned attempt closes its session when it settles; nothing waits for it.
        if (this.attempt) this.attempt.cancelled = true
        this.attempt = null
    }

    private async reconnectSaved(): Promise<void> {
        const remote = this.preferences.remote
        if (!remote) return
        try {
            await this.connect(remote, await this.main.secret(), false)
            this.notice = null
        } catch (error) {
            const code = errorCodeOf(error)
            if (code === 'SFTP_CONNECT_CANCELLED') {
                // The user gave up waiting, often to work locally: nothing to report and nothing on screen to reset.
                this.signals.emit('workspace-change', sessionChanged)
                return
            }
            this.unavailable = !this.active
            this.notice = /^SFTP_[A-Z_]+$/u.test(code) ? code : 'SFTP_CONNECTION_FAILED'
        }
        const link = this.pendingLink
        this.pendingLink = null
        if (link && this.active) await this.applyLink(link)
        else this.signals.emit('workspace-change', this.notice)
    }

    private async connect(profile: RemoteProfile, password: string, remember: boolean): Promise<void> {
        if (this.attempt) this.attempt.cancelled = true
        const attempt: Attempt = { cancelled: false, profile }
        this.attempt = attempt
        const identity: ConnectionIdentity = { host: profile.host, port: profile.port, username: profile.username }
        const scope = sftpScope(identity)
        let closed = false
        let sessionFileSystem: FileSystem | null = null
        try {
            const connector = this.options.connect ?? (await import('../filesystem/sftp.ts')).connectSftp
            let fs: FileSystem
            try {
                fs = await connector(profile, password, this.knownHosts, () => {
                    closed = true
                    if (sessionFileSystem && this.remoteFileSystem === sessionFileSystem) this.dropped()
                })
            } catch (error) {
                if (!attempt.cancelled && error instanceof Error && error.message === 'SFTP_HOST_KEY_CHANGED' && 'fingerprint' in error) {
                    const changed = error as Error & { host: string; keyType: string; key: string; fingerprint: string }
                    this.pendingHostKey = { host: changed.host, fingerprint: changed.fingerprint, keyType: changed.keyType, key: changed.key, profile, secret: password, remember }
                }
                throw attempt.cancelled ? new Error('SFTP_CONNECT_CANCELLED') : error
            }
            sessionFileSystem = fs
            try {
                if (attempt.cancelled) throw new Error('SFTP_CONNECT_CANCELLED')
                const workspace = await Workspace.open(profile.root, fs, scope, true)
                if (closed) throw new Error('SFTP_DISCONNECTED')
                if (attempt.cancelled) throw new Error('SFTP_CONNECT_CANCELLED')
                if (this.workflow.busy || this.scanning || this.changing) throw new Error('WORKSPACE_BUSY')
                if (remember) this.preferences = await this.main.updateSettings({ workspace: 'sftp', remote: { ...profile, root: workspace.root } }, password)
                if (closed) throw new Error('SFTP_DISCONNECTED')
                if (attempt.cancelled) throw new Error('SFTP_CONNECT_CANCELLED')
                const previous = this.remoteFileSystem
                this.remoteFileSystem = fs
                this.remoteScope = scope
                this.remoteIdentity = identity
                this.pendingHostKey = null
                if (previous && previous !== fs) previous.close()
                this.switchWorkspace(workspace)
            } catch (error) { fs.close(); throw error }
        } finally {
            if (this.attempt === attempt) this.attempt = null
            const link = this.pendingLink
            if (link && !this.attempt && this.active) {
                this.pendingLink = null
                void this.applyLink(link)
            }
        }
    }

    /** The remembered starting folder, where episort:// links resolve: the last local folder, or the server's starting folder. */
    private async startingWorkspace(): Promise<Workspace> {
        const saved = this.preferences
        if (saved.workspace === 'sftp') {
            const fs = this.remoteFileSystem
            if (!fs || !saved.remote) throw new Error('WORKSPACE_UNAVAILABLE')
            if (this.active?.remote && this.active.root === saved.remote.root) return this.active
            return Workspace.open(saved.remote.root, fs, this.remoteScope, true)
        }
        if (!saved.lastLocalFolder) throw new Error('FOLDER_UNAVAILABLE')
        if (this.active && !this.active.remote && this.active.root === saved.lastLocalFolder) return this.active
        return Workspace.open(saved.lastLocalFolder, this.local).catch(error => { throw this.folderError(error) })
    }

    /** The SFTP session ended on its own. */
    private dropped(): void {
        this.remoteFileSystem = null
        this.remoteIdentity = null
        if (this.side === 'local') {
            // The analysis on screen is local and goes on without the session.
            this.signals.emit('workspace-change', sessionChanged)
            return
        }
        this.unavailable = true
        this.scanning?.abort(new Error('SFTP_DISCONNECTED'))
        this.matching?.controller.abort()
        if (this.workflow.busy) {
            // The journal is still writing the run: switch once it has recorded where it stopped.
            this.lostDuringRun = true
            return
        }
        this.switchWorkspace(null)
        this.notice = 'SFTP_DISCONNECTED'
        this.signals.emit('workspace-change', 'SFTP_DISCONNECTED')
    }

    private async applyLink(link: string): Promise<void> {
        try {
            this.ensureIdle()
            const request = parseLaunchRequest(link)
            if (!request) throw new Error('LINK_INVALID')
            await this.exclusive(async () => {
                // The names resolve under the remembered starting folder; the named folder or files join the selection.
                const active = this.active
                const base = await this.startingWorkspace()
                const folder = request.folder.join('/')
                if ((await base.inspect(folder))?.type !== 'folder') throw new Error('FOLDER_UNAVAILABLE')
                const spelled = await base.canonical(folder) ?? folder
                const files: string[] = []
                for (const file of request.files) {
                    const relative = joinRelative(spelled, file)
                    if (!videoExtension.test(file) || (await base.inspect(relative))?.type !== 'file') throw new Error('LINK_SELECTION_UNAVAILABLE')
                    files.push((await base.canonical(relative) ?? relative).split('/').at(-1)!)
                }
                if (this.active !== active || (base.remote && base.fs !== this.remoteFileSystem)) throw new Error('WORKSPACE_UNAVAILABLE')
                const side = base.remote ? 'sftp' : 'local'
                if (side !== this.side && this.items.length) throw new Error('ITEMS_CONNECTION_MIXED')
                const linked: AnalysisItemRef[] = files.length
                    ? files.map(name => ({ path: base.absolute(joinRelative(spelled, name)), kind: 'file' }))
                    : [{ path: base.absolute(spelled), kind: 'folder' }]
                // A link into an empty selection sorts into the folder it resolved under, as links always did; otherwise
                // the linked items join the selection and its destination.
                const { items } = mergeItems(this.items, linked, base.remote)
                await this.select(side, items, this.items.length ? this.chosenDestination : base.root)
                this.linkRevision++
                this.notice = null
            })
        } catch (error) {
            this.notice = errorCodeOf(error, 'LINK_INVALID')
        }
        this.signals.emit('workspace-change', this.notice)
    }
}

/** The renderer-facing methods of the host, by DesktopApi name. */
export function rendererHandlers(service: WorkspaceService): Record<string, (...args: never[]) => unknown> {
    const s = service
    return {
        workspace: () => s.workspace(),
        analyseFolder: (folder: unknown, kind: unknown) => s.analyseFolder(folder, kind),
        addItems: (list: unknown, kind: unknown) => s.addItems(list, kind),
        chooseItems: (kind: unknown) => s.chooseItems(kind),
        removeItem: (item: unknown) => s.removeItem(item),
        clearItems: () => s.clearItems(),
        setDestination: (folder: unknown) => s.setDestination(folder),
        chooseDestination: () => s.chooseDestination(),
        chooseKey: () => s.chooseKey(),
        connectRemote: (profile: unknown, secret: unknown) => s.connectRemote(profile, secret),
        cancelConnect: () => s.cancelConnect(),
        trustHostKey: (fingerprint: unknown) => s.trustHostKey(fingerprint),
        disconnectRemote: () => s.disconnectRemote(),
        browseRemote: (directory: unknown) => s.browseRemote(directory),
        remoteFolders: (directory: unknown) => s.remoteFolders(directory),
        setStartingFolder: (directory: unknown) => s.setStartingFolder(directory),
        remoteRoot: (directory: unknown) => s.remoteRoot(directory),
        folders: (folder: unknown) => s.folders(folder),
        mediaFiles: (folder: unknown) => s.mediaFiles(folder),
        chooseLocalInputs: (files: unknown) => s.chooseLocalInputs(files),
        selectFolder: (folder: unknown) => s.selectFolder(folder),
        selectInputs: (list: unknown, add: unknown) => s.selectInputs(list, add),
        clearInputs: () => s.clearInputs(),
        scan: () => s.scan(),
        cancelScan: () => s.cancelScan(),
        cancelMatching: () => s.cancelMatching(),
        retryMatching: (scan: unknown, groups: unknown) => s.retryMatching(scan, groups),
        fileTags: (file: unknown) => s.fileTags(file),
        validatePattern: (id: unknown, edits: unknown) => s.validatePattern(id, edits),
        search: (query: unknown, kind: unknown, year: unknown) => s.search(query, kind, year),
        details: (candidate: unknown, order: unknown, group: unknown) => s.detailsOf(candidate, order, group),
        gateway: () => s.gateway(),
        plan: (review: unknown, choices: unknown, excluded: unknown) => s.plan(review, choices, excluded),
        cancelPlan: () => s.cancelPlan(),
        resolveConflict: (plan: unknown, source: unknown, resolution: unknown) => s.resolveConflict(plan, source, resolution),
        omitOperation: (plan: unknown, source: unknown) => s.omitOperation(plan, source),
        execute: (plan: unknown) => s.execute(plan),
        history: () => s.history(),
        historyRun: (id: unknown) => s.historyRun(id),
        clearHistory: () => s.clearHistory(),
        dismissRun: (id: unknown) => s.dismissRun(id),
        rollbackPlan: (id: unknown) => s.rollbackPlan(id),
        resumePlan: (id: unknown) => s.resumePlan(id),
        rollback: (id: unknown) => s.rollback(id),
        reveal: (file: unknown) => s.reveal(file),
        openVideo: (file: unknown) => s.openVideo(file),
        copyMediaPath: (file: unknown) => s.copyMediaPath(file),
        copyPaths: (entries: unknown, run?: unknown) => s.copyPaths(entries, run),
    }
}
