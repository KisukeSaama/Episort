import type { ExecutionProgress, GroupChoice, MediaRow, Plan, Preferences, ReviewResult, RunEntry, RunSummary, ScanProgress, ScanResult, SeriesDetails, WorkspaceState } from '../../shared/model.ts'
import type { MatchState, RowFilter } from '../model/rows.ts'
import type { Resolution } from '../model/plan.ts'
import { createStore } from './core.ts'

export type Page = 'workflow' | 'history' | 'settings'
export type Step = 'files' | 'plan' | 'result'
export type FilesView = 'groups' | 'files'
const viewKey = 'episort.view'
/** The view of an analysis the user last chose; every file in a table by default. */
function rememberedView(): FilesView {
    try { return localStorage.getItem(viewKey) === 'groups' ? 'groups' : 'files' } catch { return 'files' }
}
export function rememberView(view: FilesView) { try { localStorage.setItem(viewKey, view) } catch { /* Kept for this session only. */ } }
/** In-app pickers, for a server only (local items and destinations come from the system dialogs). */
export type PickerMode = 'server-items' | 'server-destination'
export type ScanStatus = 'idle' | 'scanning' | 'done' | 'error' | 'cancelled'

export interface Recovery {
    mode: 'restore' | 'resume'
    origin: 'workflow' | 'history'
    runId: string
    status: 'loading' | 'ready' | 'running' | 'done' | 'error'
    plan: Plan | null
    result: RunEntry | null
    error: unknown
}

export interface AppState {
    ready: boolean
    preferences: Preferences | null
    workspace: WorkspaceState
    workspaceError: unknown
    page: Page
    step: Step
    busy: boolean
    notice: unknown

    scanStatus: ScanStatus
    scanError: unknown
    scan: ScanResult | null
    rows: MediaRow[]
    edits: Map<string, MediaRow>
    matches: Map<string, MatchState>
    matching: boolean
    /** The lookup is over but the episodes of some recognised series are still on their way. */
    detailing: boolean
    choices: Map<string, GroupChoice>
    details: Map<string, SeriesDetails>
    focused: string | null
    checked: Set<string>
    /** The analysis as every file in a table (the workbench), or as titles with their posters. Kept between analyses. */
    view: FilesView
    /** The titles to settle are asked one at a time, over the table: it comes back after the last answer. */
    answering: boolean
    sheet: boolean
    filter: RowFilter

    review: ReviewResult | null
    planStatus: 'idle' | 'building' | 'ready' | 'error'
    planError: unknown
    plan: Plan | null
    skipped: string[]
    /** Answers given on duplicates, in order. `competing` is the copy the question was about: replayed only against it. */
    resolutions: { source: string; competing: string | null; resolution: Resolution }[]

    result: RunEntry | null
    running: boolean
    recovery: Recovery | null
    /** The sort stopped because the file engine or the server went away: how far it got before. */
    interrupted: { done: number; total: number } | null
    /** Groups that needed an answer, in the order they were asked: the question counter reads "2 of 5" from it. */
    asked: string[]
    /** Questions the user passed for now. Their files stay where they are unless answered later. */
    passed: Set<string>
    /** Plan questions (duplicates and blocked files) in the order they were asked. */
    planAsked: string[]
    /** Group questions still open (passed included), published by the assistant for the sidebar badge. */
    openQuestions: number
    /** The question on screen, "2 of 5", for the breadcrumb; null when none is. */
    questionAt: { index: number; total: number } | null

    history: RunSummary[] | null
    historyStatus: 'idle' | 'loading' | 'ready' | 'error'
    historyError: unknown
    historySelected: string | null

    picker: PickerMode | null
}

export const emptyWorkspace: WorkspaceState = {
    folder: null, items: [], destination: null, destinationRequired: false, startingFolder: null, connection: null, root: null, selected: '', connected: false, connecting: false, inputs: 0, inputSelected: false, linkRevision: 0, total: null, available: null,
    kind: 'local', unavailable: false, hostKey: null, hostKeyChanged: null,
}

export const emptyFilter: RowFilter = { query: '', kind: 'all', status: 'all', group: null }

/** A new analysis starts clean, in the view the user last chose. */
export const workflowReset = {
    step: 'files', answering: false, asked: [], passed: new Set(), planAsked: [], openQuestions: 0, questionAt: null, scanStatus: 'idle', scanError: null, scan: null, rows: [], edits: new Map(), matches: new Map(), matching: false, detailing: false,
    choices: new Map(), details: new Map(), focused: null, checked: new Set(), sheet: false, filter: emptyFilter,
    review: null, planStatus: 'idle', planError: null, plan: null, skipped: [], resolutions: [], result: null, running: false,
} satisfies Partial<AppState>

export const initialState: AppState = {
    ready: false, preferences: null, workspace: emptyWorkspace, workspaceError: null, page: 'workflow', busy: false, notice: null, view: rememberedView(),
    ...workflowReset, recovery: null, interrupted: null,
    history: null, historyStatus: 'idle', historyError: null, historySelected: null, picker: null,
}

export const app = createStore<AppState>(initialState)

/** High frequency progress lives apart, so only the progress widgets re-render. */
export interface ProgressState {
    scan: ScanProgress | null
    match: { done: number; total: number; retryAt?: number } | null
    plan: { done: number; total: number } | null
    execution: ExecutionProgress | null
}
export const progress = createStore<ProgressState>({ scan: null, match: null, plan: null, execution: null })

export interface Toast {
    id: number
    message: string
    tone: 'success' | 'neutral'
}
export const toasts = createStore<{ list: Toast[] }>({ list: [] })

/** The analysed folder (absolute), or null before one is chosen. Main always sends `folder`; `root` is its old name. */
export function analysedFolder(workspace: Pick<AppState['workspace'], 'folder' | 'root'>): string | null {
    return workspace.folder !== undefined ? workspace.folder : workspace.root
}
