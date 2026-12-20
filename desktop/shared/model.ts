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
    poster: string | null
}

export interface Episode {
    id: number
    season: number
    number: number
    title: string
    date: string | null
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
    root: string
    auth: 'password' | 'key'
    keyFile: string
}

export interface Preferences {
    language: 'en' | 'fr'
    theme: 'system' | 'dark' | 'light'
    localRoot: string | null
    remote: RemoteProfile | null
    workspace: 'local' | 'sftp'
}

export interface WorkspaceState {
    root: string | null
    selected: string
    connected: boolean
    connecting: boolean
    inputs: number
    inputSelected: boolean
    linkRevision: number
    total: number | null
    available: number | null
}

export interface DirectoryEntry {
    name: string
    path: string
}

export interface ScanProgress {
    directories: number
    files: number
    matching?: { done: number; total: number; retryAt?: number }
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
    children?: string[]
}

export interface Plan {
    id: string
    operations: Operation[]
    excluded: { path: string; reason: string }[]
}

export interface RunEntry {
    id: string
    date: string
    workspace: string
    operations: Operation[]
    completed: string[]
    pending: string | null
    status: 'running' | 'finished' | 'failed' | 'undone'
    error: string | null
    summary?: string
    metrics?: Record<string, string>
    subject?: string
    category?: 'success' | 'warning' | 'conflict' | 'failed' | 'ignored'
}

export interface DesktopApi {
    preferences(): Promise<Preferences>
    appearance(language: Preferences['language'], theme: Preferences['theme']): Promise<Preferences>
    workspace(): Promise<WorkspaceState>
    chooseLocal(): Promise<Preferences>
    chooseKey(): Promise<string | null>
    connectRemote(profile: RemoteProfile, secret: string): Promise<Preferences>
    disconnectRemote(): Promise<void>
    remoteFolders(path: string): Promise<DirectoryEntry[]>
    remoteRoot(path: string): Promise<Preferences>
    folders(path: string): Promise<DirectoryEntry[]>
    mediaFiles(path: string): Promise<DirectoryEntry[]>
    chooseLocalInputs(files: boolean): Promise<string[]>
    selectFolder(path: string): Promise<WorkspaceState>
    selectInputs(paths: string[], add: boolean): Promise<WorkspaceState>
    clearInputs(): Promise<WorkspaceState>
    scan(): Promise<string>
    cancelScan(): Promise<void>
    fileTags(path: string): Promise<ReleaseTag[]>
    validatePattern(id: string, edits: string): Promise<string>
    search(query: string, kind: 'series' | 'movie' | 'both', year: number | null): Promise<Candidate[]>
    details(candidate: Candidate, order: Order, group: string): Promise<SeriesDetails>
    gateway(): Promise<string>
    plan(review: string, choices: GroupChoice[], excluded: string[]): Promise<Plan>
    resolveConflict(plan: string, source: string, resolution: 'replace' | 'delete'): Promise<Plan>
    execute(plan: string): Promise<RunEntry>
    history(): Promise<RunEntry[]>
    clearHistory(): Promise<void>
    rollbackPlan(run: string): Promise<Plan>
    resumePlan(run: string): Promise<Plan>
    rollback(plan: string): Promise<RunEntry>
    reveal(path: string): Promise<void>
    openVideo(path: string): Promise<void>
    copyMediaPath(path: string): Promise<void>
    quit(): Promise<void>
    openTmdb(kind: Candidate['kind'], id: number): Promise<void>
    onScanProgress(callback: (progress: ScanProgress) => void): () => void
    onWorkspace(callback: (error: string | null) => void): () => void
    onExecution(callback: (run: RunEntry) => void): () => void
}
