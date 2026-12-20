import type { ReleaseTag } from '../domain/release-tags.ts'

export type Order = 'aired' | 'dvd' | 'absolute' | 'digital' | 'storyArc' | 'production' | 'tv'
export type MediaKind = 'series' | 'movie' | 'unknown' | 'extra'

export interface Pattern {
    title: string
    kind: MediaKind
    season: number | null
    episodes: number[]
    absolute: number | null
    airDate: string | null
    year: number | null
    episodeTitle: string
    label: string
    warnings: string[]
    tags: ReleaseTag[]
    confidence: number
}

export interface MediaRow extends Omit<Pattern, 'tags'> {
    /** Why the scan set `ignored`: OTHER_KIND, media of the kind the current mode does not sort. Absent otherwise. */
    ignoredReason?: 'OTHER_KIND'
    path: string
    size: number
    modified: number
    fileId: string | null
    extension: string
    group: string
    ignored: boolean
    manualEpisode?: number
}

export interface Candidate {
    id: number
    kind: 'series' | 'movie'
    title: string
    original: string
    year: number | null
    overview: string
    /** The overview in the interface languages TMDB translates, when a details page brought it (search results do not). */
    overviews?: { fr?: string }
    poster: string | null
    /** Wide TMDB image (w780), or null when TMDB has none. Optional for candidates saved before it existed. */
    backdrop?: string | null
    /** Seasons and episodes TMDB counts for a series, from its own page (search results do not carry them). */
    seasons?: number
    episodes?: number
}

export interface Episode {
    id: number
    season: number
    number: number
    title: string
    date: string | null
    /** Aired season/number of an episode taken from an episode group, used to map SxxEyy names onto other orders. */
    aired?: { season: number; number: number }
    /** TMDB episode still (w300), or null when TMDB has none. */
    still?: string | null
}

export interface EpisodeGroup {
    id: string
    name: string
    order: Order
}

export interface SeriesDetails {
    identity: Candidate
    groups: EpisodeGroup[]
    episodes: Episode[]
    /** True when the requested order has no matching TMDB episode group for this series. */
    orderUnavailable?: boolean
}

export interface GroupChoice {
    group: string
    identity: Candidate
    order: Order
    episodeGroup: string
}

export interface RemoteProfile {
    host: string
    port: number
    username: string
    /** Folder where browsing starts on the server. Not a limit: the user may browse and analyse anywhere the account reaches. */
    root: string
    auth: 'password' | 'key'
    keyFile: string
}

/** The theme always follows the operating system, so it is not a preference. */
export interface Preferences {
    language: 'en' | 'fr'
    /** @deprecated Old settings files may still carry it; main never sends it and ignores it. */
    theme?: 'system' | 'dark' | 'light' | undefined
    /**
     * Last local folder analysed: where the folder dialog opens, the "analyse it again" shortcut and where episort://
     * links resolve locally. Only a memory: never opened at launch, never a limit, and its absence never blocks anything.
     */
    lastLocalFolder: string | null
    /** The one remembered SFTP server and its starting folder. */
    remote: RemoteProfile | null
    /** The last mode used (series when absent). */
    mode?: SortMode
    /** Which side is in use: 'sftp' reconnects to the remembered server at launch. */
    workspace: 'local' | 'sftp'
}

/** The SFTP account a folder belongs to. Never carries a secret. */
export interface ConnectionIdentity {
    host: string
    port: number
    username: string
}

/** A folder or file the user selected for an analysis, by absolute path (local, or POSIX on the connected server). */
export interface AnalysisItemRef {
    path: string
    kind: 'folder' | 'file'
}

/**
 * Where a run happened. `folder` is the folder its relative paths start from (the deepest folder holding its items and
 * its destination); the run only touched `destination` and `sources`. SFTP runs name their server.
 */
export interface RunLocation {
    kind: 'local' | 'sftp'
    folder: string
    /** Present for SFTP runs. */
    connection?: ConnectionIdentity
    /** Absolute folder the library was sorted into. Always set on History entries (older runs: their folder). */
    destination?: string
    /** Absolute folders and files the run took its media from. Always set on History entries (older runs: their folder). */
    sources?: AnalysisItemRef[]
}

/** One selected item as the renderer shows it. */
export interface AnalysisItem extends AnalysisItemRef {
    /** Last segment of the path. */
    name: string
    /** The item relative to WorkspaceState.folder, as scan rows and plans spell paths; null when it is not inside it. */
    relative: string | null
    /** Video files the last scan found in this item, null before a scan. */
    files: number | null
    /**
     * Why this item cannot be analysed now, or null. ITEM_UNAVAILABLE: it is gone or unreadable.
     * ITEM_OTHER_VOLUME: it shares no folder with the destination (another drive or share).
     */
    error: string | null
}

/** Where the library of the analysis is sorted. */
export interface AnalysisDestination {
    /** Absolute folder. */
    path: string
    /** True when it is the default: the deepest folder holding every item (a single folder is sorted in place). */
    isDefault: boolean
    /** DESTINATION_READ_ONLY when the folder does not accept files (scan() then rejects with it), or null. */
    error?: string | null
}

/**
 * What an analysis sorts. series: only episodes are planned; movies: only films. Media of the other kind are left in
 * place: scan rows come back ignored with ignoredReason OTHER_KIND, and plans exclude them with reason OTHER_KIND.
 */
export type SortMode = 'series' | 'movies'

/** Answer of setMode: the new state and, when a selection was scanned, the new scan (JSON of a ScanResult, as scan() gives it). */
export interface ModeChange {
    state: WorkspaceState
    scan: string | null
}

/** Answer of addItems and chooseItems: the new state and the paths that were not added, with why. */
export interface ItemsChange {
    state: WorkspaceState
    /** ITEM_UNAVAILABLE (missing or unreadable), FILE_UNSUPPORTED (not a folder nor an .avi, .mp4 or .mkv file), UNSAFE_PATH. */
    refused: { path: string; error: string }[]
}

/** One folder of the server, as browseRemote reads it. */
export interface RemoteListing {
    /** Absolute folder that was listed, as the server resolved it. */
    folder: string
    /** Absolute folder above it, or null at `/`. */
    parent: string | null
    /** Sub-folders, each with its absolute path. */
    entries: DirectoryEntry[]
    /** Video files (.avi, .mp4, .mkv) of the folder, each with its absolute path, for picking files on the server. */
    files?: DirectoryEntry[]
}

/**
 * The current analysis and connection. There is no imposed root: an analysis is the `items` the user selected plus
 * its `destination`, and only those are ever touched. `folder` is the folder every relative path (`selected`, scan
 * rows, plans, runs, folders(), mediaFiles()) starts from: the deepest folder holding the items and the destination,
 * or the folder opened for browsing while nothing is selected.
 */
export interface WorkspaceState {
    // The fields below up to `connection` are always sent by main. They are optional only until the renderer's initial state sets them.
    /** Absolute folder relative paths start from, or null when none is open. Local path, or POSIX path on the connected server. */
    folder?: string | null
    /** Selected folders and files, in the order they were added. */
    items?: AnalysisItem[]
    /** Where the library is sorted, or null while nothing is selected or the items share no folder. */
    destination?: AnalysisDestination | null
    /** The items share no folder (other drives or shares): choose a destination with setDestination before scanning. */
    destinationRequired?: boolean
    /** What the analysis sorts. Always sent by main. */
    mode?: SortMode
    /** Where the folder dialog (local) or the server browser (SFTP) starts: the last local folder or the server's starting folder. */
    startingFolder?: string | null
    /** The connected SFTP account, or null when no session is open. */
    connection?: ConnectionIdentity | null
    /** @deprecated Use `folder` (falls back to `startingFolder` while no folder is open). */
    root: string | null
    selected: string
    connected: boolean
    connecting: boolean
    inputs: number
    inputSelected: boolean
    linkRevision: number
    total: number | null
    available: number | null
    /** Which side `folder` is on. */
    kind: 'local' | 'sftp'
    /** The analysed folder was lost (renamed, unplugged) or the remembered server did not answer. The notice says how to fix it. */
    unavailable: boolean
    /** Key of the connected SFTP server. firstUse: it was trusted on this connection. */
    hostKey: { fingerprint: string; firstUse: boolean } | null
    /** The last connection was refused because the server's key changed. Confirm with trustHostKey(fingerprint). */
    hostKeyChanged: { host: string; fingerprint: string } | null
}

export interface DirectoryEntry {
    name: string
    path: string
}

export interface ScanProgress {
    directories: number
    files: number
}

/** TMDB result of one group, as streamed by onMatchProgress. Episode lists stay in the workspace host: call details(). */
export interface MatchResult {
    group: string
    /** matched: candidate chosen automatically; choice: candidates need a manual choice; none: nothing found; error: lookup failed. */
    status: 'matched' | 'choice' | 'none' | 'error'
    candidate: Candidate | null
    candidates: Candidate[]
    confidence: number | null
    error: string | null
}

export interface MatchProgress {
    /** ScanResult.id the results belong to. */
    scan: string
    done: number
    total: number
    /** Lookups paused by the TMDB quota until this time (ms since epoch). */
    retryAt?: number
    /** True on the last event of a matching job (completed, cancelled or failed). */
    finished: boolean
    /** Error code when the job stopped early (cancelled jobs report MATCHING_CANCELLED). */
    error?: string | null
    /** Results received since the previous event. */
    matches: MatchResult[]
}

/** Execution progress as a small delta. The full run is the result of execute/rollback. */
export interface ExecutionProgress {
    id: string
    completed: number
    total: number
    pending: string | null
    status: RunEntry['status']
    /** Set when the check before the first move stopped the run: see RunEntry.blockedBy. */
    blockedBy?: RunBlock
}

export interface ScanMatch {
    group: string
    candidate: Candidate | null
    candidates: Candidate[]
    automatic: boolean
    confidence: number | null
    details: SeriesDetails | null
    error: string | null
}

export interface ScanResult {
    id: string
    rows: MediaRow[]
    warnings: string[]
    matches?: ScanMatch[]
}

export interface ReviewResult {
    id: string
    rows: MediaRow[]
}

export interface Operation {
    source: string
    destination: string
    size: number
    modified: number
    fileId: string | null
    issue: string | null
    fingerprint?: string
    action?: 'trash' | 'delete' | 'backup' | 'remove-folder' | 'rename-folder'
    competingPath?: string
    /** Size and date of the other copy when it is not itself a step of the plan (a file already in place). */
    competing?: { size: number; modified: number }
    children?: string[]
    /** Answers the renderer may offer for this operation's issue. Absent when the issue has no answer. */
    answers?: ConflictAnswer[]
    /** TMDB still of the first episode this move files, when TMDB has one. */
    still?: string
}

/**
 * keep: keep this copy, the other copy is removed (trash locally, deleted remotely) or backed up when it sits at the destination.
 * delete: remove this copy (trash locally, deleted remotely).
 * ignore: leave this copy where it is and drop it from the plan.
 * replace: legacy alias of keep.
 */
export type ConflictAnswer = 'keep' | 'delete' | 'ignore' | 'replace'

/**
 * How a copy set aside by a duplicate answer leaves its folder: trash (system trash, local disk), delete (SFTP server)
 * or backup (moved to `.episort-backups` beside the library: a Windows network share has no recycle bin).
 */
export type PlanRemoval = 'trash' | 'delete' | 'backup'

export interface Plan {
    id: string
    operations: Operation[]
    excluded: { path: string; reason: string }[]
    /** Sent by main with every plan: how copies set aside leave this plan's folder. */
    removal?: PlanRemoval
}

export interface RunEntry {
    id: string
    date: string
    /** Absolute destination folder of the analysis. Absent for runs recorded before selections existed (their folder). */
    destination?: string
    /** Absolute folders and files the analysis took media from. Absent for older runs (their folder). */
    sources?: AnalysisItemRef[]
    /** What the run sorted: episodes (series) or films. Absent for older runs (both kinds). */
    mode?: SortMode
    /** Internal identity of the run's folder (and server). Use `location` to show or compare it. */
    workspace: string
    /** The folder this run was bounded to, read from `workspace`. Absent for entries whose folder is unknown. */
    location?: RunLocation
    operations: Operation[]
    completed: string[]
    pending: string | null
    status: 'running' | 'finished' | 'failed' | 'undone'
    error: string | null
    summary?: string
    metrics?: Record<string, string>
    subject?: string
    category?: 'success' | 'warning' | 'conflict' | 'failed' | 'ignored'
    /** Non-fatal steps that were left out while the run kept going (folder cleanup, sorted-folder rename). */
    skipped?: { source: string; reason: string }[]
    /** The user marked this interrupted run as resolved. It can no longer be resumed. */
    dismissed?: boolean
    /** This run puts back the files of the run with this id (an undo, or the resume of an undo). */
    undoes?: string
    /** This interrupted run was finished by the run with this id. */
    resumedBy?: string
    /** Some of this run's files were put back, not all of them: it can still be undone for the rest. */
    partiallyUndone?: boolean
    /** Folders this run created inside its folder; undoing it removes them when they are empty. */
    createdFolders?: string[]
    /** The check before the first move refused the plan because of this step; nothing was moved. */
    blockedBy?: RunBlock
}

/**
 * The step that stopped a run before anything moved. `source` is the step's source path, relative to the run's folder.
 * reason: SOURCE_CHANGED (missing or changed since review), DESTINATION_FILE_EXISTS (a file now sits at the destination),
 * DUPLICATE_DESTINATION (another step of the plan files to the same place) or FILE_CONFLICT (the plan itself is inconsistent).
 */
export interface RunBlock {
    source: string
    reason: 'SOURCE_CHANGED' | 'DESTINATION_FILE_EXISTS' | 'DUPLICATE_DESTINATION' | 'FILE_CONFLICT'
}

/**
 * none: no update known; downloading: a newer version is being downloaded; ready: installUpdate() relaunches into it;
 * manual (macOS): a newer version exists but Episort cannot replace itself. action move: it runs from the disk image
 * or a translocated copy, the user must move it to Applications; download: the user must download it from the release page.
 */
export interface UpdateStatus {
    status: 'none' | 'downloading' | 'ready' | 'manual'
    version: string | null
    action?: 'move' | 'download'
}

/** A history entry without its operation lists. historyRun(id) returns the whole run. */
export interface RunSummary extends Omit<RunEntry, 'operations' | 'completed' | 'skipped'> {
    total: number
    done: number
    /** Steps that removed a file (trash or delete). */
    removals: number
    /** Completed moves and renames into the library (removals, backups and folder steps left out). */
    placed: number
    /** Completed removals that sent a copy to the system trash; the other removals deleted it from the server. */
    trashed: number
    skipped: number
}

/**
 * Selections (no imposed root):
 * - An analysis is an ordered list of items (folders and files, any mix) plus a destination folder, all on one
 *   connection: local, or the connected SFTP server. Mixing them rejects with ITEMS_CONNECTION_MIXED; while a server
 *   session is open, items are server paths (disconnect, or analyseFolder(folder, 'local'), to go back to local).
 * - addItems(paths, kind) adds absolute paths from a dialog, a drop (webUtils.getPathForFile) or the server browser.
 *   Each path is checked as untrusted; refused ones come back in ItemsChange.refused. A path inside a selected folder
 *   is absorbed; a folder absorbs the selected items inside it. chooseItems('folders' | 'files') is the native
 *   multi-selection dialog (Windows cannot mix folders and files in one dialog); on a server, browse with browseRemote
 *   (entries and files) and call addItems(paths, 'sftp').
 * - removeItem(path) and clearItems() edit the list; clearItems also brings the destination back to its default.
 * - The destination defaults to the deepest folder holding every item (one folder: itself, one file: its folder), so
 *   one folder is sorted in place. setDestination(path) picks another existing, writable folder (local: also
 *   chooseDestination(), the native dialog); setDestination(null) brings the default back. Items on another drive or
 *   share than the destination carry ITEM_OTHER_VOLUME; items that share no folder at all leave `destination` null with
 *   `destinationRequired`, and scan() rejects with DESTINATION_REQUIRED until one is chosen.
 * - scan() reads only the items (folders recursively, files as they are) and rejects with the first item error.
 *   The plan files media under the destination; folder cleanup and the "[TRI]" rename of sorted source folders only
 *   apply to selected folders, never to the destination nor a folder above it. Nothing outside the items and the
 *   destination is ever touched, and moves to another volume are refused (CROSS_VOLUME issue on the plan step).
 * - Each analysis sorts one kind (setMode: series or movies), in place in its destination; the other kind is left
 *   untouched and reported (rows ignored with ignoredReason OTHER_KIND, plan exclusions OTHER_KIND). Plex and Jellyfin
 *   libraries stay apart because the user sorts a series folder in series mode and a films folder in movies mode.
 * - analyseFolder(folder, kind) is the shortcut: clear, add the folder, default destination. episort:// links add the
 *   linked folder or files.
 * - browseRemote(folder) lists any folder the SFTP account can read, `/` included; the starting folder is only where it begins.
 * - setStartingFolder(folder) remembers where SFTP browsing starts, without changing the analysis.
 * - folders, mediaFiles, selectFolder, selectInputs and every row, plan or run path are relative to WorkspaceState.folder.
 * - History runs carry `location` (folder, destination, sources, server); rollbackPlan/resumePlan work in that run's
 *   own locations, whatever is analysed now, and reject with RUN_FOLDER_UNAVAILABLE (a location is gone or moved) or
 *   RUN_SERVER_REQUIRED (connect to that run's server first).
 * - Paths are checked as untrusted: absolute, plain (no `.`/`..`), no Windows device prefix; otherwise UNSAFE_PATH.
 */
/** A row of a table to copy: a relative path, or a step from its source to its destination. */
export type CopyEntry = string | { source: string; destination: string }

/**
 * Confirmations shown as native message boxes (desktop/main/confirm.ts words them). restart-analysis: a new selection,
 * destination or mode drops the answers; run-deletions: a sort removes files; apply-scope: a choice made on files of
 * several groups; close-during-sort: the window closes while files move.
 */
export type ConfirmKind = 'restart-analysis' | 'run-deletions' | 'clear-history' | 'disconnect' | 'apply-scope' | 'close-during-sort'
/** The only values a page passes with a confirmation: main checks each and cuts the name. */
export interface ConfirmDetails { count?: number; remote?: boolean; name?: string; all?: boolean; group?: boolean; sequence?: boolean }
export type ConfirmAnswer = 'confirm' | 'cancel' | 'all' | 'group'
export type PanelKind = 'about' | 'shortcuts'

export interface DesktopApi {
    preferences(): Promise<Preferences>
    appearance(language: Preferences['language']): Promise<Preferences>
    workspace(): Promise<WorkspaceState>
    /** Clears the selection, adds `folder` and uses the default destination (sorted in place). local: closes an SFTP session. sftp: needs the session (SFTP_DISCONNECTED). */
    analyseFolder(folder: string, kind: 'local' | 'sftp'): Promise<WorkspaceState>
    /** Adds absolute folders and files to the selection (see the Selections notes above). */
    addItems(paths: string[], kind: 'local' | 'sftp'): Promise<ItemsChange>
    /** Native multi-selection dialog for folders or video files, added like addItems(paths, 'local'). Local only. */
    chooseItems(kind: 'folders' | 'files'): Promise<ItemsChange>
    /** Removes one selected item, by its absolute path as WorkspaceState.items gives it. */
    removeItem(path: string): Promise<WorkspaceState>
    /** Empties the selection; the destination goes back to its default. */
    clearItems(): Promise<WorkspaceState>
    /** Sorts the library into this absolute folder (existing, writable), or into the default one with null. */
    setDestination(path: string | null): Promise<WorkspaceState>
    /** Native folder dialog for the destination, opened at the current one. Local only. */
    chooseDestination(): Promise<WorkspaceState>
    /** Switches what the analysis sorts (remembered as the last mode) and scans the current selection again when it was scanned. */
    setMode(mode: SortMode): Promise<ModeChange>
    chooseKey(): Promise<string | null>
    /** Connects and remembers the server; the analysed folder becomes `profile.root`, its starting folder. */
    connectRemote(profile: RemoteProfile, secret: string): Promise<Preferences>
    /** Abandons the pending SFTP connection; the pending connectRemote rejects with SFTP_CONNECT_CANCELLED. */
    cancelConnect(): Promise<void>
    /** Trusts the changed key of WorkspaceState.hostKeyChanged, then connects again with the same profile. */
    trustHostKey(fingerprint: string): Promise<Preferences>
    /** Closes the SFTP session. The next launch no longer reconnects automatically. */
    disconnectRemote(): Promise<void>
    /** Lists any folder of the connected server (absolute POSIX path): its sub-folders and its video files. */
    browseRemote(folder: string): Promise<RemoteListing>
    /** @deprecated browseRemote(folder).entries */
    remoteFolders(path: string): Promise<DirectoryEntry[]>
    /** Remembers the server's starting folder. Does not change the analysed folder. */
    setStartingFolder(folder: string): Promise<Preferences>
    /** @deprecated setStartingFolder(folder) then analyseFolder(folder, 'sftp'). */
    remoteRoot(path: string): Promise<Preferences>
    folders(path: string): Promise<DirectoryEntry[]>
    mediaFiles(path: string): Promise<DirectoryEntry[]>
    /**
     * @deprecated chooseItems(kind). Native picker for videos (files) or a folder, opened at the analysed folder, with no restriction. Returns paths
     * relative to the analysed folder for selectInputs. When the choice lies outside it, the analysed folder first
     * becomes the folder holding the chosen files (or the chosen folder itself, returned as '').
     */
    chooseLocalInputs(files: boolean): Promise<string[]>
    /** @deprecated Relative form of clearItems + addItems; the destination stays WorkspaceState.folder. */
    selectFolder(path: string): Promise<WorkspaceState>
    /** @deprecated Relative form of addItems (add) or clearItems + addItems; the destination stays WorkspaceState.folder. */
    selectInputs(paths: string[], add: boolean): Promise<WorkspaceState>
    /** @deprecated clearItems() */
    clearInputs(): Promise<WorkspaceState>
    /** Resolves with the JSON of a ScanResult (without matches) as soon as the rows exist; TMDB matching then streams on onMatchProgress. */
    scan(): Promise<string>
    cancelScan(): Promise<void>
    cancelMatching(): Promise<void>
    /** Looks the given groups of the current scan up again (all unmatched or failed groups when empty). */
    retryMatching(scan: string, groups: string[]): Promise<void>
    fileTags(path: string): Promise<ReleaseTag[]>
    validatePattern(id: string, edits: string): Promise<string>
    search(query: string, kind: 'series' | 'movie' | 'both', year: number | null): Promise<Candidate[]>
    details(candidate: Candidate, order: Order, group: string): Promise<SeriesDetails>
    gateway(): Promise<string>
    /** Progress on onPlanProgress; rejects with PLAN_CANCELLED after cancelPlan(). */
    plan(review: string, choices: GroupChoice[], excluded: string[]): Promise<Plan>
    cancelPlan(): Promise<void>
    resolveConflict(plan: string, source: string, resolution: ConflictAnswer): Promise<Plan>
    /** Leaves one step out of the current plan, rollback plan or resume plan. Returns that plan with a new id. */
    omitOperation(plan: string, source: string): Promise<Plan>
    execute(plan: string): Promise<RunEntry>
    history(): Promise<RunSummary[]>
    historyRun(id: string): Promise<RunEntry>
    clearHistory(): Promise<void>
    /** Marks an interrupted run as resolved. */
    dismissRun(id: string): Promise<void>
    rollbackPlan(run: string): Promise<Plan>
    resumePlan(run: string): Promise<Plan>
    rollback(plan: string): Promise<RunEntry>
    reveal(path: string): Promise<void>
    openVideo(path: string): Promise<void>
    copyMediaPath(path: string): Promise<void>
    /**
     * Copies the absolute paths of table rows: each entry is a path relative to the analysed folder, or a source and
     * its destination (written "source → destination"). With a run id, the paths are those of that run's folder.
     * Main keeps only paths inside the analysis (selected items and destination). Resolves with the lines copied.
     */
    copyPaths(entries: CopyEntry[], run?: string | null): Promise<number>
    /** A native message box attached to the window, worded in main from the kind. */
    confirm(kind: ConfirmKind, details?: ConfirmDetails): Promise<ConfirmAnswer>
    /** The About window (the system panel on macOS) or the keyboard shortcuts window: opened once, focused after. */
    openWindow(kind: PanelKind): Promise<void>
    quit(): Promise<void>
    openTmdb(kind: Candidate['kind'], id: number): Promise<void>
    updateStatus(): Promise<UpdateStatus>
    /** Relaunches into the downloaded update; waits for running file operations to end first. */
    installUpdate(): Promise<void>
    onUpdate(callback: (status: UpdateStatus) => void): () => void
    onScanProgress(callback: (progress: ScanProgress) => void): () => void
    onMatchProgress(callback: (progress: MatchProgress) => void): () => void
    /** A folder or connection notice code, or null when the analysed folder or connection changed without a problem. */
    onWorkspace(callback: (error: string | null) => void): () => void
    onExecution(callback: (progress: ExecutionProgress) => void): () => void
    /** Files checked while the exact plan is prepared (throttled, last event done === total). */
    onPlanProgress(callback: (progress: { done: number; total: number }) => void): () => void
    /** Files or folders moved (a run or an undo ended, possibly in another folder than the open one): folder lists shown must be read again. */
    onFoldersChange(callback: (value: null) => void): () => void
}
