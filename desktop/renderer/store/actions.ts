import type { Candidate, ConfirmAnswer, ConfirmDetails, ConfirmKind, Episode, GroupChoice, ItemsChange, MatchProgress, MediaRow, Plan, Preferences, ReviewResult, RunEntry, ScanResult, SeriesDetails, WorkspaceState } from '../../shared/model.ts'
import { sessionChanged } from '../../shared/model.ts'
import { choiceForRow } from '../../domain/episode-match.ts'
import { remainingScanRows } from '../../domain/run-inventory.ts'
import { api, executionProgress } from '../api.ts'
import { errorCode, locale } from '../i18n/index.ts'
import { applyChoice, removeChoice, removeGroupChoice, retainChoices } from '../model/choices.ts'
import { groupStatus, identityGroups, lookupGroup, runPool } from '../model/identities.ts'
import { canResume } from '../model/history.ts'
import type { IdentityGroup } from '../model/identities.ts'
import { keepBest, questions, resolutionFor } from '../model/plan.ts'
import type { Answer } from '../model/plan.ts'
import { matchFromScan, patchRows } from '../model/rows.ts'
import { refusedMessage, replacesSelection, selectionBlock, selectionKey } from '../model/selection.ts'
import { restoreCarried } from '../model/workbench.ts'
import type { Carried } from '../model/workbench.ts'
import type { MatchState, RowFilter } from '../model/rows.ts'
import { analysedFolder, app, emptyFilter, progress, rememberView, toasts, workflowReset } from './state.ts'
import type { AppState, FilesView, Page, Step } from './state.ts'

const get = app.get
const set = app.set

function t() { return locale(get().preferences?.language ?? 'en') }

let toastId = 0
export function toast(message: string, tone: 'success' | 'neutral' = 'success') {
    const id = ++toastId
    toasts.set(state => ({ list: [...state.list.slice(-2), { id, message, tone }] }))
    setTimeout(() => toasts.set(state => ({ list: state.list.filter(item => item.id !== id) })), 4000)
}

/** Runs one user action at a time; failures land in the page notice. */
const quiet = new Set(['SFTP_CONNECT_CANCELLED', 'MATCHING_CANCELLED', 'PLAN_CANCELLED'])

async function act<T>(action: () => Promise<T>, onError: (error: unknown) => void = error => { if (!quiet.has(errorCode(error))) set({ notice: error }) }): Promise<T | undefined> {
    if (get().busy) return undefined
    set({ busy: true, notice: null })
    try { return await action() } catch (error) { onError(error); return undefined } finally { set({ busy: false }) }
}

export function dismissNotice() { set({ notice: null }) }

// Workspace and preferences

export async function refresh(next?: Preferences) {
    const [preferences, workspace] = await Promise.all([next ?? api.preferences(), api.workspace()])
    set({ preferences, workspace, ready: true })
}

function resetWorkflow() {
    progress.set({ scan: null, match: null, plan: null, execution: null })
    detailQueue.length = 0
    set({ ...workflowReset })
}

let started = false
/** Steps done by the current run, kept apart from the progress store, which a workspace reset clears. */
let lastCompleted = 0
export function start() {
    if (started) return
    started = true
    api.onWorkspace(error => {
        if (error === sessionChanged) { void refresh().catch(cause => set({ notice: cause })); return }
        if (error) set({ notice: error, workspaceError: error })
        else set({ workspaceError: null })
        if (!error || ['SFTP_DISCONNECTED', 'WORKSPACE_HOST_RESTARTED', 'WORKSPACE_UNAVAILABLE'].includes(error)) resetWorkflow()
        void refresh().catch(cause => set({ notice: cause }))
    })
    api.onScanProgress(value => progress.set({ scan: value }))
    api.onExecution(value => {
        const current = executionProgress(value)
        lastCompleted = current.completed
        progress.set({ execution: current })
    })
    api.onMatchProgress(receiveMatches)
    api.onPlanProgress(value => progress.set({ plan: value }))
    void refresh().catch(error => set({ notice: error, ready: true }))
}

export async function changeLanguage(language: Preferences['language']) {
    await act(async () => set({ preferences: await api.appearance(language) }))
}

/** Settings changed the workspace: drop the workflow when the workspace itself changed. */
export async function settingsChanged(next?: Preferences) {
    const before = get()
    const current = await api.workspace()
    if (analysedFolder(current) !== analysedFolder(before.workspace) || current.connected !== before.workspace.connected || current.kind !== before.workspace.kind
        || (next && current.kind === 'sftp' && JSON.stringify(next.remote) !== JSON.stringify(before.preferences?.remote))) resetWorkflow()
    await refresh(next)
}

/** A returning user: the last folder, analysed as a whole in one click. */
export function analyseLastFolder() {
    const { workspace } = get()
    const folder = workspace.startingFolder ?? analysedFolder(workspace)
    if (!folder) return
    void requestChange(async () => {
        const opened = await act(async () => { applyWorkspace(await api.analyseFolder(folder, workspace.kind)); return true })
        if (opened && get().workspace.connected) void startScan()
    }).catch(error => set({ notice: error }))
}

// Selection: folders and files, and where they are sorted

/** A new selection or destination: the analysis on screen no longer matches it and starts again from the selection. */
function applyWorkspace(workspace: WorkspaceState) {
    const before = get().workspace
    set({ workspace, picker: null })
    if (selectionKey(before) !== selectionKey(workspace)) {
        scanGeneration++
        resetWorkflow()
        set({ page: 'workflow', interrupted: null })
    }
}

/**
 * Choosing what to sort starts its analysis, as adding to one on screen does: it is read again with the new items and
 * every correction already made stays. On the selection step the list is being composed: nothing starts by itself.
 */
function applyItems(change: ItemsChange | undefined) {
    if (!change) return
    const before = get()
    const composing = before.scan === null && !!before.workspace.items?.length
    const folder = analysedFolder(before.workspace)
    const replaced = replacesSelection(before.workspace, change.state.kind)
    const carried = before.scan && !replaced && !before.result && folder ? { folder, edits: before.edits, choices: before.choices, details: before.details } : null
    const changed = selectionKey(before.workspace) !== selectionKey(change.state)
    applyWorkspace(change.state)
    const message = refusedMessage(change.refused, t())
    if (message) toast(message, 'neutral')
    if (replaced) toast(t().t(change.state.kind === 'sftp' ? 'selection.replaced.server' : 'selection.replaced.local'), 'neutral')
    if (changed && !composing && change.state.inputSelected && selectionBlock(change.state) === null) void startScan(carried)
}

const sorting = (state: AppState) => state.running || state.scanStatus === 'scanning' || state.recovery?.status === 'running'

/** Adds folders or video files of this computer with the system dialog, whether or not a server is connected. */
export function addItems(kind: 'folders' | 'files') {
    const state = get()
    if (sorting(state)) return
    void requestChange(async () => applyItems(await act(() => api.chooseItems(kind))), !replacesSelection(state.workspace, 'local')).catch(error => set({ notice: error }))
}

/** Adds folders or video files of the connected server, picked in the server browser. */
export function browseServerItems() {
    const { workspace } = get()
    if (sorting(get()) || !workspace.connection) return
    void requestChange(async () => set({ picker: 'server-items' }), !replacesSelection(workspace, 'sftp')).catch(error => set({ notice: error }))
}

/** Folders and files dropped on the window, by their absolute paths. Main checks each one as untrusted input. */
export function addDropped(paths: string[]) {
    void requestChange(async () => applyItems(await act(() => api.addItems(paths, 'local'))), !replacesSelection(get().workspace, 'local')).catch(error => set({ notice: error }))
}

/** Folders and files ticked in the server browser. Rejects so the browser can say why. */
export async function addServerItems(paths: string[]) {
    applyItems(await api.addItems(paths, 'sftp'))
}

export function removeItem(path: string) {
    if (sorting(get())) return
    void requestChange(async () => { await act(async () => applyWorkspace(await api.removeItem(path))) }).catch(error => set({ notice: error }))
}

export function clearItems() {
    if (sorting(get())) return
    void requestChange(async () => { await act(async () => applyWorkspace(await api.clearItems())) }).catch(error => set({ notice: error }))
}

/** Back from an analysis to its selection, to add or remove items before analysing again. */
export function editSelection() {
    if (sorting(get())) return
    void requestChange(async () => { if (get().matching) cancelMatching(); scanGeneration++; resetWorkflow(); set({ page: 'workflow', interrupted: null }) }).catch(error => set({ notice: error }))
}

/** Where the library is sorted: the system dialog here, the server browser on a server. */
export function chooseDestination() {
    const state = get()
    if (sorting(state)) return
    if (state.workspace.kind === 'sftp') {
        void requestChange(async () => set({ picker: 'server-destination' }))
        return
    }
    void requestChange(async () => { await act(async () => applyWorkspace(await api.chooseDestination())) }).catch(error => set({ notice: error }))
}

/** Back to the default destination, which main works out from the selection. */
export function defaultDestination() {
    if (sorting(get())) return
    void requestChange(async () => { await act(async () => applyWorkspace(await api.setDestination(null))) }).catch(error => set({ notice: error }))
}

/** A folder chosen in the server browser. Rejects so the browser can say why. */
export async function setServerDestination(path: string) {
    applyWorkspace(await api.setDestination(path))
}

export async function reconnectSaved() {
    const remote = get().preferences?.remote
    if (!remote) { navigate('settings'); return }
    await act(async () => {
        await settingsChanged(await api.connectRemote(remote, ''))
        toast(t().t('settings.connected.toast', { host: remote.host }))
    })
}

// Navigation

export function navigate(page: Page) {
    if (get().page === page) return
    toasts.set({ list: [] })
    set({ page, notice: null, sheet: page === 'workflow' ? get().sheet : false })
    if (page === 'history') void loadHistory()
}

export function goStep(step: Step) {
    set({ step, page: 'workflow', notice: null, sheet: false, answering: false })
}

/** The view the user picks, remembered for the next analyses. */
export function setView(view: FilesView) {
    rememberView(view)
    set({ view, answering: false, sheet: false, ...(view === 'groups' ? { filter: emptyFilter, checked: new Set<string>() } : {}) })
}

/** "Resolve now": the titles to settle, one question at a time, skipped ones included. */
export function answerQuestions() { set({ answering: true, passed: new Set(), sheet: false }) }
export function stopAnswering() { set({ answering: false }) }

/** The files table: every file, or only those of one group. */
export function openFiles(group: string | null = null, status: RowFilter['status'] = 'all') {
    set(state => ({ view: 'files', answering: false, filter: { ...emptyFilter, group, status }, sheet: false,
        focused: (group ? state.rows.find(row => row.group === group)?.path : null) ?? state.focused }))
}

// Questions, one at a time

/** Remembers the questions in the order they came, so the counter stays "2 of 5" while they are answered. */
export function noteAsked(ids: string[], plan = false) {
    const known = new Set(plan ? get().planAsked : get().asked)
    const fresh = ids.filter(id => !known.has(id))
    if (!fresh.length) return
    if (plan) set(state => ({ planAsked: [...state.planAsked, ...fresh] }))
    else set(state => ({ asked: [...state.asked, ...fresh] }))
}

export function noteOpenQuestions(count: number, at: { index: number; total: number } | null = null) {
    const state = get()
    if (state.openQuestions !== count || state.questionAt?.index !== at?.index || state.questionAt?.total !== at?.total) set({ openQuestions: count, questionAt: at })
}

export function passQuestion(group: string) { set(state => ({ passed: new Set(state.passed).add(group) })) }
export function revisitPassed() { set({ passed: new Set() }) }

/** Leaves the files of a group where they are; "Put back" undoes it. */
export function leaveOutGroup(group: string, only?: ReadonlySet<string>) {
    const rows = get().rows.filter(row => row.group === group && !row.ignored && (!only || only.has(row.path)))
    updateRows(new Map(rows.map(row => [row.path, { ignored: true }])))
}

export function putBackGroup(group: string) {
    const rows = get().rows.filter(row => row.group === group && row.ignored)
    updateRows(new Map(rows.map(row => [row.path, { ignored: false }])))
}

/** True when switching to another folder would throw away work the user did on the current analysis. */
function hasWork(state: AppState): boolean {
    return state.edits.size > 0 || state.review !== null || state.plan !== null || state.resolutions.length > 0 || state.skipped.length > 0
}

/** A confirmation is on screen: a second request waits for nothing and is dropped, as a click on a disabled window. */
let asking = false

/** Asks the user with a native message box: cancel when they cancel, or when another question is already open. */
export async function confirm(kind: ConfirmKind, details?: ConfirmDetails): Promise<ConfirmAnswer> {
    if (asking) return 'cancel'
    asking = true
    try { return await api.confirm(kind, details) } catch { return 'cancel' } finally { asking = false }
}

/**
 * Runs a change of folder or files, after asking when the current analysis holds edits, answers or a plan. Adding to
 * the selection keeps the edits: only answers given on the plan would be lost.
 */
export async function requestChange(change: () => Promise<void>, adding = false): Promise<void> {
    const state = get()
    if (state.busy || state.running) return
    if (adding ? state.resolutions.length + state.skipped.length > 0 : hasWork(state)) {
        set({ picker: null })
        if (await confirm('restart-analysis') !== 'confirm') return
        // The answers may have gone meanwhile (a sort started from the menu): the change still applies.
        if (get().busy || get().running) return
    }
    await change()
}

/** Leaves the server; an analysis of its files with answers or a plan on screen is lost, so the user is asked first. */
export async function disconnectServer() {
    const state = get()
    if (state.workspace.kind === 'sftp' && hasWork(state) && await confirm('disconnect', { name: state.preferences?.remote?.host ?? '' }) !== 'confirm') return
    await act(async () => { await api.disconnectRemote(); await settingsChanged() })
}

export function closePicker() { set({ picker: null }) }

// Analysis

let scanGeneration = 0
/** Reads the same selection again from scratch, after asking when corrections would be lost. */
export function analyseAgain() {
    void requestChange(() => startScan()).catch(error => set({ notice: error }))
}

export async function startScan(carried: Carried | null = null) {
    const state = get()
    if (state.scanStatus === 'scanning' || state.running) return
    const generation = ++scanGeneration
    resetWorkflow()
    earlyMatches = []
    set({ page: 'workflow', step: 'files', scanStatus: 'scanning', notice: null, interrupted: null })
    try {
        const result = JSON.parse(await api.scan()) as ScanResult
        if (generation !== scanGeneration) return
        receiveScan(result, carried)
    } catch (error) {
        if (generation !== scanGeneration) return
        const cancelled = errorCode(error) === 'SCAN_CANCELLED' || (error instanceof Error && /abort/iu.test(error.message))
        set({ scanStatus: cancelled ? 'cancelled' : 'error', scanError: error })
    } finally {
        if (generation === scanGeneration) progress.set({ scan: null })
        void api.workspace().then(workspace => set({ workspace })).catch(() => {})
    }
}

/** The rows of a scan, with the corrections carried over; TMDB results then stream on onMatchProgress. */
function receiveScan(result: ScanResult, carried: Carried | null) {
    {
        detailQueue.length = 0
        awaited.clear()
        const matches = new Map<string, MatchState>()
        const choices = new Map<string, GroupChoice>()
        const details = new Map<string, SeriesDetails>()
        for (const match of result.matches ?? []) {
            matches.set(match.group, matchFromScan(match))
            if (match.automatic && match.details) {
                choices.set(match.group, { group: match.group, identity: match.details.identity, order: 'aired', episodeGroup: '' })
                details.set(match.group, match.details)
            }
        }
        const folder = analysedFolder(get().workspace)
        const kept = carried && folder ? restoreCarried(result.rows, folder, carried) : null
        for (const [group, choice] of kept?.choices ?? []) choices.set(group, choice)
        for (const [group, detail] of kept?.details ?? []) details.set(group, detail)
        // Rows arrive first; TMDB results then stream on onMatchProgress for every group of the scan.
        const streaming = !result.matches && result.rows.some(row => !row.ignored)
        if (streaming) {
            for (const row of result.rows) if (!row.ignored && !matches.has(row.group)) {
                matches.set(row.group, { status: 'searching', candidate: null, candidates: [], confidence: null, error: null })
            }
            if (!progress.get().match) progress.set({ match: { done: 0, total: matches.size } })
        }
        set({
            scan: result, rows: kept?.rows ?? result.rows, edits: kept?.edits ?? new Map(), scanStatus: 'done', matches, choices, details, matching: streaming,
            focused: null,
        })
        const quota = (result.matches ?? []).find(match => match.error?.startsWith('TMDB_HTTP_429'))
        if (quota) set({ notice: quota.error })
        const early = earlyMatches
        earlyMatches = []
        for (const event of early) if (event.scan === result.id) receiveMatches(event)
    }
}

export function cancelScan() {
    void api.cancelScan().catch(() => {})
}

export function cancelPlan() {
    void api.cancelPlan().catch(() => {})
}

export function cancelMatching() {
    void api.cancelMatching().catch(() => {})
}

const detailQueue: { scan: string; group: string; candidate: Candidate }[] = []
let detailWorkers = 0
/** Groups recognised whose episodes are still on their way: they count as being looked up. */
const awaited = new Set<string>()

/** Episode lists stay in the workspace host: automatic matches fetch theirs, three at a time. */
function queueDetails(scan: string, group: string, candidate: Candidate) {
    detailQueue.push({ scan, group, candidate })
    awaited.add(group)
    while (detailWorkers < 3 && detailQueue.length) {
        detailWorkers++
        void (async () => {
            try {
                for (let job = detailQueue.shift(); job; job = detailQueue.shift()) {
                    try {
                        const details = job.candidate.kind === 'movie' ? { identity: job.candidate, groups: [], episodes: [] } : await api.details(job.candidate, 'aired', '')
                        const { group } = job
                        if (get().scan?.id !== job.scan) continue
                        set(state => ({ matches: new Map(state.matches).set(group, { ...state.matches.get(group)!, status: 'matched' }) }))
                        if (get().choices.has(group)) continue
                        const state = get()
                        const change = applyChoice(state.rows, state, { group, identity: details.identity, order: 'aired', episodeGroup: '' }, details)
                        if (change.patches.size) updateRows(change.patches)
                        set({ choices: change.choices, details: change.details })
                    } catch (error) {
                        if (get().scan?.id !== job.scan) continue
                        const { group } = job
                        set(state => ({ matches: new Map(state.matches).set(group, { ...state.matches.get(group)!, status: 'error', error: errorCode(error) || 'OPERATION_FAILED' }) }))
                    } finally {
                        if (get().scan?.id === job.scan) { awaited.delete(job.group); if (!awaited.size) set({ detailing: false }) }
                    }
                }
            } finally { detailWorkers-- }
        })()
    }
}

/** Match events that arrive before scan() resolved wait here, then replay in order. */
let earlyMatches: MatchProgress[] = []

function receiveMatches(event: MatchProgress) {
    const state = get()
    if (state.scan?.id !== event.scan) {
        if (state.scanStatus === 'scanning') earlyMatches.push(event)
        return
    }
    progress.set({ match: event.finished ? null : { done: event.done, total: event.total, ...(event.retryAt ? { retryAt: event.retryAt } : {}) } })
    const patch: Partial<AppState> = {}
    if (event.matches.length) {
        const matches = new Map(state.matches)
        for (const match of event.matches) {
            const fetching = match.status === 'matched' && !!match.candidate && !state.choices.has(match.group)
            matches.set(match.group, { status: fetching ? 'searching' : match.status, candidate: match.candidate, candidates: match.candidates, confidence: match.confidence, error: match.error })
            if (fetching) queueDetails(event.scan, match.group, match.candidate!)
        }
        patch.matches = matches
        patch.detailing = awaited.size > 0
        const quota = event.matches.find(match => match.error?.startsWith('TMDB_HTTP_429'))
        if (quota && state.notice === null) patch.notice = quota.error
    }
    if (event.finished) {
        patch.matching = false
        const matches = new Map(patch.matches ?? state.matches)
        // A cancelled or failed job leaves unanswered groups: they become retryable.
        for (const [group, match] of matches) if (match.status === 'searching' && !awaited.has(group)) matches.set(group, { ...match, status: 'pending' })
        patch.matches = matches
        if (event.error && event.error !== 'MATCHING_CANCELLED') patch.notice = event.error
    } else patch.matching = true
    set(patch)
}

export function setFilter(filter: Partial<RowFilter>) { set(state => ({ filter: { ...state.filter, ...filter } })) }
export function clearFilter() { set({ filter: emptyFilter }) }
export function focusRow(path: string | null, open = false) { set(state => ({ focused: path, sheet: open ? path !== null : state.sheet && path !== null })) }
export function openSheet(open: boolean) { set(state => ({ sheet: open && state.focused !== null })) }
export function setChecked(checked: Set<string>) { set({ checked }) }

export function updateRows(patches: Map<string, Partial<MediaRow>>) {
    if (!patches.size) return
    set(state => {
        const next = patchRows(state.rows, state.edits, patches)
        return { rows: next.rows, edits: next.edits, plan: null, planStatus: 'idle' }
    })
}

/** Opens a video in the system player. A server's video is streamed to it. */
export function playVideo(path: string) { void api.openVideo(path).catch(error => toast(t().error(error), 'neutral')) }
/** Shows a file in its folder. A server's files have no folder on this computer. */
export function revealFile(path: string) {
    if (get().workspace.kind === 'sftp') { toast(t().t('sheet.localOnly'), 'neutral'); return }
    void api.reveal(path).catch(error => toast(t().error(error), 'neutral'))
}

/** Forgets the TMDB identity of these files (their own, or their group's). */
export function clearMatches(rows: readonly MediaRow[]) {
    for (const row of rows) if (choiceForRow(get().choices, row)) clearMatch(row)
}

export function updateRow(path: string, patch: Partial<MediaRow>) { updateRows(new Map([[path, patch]])) }

export function selectMatch(choice: GroupChoice, details: SeriesDetails, paths?: string[], assignments?: Map<string, number>) {
    const state = get()
    const change = applyChoice(state.rows, state, choice, details, paths, assignments)
    updateRows(change.patches)
    set({ choices: change.choices, details: change.details, plan: null, planStatus: 'idle' })
}

export function clearMatch(row: MediaRow) {
    const state = get()
    const change = removeChoice(state.rows, state, row)
    updateRows(change.patches)
    set({ choices: change.choices, details: change.details, plan: null, planStatus: 'idle' })
}

export function assignSequence(choice: GroupChoice, details: SeriesDetails, targets: MediaRow[], episodes: Episode[]) {
    selectMatch(choice, details, targets.map(target => target.path), new Map(targets.map((target, index) => [target.path, episodes[index]!.id])))
}

export async function validatePattern() {
    const state = get()
    if (!state.scan || state.scanStatus !== 'done') return
    await act(async () => {
        const review = JSON.parse(await api.validatePattern(state.scan!.id, JSON.stringify([...state.edits.values()]))) as ReviewResult
        const kept = retainChoices(review.rows, get())
        set({ review, rows: review.rows, choices: kept.choices, details: kept.details, plan: null, planStatus: 'idle', sheet: false, planAsked: [] })
    })
    // The groups are confirmed: the exact plan follows at once. Earlier answers and left-out files are replayed.
    if (get().review) await buildPlan()
}

// Identities

const lookups = new Set<string>()

async function lookup(group: IdentityGroup) {
    if (lookups.has(group.id)) return
    lookups.add(group.id)
    const review = get().scan
    const searching = (state: AppState) => new Map(state.matches).set(group.id, {
        status: 'searching', candidate: null, candidates: state.matches.get(group.id)?.candidates ?? [], confidence: null, error: null,
    } satisfies MatchState)
    set(state => ({ matches: searching(state) }))
    try {
        const outcome = await lookupGroup(group, api.search)
        let details: SeriesDetails | null = null
        if (outcome.automatic) {
            details = outcome.automatic.kind === 'movie' ? { identity: outcome.automatic, groups: [], episodes: [] }
                : await api.details(outcome.automatic, 'aired', '')
        }
        if (get().scan !== review) return
        set(state => {
            const matches = new Map(state.matches).set(group.id, details ? { ...outcome.state, status: 'matched' } : outcome.state)
            if (!details || state.choices.has(group.id)) return { matches }
            return {
                matches,
                choices: new Map(state.choices).set(group.id, { group: group.id, identity: details.identity, order: 'aired', episodeGroup: '' }),
                details: new Map(state.details).set(group.id, details),
            }
        })
    } catch (error) {
        if (get().scan !== review) return
        set(state => ({
            matches: new Map(state.matches).set(group.id, { status: 'error', candidate: null, candidates: [], confidence: null,
                error: errorCode(error) || 'OPERATION_FAILED' }),
        }))
    } finally { lookups.delete(group.id) }
}

/** Entering the identities step looks up, three at a time, every group TMDB has not answered yet. */
export async function lookupMissing() {
    const state = get()
    if (!state.scan || state.scanStatus !== 'done' || state.matching) return
    // Groups the scan job already answered (or is answering) are left alone; edited groups are looked up here.
    const groups = identityGroups(state.rows, state.choices)
        .filter(group => !state.matches.has(group.id) && groupStatus(group, state.choices, state.matches) === 'pending' && !lookups.has(group.id))
    if (!groups.length) return
    await runPool(groups, 3, lookup)
}

export function retryLookup(group: IdentityGroup) {
    const state = get()
    if (state.scan && state.scan.rows.some(row => row.group === group.id) && !state.matching) {
        set({ matching: true, matches: new Map(state.matches).set(group.id, { ...(state.matches.get(group.id) ?? { candidate: null, candidates: [], confidence: null }), status: 'searching', error: null }) })
        void api.retryMatching(state.scan.id, [group.id]).catch(error => set({ notice: error, matching: false }))
        return
    }
    void lookup(group)
}

export async function chooseIdentity(group: string, candidate: Candidate) {
    await act(async () => {
        const details = await api.details(candidate, 'aired', '')
        set(state => ({
            choices: new Map(state.choices).set(group, { group, identity: details.identity, order: 'aired', episodeGroup: '' }),
            details: new Map(state.details).set(group, details), plan: null, planStatus: 'idle',
        }))
    })
}

export async function changeOrder(group: string, episodeGroup: string) {
    const state = get()
    const choice = state.choices.get(group)
    const order = state.details.get(group)?.groups.find(item => item.id === episodeGroup)?.order ?? (episodeGroup ? undefined : 'aired')
    if (!choice || !order) return
    await act(async () => {
        const details = await api.details(choice.identity, order, episodeGroup)
        set(current => ({
            choices: new Map(current.choices).set(group, { ...choice, order, episodeGroup }),
            details: new Map(current.details).set(group, details), plan: null, planStatus: 'idle',
        }))
    })
}

export function clearIdentity(group: string) {
    const change = removeGroupChoice(get(), group)
    set({ ...change, plan: null, planStatus: 'idle' })
}

// Plan

async function preparePlan(skipped: string[]): Promise<Plan> {
    const state = get()
    let plan = await api.plan(state.review!.id, [...state.choices.values()], skipped)
    // Without a server-side skip, a regenerated plan replays the answers already given.
    for (const { source, competing, resolution } of get().resolutions) {
        const operation = plan.operations.find(item => item.source === source)
        // Once another answer is taken back, the question may be about another copy: it is asked again.
        if (operation?.issue && operation.competingPath && operation.competingPath === competing) plan = await api.resolveConflict(plan.id, source, resolution).catch(() => plan)
    }
    return plan
}

export async function buildPlan() {
    const state = get()
    if (!state.review || state.planStatus === 'building') return
    set({ step: 'plan', planStatus: 'building', planError: null, notice: null })
    progress.set({ plan: null })
    try {
        const plan = await preparePlan(get().skipped)
        set({ plan, planStatus: 'ready' })
    } catch (error) {
        // A stopped preparation goes back to the files without an error.
        if (errorCode(error) === 'PLAN_CANCELLED') set({ planStatus: 'idle', step: 'files' })
        else set({ planStatus: 'error', planError: error })
    } finally { progress.set({ plan: null }) }
}

function setPlan(plan: Plan) {
    if (get().recovery) set(state => ({ recovery: state.recovery && { ...state.recovery, plan } }))
    else set({ plan })
}

function currentPlan(): Plan | null {
    const state = get()
    return state.recovery?.plan ?? (state.page === 'workflow' ? state.plan : null)
}

export async function skipOperation(source: string) {
    const plan = currentPlan()
    if (!plan) return
    await act(async () => {
        setPlan(await api.omitOperation(plan.id, source))
        if (!get().recovery) set(state => ({ skipped: [...new Set([...state.skipped, source])] }))
    })
}

/** Leaves several steps out of the plan at once (the selection of the plan table), one plan after the other. */
export async function skipOperations(sources: readonly string[]) {
    let plan = currentPlan()
    if (!plan || !sources.length) return
    await act(async () => {
        for (const source of sources) {
            plan = await api.omitOperation(plan!.id, source)
            setPlan(plan)
        }
        if (!get().recovery) set(state => ({ skipped: [...new Set([...state.skipped, ...sources])] }))
    })
}

/** Puts a left-out file back into the plan: the plan is prepared again with the other answers replayed. */
export async function putBack(source: string) {
    return putBackAll([source])
}

/** Puts several left-out files back with one new preparation of the plan. */
export async function putBackAll(sources: readonly string[]) {
    if (get().recovery || !sources.length) return
    const back = new Set(sources)
    set(state => ({ skipped: state.skipped.filter(item => !back.has(item)), resolutions: state.resolutions.filter(item => !back.has(item.source)) }))
    await buildPlan()
}

/** Takes back the answer given for a duplicate: the question is asked again. */
export async function forgetAnswer(source: string) {
    if (get().recovery) return
    set(state => ({ resolutions: state.resolutions.filter(item => item.source !== source) }))
    await buildPlan()
}

export async function answer(source: string, value: Answer) {
    const plan = currentPlan()
    if (!plan) return
    const competing = plan.operations.find(item => item.source === source)?.competingPath ?? null
    if (value === 'ignore') {
        // A plan that announces "ignore" resolves it on the server and keeps the other answers.
        if (!plan.operations.find(item => item.source === source)?.answers?.includes('ignore')) return skipOperation(source)
        await act(async () => {
            setPlan(await api.resolveConflict(plan.id, source, 'ignore'))
            if (!get().recovery) set(state => ({ resolutions: [...state.resolutions, { source, competing, resolution: 'ignore' }] }))
        })
        return
    }
    const resolution = resolutionFor(value)
    await act(async () => {
        setPlan(await api.resolveConflict(plan.id, source, resolution))
        if (!get().recovery) set(state => ({ resolutions: [...state.resolutions, { source, competing, resolution }] }))
    })
}

/** Keeps the better copy of every duplicate the file names or sizes can tell apart; the others stay asked. */
export async function keepBestCopies(canSkip: boolean) {
    const plan = currentPlan()
    if (!plan) return
    await act(async () => {
        let next = plan
        let best = keepBest(next, questions(next, canSkip).list)
        // An answer may change which copy another question is about, so the copies are compared again after each one.
        // Every answer closes a question or moves it to another copy; the bound only guards against a plan that never settles.
        for (let left = 4 * plan.operations.length; best.decisions.length && left > 0; left--) {
            const { source, answer: value } = best.decisions[0]!
            const competing = next.operations.find(item => item.source === source)?.competingPath ?? null
            const resolution = resolutionFor(value)
            next = await api.resolveConflict(next.id, source, resolution)
            setPlan(next)
            if (!get().recovery) set(state => ({ resolutions: [...state.resolutions, { source, competing, resolution }] }))
            best = keepBest(next, questions(next, canSkip).list)
        }
        if (best.undecided) toast(t().t('plan.batch.undecided', { count: best.undecided }), 'neutral')
    })
}

export async function execute() {
    const state = get()
    if (!state.plan || state.running) return
    const plan = state.plan
    lastCompleted = 0
    set({ step: 'result', running: true, result: null, notice: null, interrupted: null })
    progress.set({ execution: { id: plan.id, completed: 0, total: plan.operations.length, pending: null, status: 'running' } })
    try {
        const result = await api.execute(plan.id)
        reconcile(result)
        set({ result, plan: null, review: null, skipped: [], resolutions: [] })
    } catch (error) {
        const lost = ['WORKSPACE_HOST_RESTARTED', 'WORKSPACE_HOST_FAILED', 'SFTP_DISCONNECTED', 'WORKSPACE_UNAVAILABLE'].includes(errorCode(error))
        // The engine or the server went away mid-sort: say how far it got and offer to check and resume.
        if (lost) set({ interrupted: { done: lastCompleted, total: plan.operations.length }, notice: error, step: 'result' })
        else set({ notice: error, step: 'plan' })
    } finally {
        set({ running: false })
        progress.set({ execution: null })
        void api.workspace().then(workspace => set({ workspace })).catch(() => {})
    }
}

function reconcile(result: RunEntry) {
    set(state => {
        const rows = remainingScanRows(state.rows, result)
        if (rows === state.rows) return {}
        const paths = new Set(rows.map(row => row.path))
        const edits = new Map([...state.edits].filter(([path]) => paths.has(path)))
        const checked = new Set([...state.checked].filter(path => paths.has(path)))
        return {
            rows, edits, checked, scan: state.scan && { ...state.scan, rows: remainingScanRows(state.scan.rows, result) },
            focused: state.focused && paths.has(state.focused) ? state.focused : rows.find(row => !row.ignored)?.path ?? null,
        }
    })
}

export function continueRemaining() {
    set({ step: 'files', result: null, notice: null, review: null })
}

/** After a sort: back to the start, where the folder can be analysed again or another one chosen. */
export function newAnalysis() {
    resetWorkflow()
    set({ page: 'workflow', interrupted: null })
}

/** After an interrupted sort: opens the resume plan of the run that stopped, as recorded in the history. */
export async function resumeInterrupted() {
    await act(async () => {
        const runs = await api.history()
        const run = runs.find(entry => canResume(entry) && !entry.dismissed)
        if (!run) { set({ interrupted: null }); openHistoryFor(runs[0]?.id ?? ''); return }
        set({ interrupted: null })
        void openRecovery('resume', run.id, 'workflow')
    })
}

export function dismissInterrupted() { set({ interrupted: null }) }

// Restore and resume

export async function openRecovery(mode: 'restore' | 'resume', runId: string, origin: 'workflow' | 'history') {
    if (get().running || get().recovery?.status === 'running') return
    set({ recovery: { mode, origin, runId, status: 'loading', plan: null, result: null, error: null }, notice: null, interrupted: null, page: origin === 'history' ? 'history' : 'workflow' })
    try {
        const plan = mode === 'restore' ? await api.rollbackPlan(runId) : await api.resumePlan(runId)
        set(state => ({ recovery: state.recovery && { ...state.recovery, plan, status: 'ready' } }))
    } catch (error) {
        set(state => ({ recovery: state.recovery && { ...state.recovery, status: 'error', error } }))
    }
}

export async function runRecovery() {
    const recovery = get().recovery
    if (!recovery?.plan || recovery.status !== 'ready') return
    const plan = recovery.plan
    set({ recovery: { ...recovery, status: 'running' }, notice: null })
    progress.set({ execution: { id: plan.id, completed: 0, total: plan.operations.length, pending: null, status: 'running' } })
    try {
        const result = recovery.mode === 'restore' ? await api.rollback(plan.id) : await api.execute(plan.id)
        if (recovery.mode === 'resume') reconcile(result)
        set(state => ({ recovery: state.recovery && { ...state.recovery, status: 'done', result } }))
        void loadHistory()
    } catch (error) {
        set(state => ({ recovery: state.recovery && { ...state.recovery, status: 'ready' }, notice: error }))
    } finally {
        progress.set({ execution: null })
        void api.workspace().then(workspace => set({ workspace })).catch(() => {})
    }
}

export function closeRecovery() {
    const recovery = get().recovery
    set({ recovery: null, notice: null })
    if (recovery?.origin === 'history') { set({ page: 'history', historySelected: recovery.runId }); void loadHistory() }
}

// History

export async function loadHistory() {
    if (get().historyStatus === 'loading') return
    set({ historyStatus: 'loading', historyError: null })
    try { set({ history: await api.history(), historyStatus: 'ready' }) } catch (error) { set({ historyStatus: 'error', historyError: error }) }
}

export async function historyDetail(id: string): Promise<RunEntry | null> {
    return api.historyRun(id)
}

export function selectHistory(id: string | null) { set({ historySelected: id }) }

export async function clearHistory() {
    if (await confirm('clear-history') !== 'confirm') return
    await act(async () => {
        await api.clearHistory()
        set({ history: [], historySelected: null })
        toast(t().t('history.cleared'))
    })
}

export async function dismissRun(id: string) {
    await act(async () => {
        await api.dismissRun(id)
        toast(t().t('history.dismissed'))
        await loadHistory()
    })
}

export function openHistoryFor(runId: string) {
    toasts.set({ list: [] })
    set({ page: 'history', historySelected: runId || null, notice: null })
    void loadHistory()
}

export function quit() { void api.quit().catch(() => {}) }
