import { open, readFile, rename, rm, stat } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import type { Operation, Plan, RunBlock, RunEntry, RunLocation, RunSummary, SortMode } from '../shared/model.ts'
import { tallyRun } from '../shared/tally.ts'
import { blockedStep, errorCode, syncFile } from '../filesystem/workspace.ts'
import type { Workspace } from '../filesystem/workspace.ts'

type DestinationInfo = { fileId: string | null; modified: number; fingerprint: string }

type Event =
    | { type: 'start'; run: RunEntry }
    | { type: 'clear'; date: string }
    | { type: 'pending'; id: string; source: string }
    | { type: 'done'; id: string; source: string; destinationInfo?: DestinationInfo; created?: string[] }
    | { type: 'skip'; id: string; source: string; reason: string }
    | { type: 'dismiss'; id: string }
    | { type: 'end'; id: string; status: RunEntry['status']; error: string | null; blockedBy?: RunBlock }
    /** Facts learnt after a run ended: another run finished it, or put back part of its files. */
    | { type: 'mark'; id: string; resumedBy?: string; partiallyUndone?: true }

interface State {
    runs: Map<string, RunEntry>
    /** Events about runs that have no start in this file, such as an undo of a Java rollback plan. */
    orphans: Event[]
    cleared: string
    events: number
    size: number
}

export interface JournalOptions {
    /** Rewrite the file once it holds this many events and most of them are progress records. */
    compactAfterEvents?: number
    /** Longest time a `done` record may wait for its sync during a run. */
    groupCommitMs?: number
}

const statuses = new Set<RunEntry['status']>(['running', 'finished', 'failed', 'undone'])
const blockReasons = new Set<RunBlock['reason']>(['SOURCE_CHANGED', 'DESTINATION_FILE_EXISTS', 'DUPLICATE_DESTINATION', 'FILE_CONFLICT'])
const actions = new Set(['trash', 'delete', 'backup', 'remove-folder', 'rename-folder'])
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const isString = (value: unknown): value is string => typeof value === 'string'
const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const nullableString = (value: unknown) => value === null || isString(value)

function validOperation(value: unknown): value is Operation {
    return isObject(value) && isString(value.source) && isString(value.destination) && isNumber(value.size) && isNumber(value.modified)
        && nullableString(value.fileId) && nullableString(value.issue)
        && (value.action === undefined || actions.has(value.action as string))
        && (value.children === undefined || (Array.isArray(value.children) && value.children.every(isString)))
}

function validRun(value: unknown): value is RunEntry {
    return isObject(value) && isString(value.id) && isString(value.date) && isString(value.workspace)
        && Array.isArray(value.operations) && value.operations.every(validOperation)
        && Array.isArray(value.completed) && value.completed.every(isString)
        && nullableString(value.pending) && statuses.has(value.status as RunEntry['status']) && nullableString(value.error)
        && (value.undoes === undefined || isString(value.undoes))
        && (value.createdFolders === undefined || (Array.isArray(value.createdFolders) && value.createdFolders.every(isString)))
        && (value.destination === undefined || isString(value.destination))
        && (value.mode === undefined || value.mode === 'series' || value.mode === 'movies')
        && (value.sources === undefined || (Array.isArray(value.sources) && value.sources.every(item => isObject(item) && isString(item.path)
            && (item.kind === 'folder' || item.kind === 'file'))))
}

function parseEvent(line: string): Event | null {
    let value: unknown
    try { value = JSON.parse(line) } catch { return null }
    if (!isObject(value)) return null
    switch (value.type) {
        case 'start': return validRun(value.run) ? value as Event : null
        case 'clear': return isString(value.date) ? value as Event : null
        case 'pending': return isString(value.id) && isString(value.source) ? value as Event : null
        case 'done': {
            const info = value.destinationInfo
            return isString(value.id) && isString(value.source) && (info === undefined
                || (isObject(info) && nullableString(info.fileId) && isNumber(info.modified) && isString(info.fingerprint)))
                && (value.created === undefined || (Array.isArray(value.created) && value.created.every(isString))) ? value as Event : null
        }
        case 'skip': return isString(value.id) && isString(value.source) && isString(value.reason) ? value as Event : null
        case 'dismiss': return isString(value.id) ? value as Event : null
        case 'end': return isString(value.id) && statuses.has(value.status as RunEntry['status']) && nullableString(value.error)
            && (value.blockedBy === undefined || (isObject(value.blockedBy) && isString(value.blockedBy.source) && blockReasons.has(value.blockedBy.reason as RunBlock['reason']))) ? value as Event : null
        case 'mark': return isString(value.id) && (value.resumedBy === undefined || isString(value.resumedBy))
            && (value.partiallyUndone === undefined || value.partiallyUndone === true) ? value as Event : null
        default: return null
    }
}

/** Operations of a run by source, the first one winning as with a linear search. Built once per run object. */
const operationIndexes = new WeakMap<RunEntry, Map<string, Operation>>()

function operationOf(run: RunEntry, source: string): Operation | undefined {
    let index = operationIndexes.get(run)
    if (!index) {
        index = new Map()
        for (const operation of run.operations) if (!index.has(operation.source)) index.set(operation.source, operation)
        operationIndexes.set(run, index)
    }
    return index.get(source)
}

function applyTo(run: RunEntry, event: Event): void {
    if (event.type === 'pending') run.pending = event.source
    if (event.type === 'done') {
        if (event.destinationInfo) {
            const operation = operationOf(run, event.source)
            if (operation) Object.assign(operation, event.destinationInfo)
        }
        run.completed.push(event.source)
        if (event.created?.length) (run.createdFolders ??= []).push(...event.created)
        run.pending = null
    }
    if (event.type === 'skip') {
        (run.skipped ??= []).push({ source: event.source, reason: event.reason })
        run.pending = null
    }
    if (event.type === 'dismiss') {
        run.dismissed = true
        if (run.status === 'running') run.status = 'failed'
    }
    if (event.type === 'end') {
        run.status = event.status
        run.error = event.error
        if (event.blockedBy) run.blockedBy = event.blockedBy
    }
    if (event.type === 'mark') {
        if (event.resumedBy) {
            // Finished by another run: no longer failed nor resumable.
            run.resumedBy = event.resumedBy
            run.dismissed = true
            if (run.status === 'running' || run.status === 'failed') { run.status = 'finished'; run.error = null }
        }
        if (event.partiallyUndone) run.partiallyUndone = true
    }
}

function apply(state: State, event: Event): void {
    state.events++
    if (event.type === 'clear') {
        state.cleared = event.date
        return
    }
    if (event.type === 'start') {
        state.runs.set(event.run.id, structuredClone(event.run))
        return
    }
    const run = state.runs.get(event.id)
    if (run) applyTo(run, event)
    else state.orphans.push(event)
}

function errorCodeOf(error: unknown, fallback: string): string {
    return error instanceof Error && /^[A-Z][A-Z\d_]+$/u.test(error.message) ? error.message : fallback
}

const folderStep = (operation: Operation) => operation.action === 'remove-folder' || operation.action === 'rename-folder'
/** blocker() answer for a step whose file is already back in place. */
const restored = 'ALREADY_RESTORED'

/**
 * Reads where a run happened from its `workspace` identity: JSON `[scope, folder]`, scope being `local` or the JSON
 * `["sftp", host, port, user]`. Entries of the original application only kept a folder path, read as a local folder.
 */
export function locationOf(workspace: string): RunLocation | null {
    try {
        const parsed: unknown = JSON.parse(workspace)
        if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== 'string' || typeof parsed[1] !== 'string' || !parsed[1]) return null
        const [scope, folder] = parsed as [string, string]
        if (scope === 'local') return { kind: 'local', folder }
        const tag: unknown = JSON.parse(scope)
        if (!Array.isArray(tag) || tag[0] !== 'sftp' || typeof tag[1] !== 'string' || !Number.isInteger(tag[2]) || typeof tag[3] !== 'string') return null
        return { kind: 'sftp', folder, connection: { host: tag[1], port: tag[2] as number, username: tag[3] } }
    } catch {
        return /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]|\/)/iu.test(workspace) ? { kind: 'local', folder: workspace } : null
    }
}

/**
 * The run with its `location`, which is derived and never stored. Runs recorded before selections existed were bounded
 * by their folder alone: it is their destination and their only source.
 */
function located<T extends RunEntry>(run: T): T {
    const location = locationOf(run.workspace)
    if (location) {
        location.destination = run.destination ?? location.folder
        location.sources = run.sources?.map(item => ({ ...item })) ?? [{ path: location.folder, kind: 'folder' }]
        run.location = location
    } else delete run.location
    return run
}

function summarize(run: RunEntry): RunSummary {
    const { operations, completed, skipped, ...rest } = run
    const tally = tallyRun(operations, completed)
    return {
        ...located(structuredClone(rest) as RunEntry), total: operations.length, done: completed.length, skipped: skipped?.length ?? 0,
        removals: tally.trashed + tally.deleted, placed: tally.placed, trashed: tally.trashed,
    }
}

/**
 * How an event reaches the disk. `always`: synced before the call returns. `grouped`: written to the operating system
 * before the call returns, which keeps it if the app crashes or is killed, and synced at most `groupCommitMs` later.
 */
type Durability = 'always' | 'grouped'

/**
 * Append-only run journal; the file is compacted atomically.
 * During a run one append handle stays open. A step's `pending` record is written before the step starts, so an
 * interrupted step is always found again; `done` records are synced in groups and the run's `end` is synced.
 */
export class Journal {
    private state: State | null = null
    private queue: Promise<unknown> = Promise.resolve()
    private readonly compactAfter: number
    private readonly groupCommitMs: number
    private handle: FileHandle | null = null
    private lastSync = 0
    private unsynced = false
    private syncTimer: ReturnType<typeof setTimeout> | null = null

    constructor(readonly file: string, options: JournalOptions = {}) {
        this.compactAfter = options.compactAfterEvents ?? 2000
        this.groupCommitMs = options.groupCommitMs ?? 100
    }

    private serial<T>(task: () => Promise<T>): Promise<T> {
        const next = this.queue.catch(() => {}).then(task)
        this.queue = next
        return next
    }

    private async load(): Promise<State> {
        const size = await stat(this.file).then(info => info.size, error => {
            if (errorCode(error) === 'ENOENT') return 0
            throw error
        })
        // Reuse the parsed state unless something else changed the file.
        if (this.state && this.state.size === size) return this.state
        const source = size ? await readFile(this.file, 'utf8') : ''
        const state: State = { runs: new Map(), orphans: [], cleared: '', events: 0, size: Buffer.byteLength(source) }
        for (const line of source.split('\n')) {
            const event = line.trim() ? parseEvent(line) : null
            if (event) apply(state, event)
        }
        this.state = state
        return state
    }

    /**
     * Appends one event. `keepOpen` leaves the append handle open for the next event of a running run;
     * any other event closes it, so the file is never held between runs.
     */
    private record(event: Event, durability: Durability = 'always', keepOpen = false): Promise<void> {
        return this.serial(async () => {
            // While the handle is open this journal is the only writer and its state is current.
            const state = this.handle && this.state ? this.state : await this.load()
            const line = '\n' + JSON.stringify(event) + '\n'
            try {
                this.handle ??= await open(this.file, 'a', 0o600)
                await this.handle.writeFile(line)
                this.unsynced = true
                if (durability === 'always' || !keepOpen || performance.now() - this.lastSync >= this.groupCommitMs) await this.sync()
                else this.syncTimer ??= setTimeout(() => {
                    this.syncTimer = null
                    void this.serial(() => this.sync()).catch(() => {})
                }, this.groupCommitMs).unref()
            } catch (error) {
                await this.closeHandle()
                throw error
            }
            if (!keepOpen) await this.closeHandle()
            state.size += Buffer.byteLength(line)
            apply(state, event)
            if (event.type === 'clear' || (event.type === 'end' && state.events > this.compactAfter
                && state.events > 2 * (state.runs.size + state.orphans.length + 1))) await this.compact(state)
        })
    }

    private async sync(): Promise<void> {
        if (!this.handle || !this.unsynced) return
        await this.handle.sync()
        this.unsynced = false
        this.lastSync = performance.now()
    }

    private async closeHandle(): Promise<void> {
        if (this.syncTimer) clearTimeout(this.syncTimer)
        this.syncTimer = null
        const handle = this.handle
        this.handle = null
        this.unsynced = false
        await handle?.close().catch(() => {})
    }

    /** Rewrites the journal as one event per run. The new file replaces the old one only once it is on disk. */
    private async compact(state: State): Promise<void> {
        const runs = [...state.runs.values()].filter(run => run.date > state.cleared)
        const orphans = state.cleared ? [] : state.orphans
        const events: Event[] = [
            ...state.cleared ? [{ type: 'clear', date: state.cleared } as const] : [],
            ...runs.map(run => ({ type: 'start', run } as const)), ...orphans,
        ]
        const contents = events.map(event => JSON.stringify(event) + '\n').join('')
        const temporary = this.file + '.compact-' + randomUUID()
        try {
            await syncFile(temporary, contents)
            await rename(temporary, this.file)
        } catch {
            await rm(temporary, { force: true }).catch(() => {})
            return
        }
        state.runs = new Map(runs.map(run => [run.id, run]))
        state.orphans = [...orphans]
        state.events = events.length
        state.size = Buffer.byteLength(contents)
    }

    /** Every run, newest first, with legacy runs merged in. The runs are the journal's own objects: copy before handing out. */
    private async merged(legacy: RunEntry[]): Promise<RunEntry[]> {
        const state = await this.serial(() => this.load())
        const runs = new Map(legacy.map(run => [run.id, structuredClone(run)]))
        for (const event of state.orphans) {
            const run = 'id' in event ? runs.get(event.id) : undefined
            if (run && event.type !== 'start' && event.type !== 'clear') applyTo(run, event)
        }
        for (const [id, run] of state.runs) runs.set(id, run)
        return [...runs.values()].filter(run => run.date > state.cleared).sort((a, b) => b.date.localeCompare(a.date))
    }

    async history(legacy: RunEntry[] = []): Promise<RunEntry[]> {
        return (await this.merged(legacy)).map(run => located(structuredClone(run)))
    }

    /** The history without operation lists, newest first: cheap to send as a whole. */
    async summaries(legacy: RunEntry[] = []): Promise<RunSummary[]> {
        return (await this.merged(legacy)).map(summarize)
    }

    /** One run of the history with all its operations, or undefined when it is unknown or cleared. */
    async run(id: string, legacy: RunEntry[] = []): Promise<RunEntry | undefined> {
        const run = (await this.merged(legacy.filter(item => item.id === id))).find(item => item.id === id)
        return run && located(structuredClone(run))
    }

    async clear(): Promise<void> {
        await this.record({ type: 'clear', date: new Date().toISOString() })
    }

    /**
     * Marks an interrupted run as resolved by the user. It stays in the history, can no longer be resumed,
     * and its completed moves can still be undone.
     */
    async dismiss(id: string): Promise<void> {
        const run = await this.run(id)
        if (!run || run.operations.length === 0 || run.status === 'finished' || run.status === 'undone') throw new Error('RUN_UNAVAILABLE')
        await this.record({ type: 'dismiss', id })
    }

    async scanResult(workspace: Workspace, summary: string, metrics: Record<string, string>, error: string | null, subject?: string): Promise<void> {
        await this.record({ type: 'start', run: {
            id: randomUUID(), date: new Date().toISOString(), workspace: workspace.scope, operations: [],
            completed: [], pending: null, status: error ? 'failed' : 'finished', error, summary, metrics,
            ...(subject ? { subject } : {}),
        } })
    }

    /**
     * Runs an approved plan. `about.undoes` names the run whose files this one puts back; `about.subject` is the folder
     * the user analysed.
     */
    async execute(
        workspace: Workspace, plan: Plan, notify: (run: RunEntry) => void, trash?: (path: string) => Promise<void>,
        about: { undoes?: string; subject?: string; mode?: SortMode } = {},
    ): Promise<RunEntry> {
        if (!plan.operations.length || plan.operations.some(operation => operation.issue)) throw new Error('PLAN_BLOCKED')
        // The absolute destination and items, so History can check and reopen exactly those later.
        const bounds = workspace.recordedBounds()
        const run: RunEntry = {
            id: randomUUID(), date: new Date().toISOString(), workspace: workspace.scope,
            ...(bounds ? { destination: bounds.destination, sources: bounds.sources } : {}), ...(about.mode ? { mode: about.mode } : {}),
            operations: plan.operations.map(({ answers: _answers, ...item }) => ({ ...item })),
            completed: [], pending: null, status: 'running', error: null,
            ...(about.undoes ? { undoes: about.undoes } : {}), ...(about.subject !== undefined ? { subject: about.subject } : {}),
        }
        await this.record({ type: 'start', run }, 'always', true)
        let lastUpdate = 0
        /** Folders known to exist, so each destination folder is looked up once per run. */
        const present = new Set<string>()
        try {
            try { await workspace.checkPlan(plan.operations) } catch (error) {
                // Nothing moved yet: say which file stopped the run rather than leaving a step pending.
                const blocked = blockedStep(error)
                if (blocked) run.blockedBy = blocked
                throw error
            }
            for (const operation of run.operations) {
                await this.record({ type: 'pending', id: run.id, source: operation.source }, 'grouped', true)
                run.pending = operation.source
                const created = operation.action ? [] : await this.missingFolders(workspace, operation.destination, present)
                let moved
                try { moved = await workspace.apply(operation, trash) } catch (error) {
                    // Folder cleanup and the sorted-folder rename are conveniences: record why and keep going.
                    if (!folderStep(operation)) throw error
                    const reason = errorCodeOf(error, 'OPERATION_FAILED')
                    await this.record({ type: 'skip', id: run.id, source: operation.source, reason }, 'grouped', true)
                    ;(run.skipped ??= []).push({ source: operation.source, reason })
                    run.pending = null
                    continue
                }
                const destinationInfo = moved ? {
                    fileId: moved.id, modified: moved.modified,
                    fingerprint: await workspace.fingerprint(operation.destination, moved.size),
                } : undefined
                await this.record({ type: 'done', id: run.id, source: operation.source, ...(destinationInfo ? { destinationInfo } : {}),
                    ...(created.length ? { created } : {}) }, 'grouped', true)
                if (destinationInfo) Object.assign(operation, destinationInfo)
                if (created.length) (run.createdFolders ??= []).push(...created)
                run.completed.push(operation.source)
                run.pending = null
                if (performance.now() - lastUpdate > 120) {
                    notify(run)
                    lastUpdate = performance.now()
                }
            }
            run.status = 'finished'
        } catch (error) {
            run.status = 'failed'
            run.error = errorCodeOf(error, 'OPERATION_FAILED')
        }
        await this.record({ type: 'end', id: run.id, status: run.status, error: run.error, ...(run.blockedBy ? { blockedBy: run.blockedBy } : {}) })
        notify(run)
        return run
    }

    /** The folders above `destination` that do not exist yet, outermost first: moving there creates them. */
    private async missingFolders(workspace: Workspace, destination: string, present: Set<string>): Promise<string[]> {
        const missing: string[] = []
        const segments = destination.split('/').slice(0, -1)
        try {
            for (let index = 1; index <= segments.length; index++) {
                const folder = segments.slice(0, index).join('/')
                const key = workspace.pathKey(folder)
                if (present.has(key)) continue
                const info = await workspace.inspect(folder)
                if (info) present.add(key)
                else missing.push(folder)
            }
        } catch {
            // Unknown: the step itself reports the problem. Leaving folders out only means undo keeps them.
            return []
        }
        return missing
    }

    /** Works out which step of an interrupted run actually happened. */
    private async settlePending(workspace: Workspace, run: RunEntry, completed: Set<string>): Promise<void> {
        if (!run.pending || run.dismissed) return
        const pending = run.operations.find(item => item.source === run.pending)
        if (!pending) return
        const state = await workspace.courseOfMove(pending)
        if (state === 'ambiguous') throw new Error('RECOVERY_REQUIRED')
        // 'linked' (both names point to the one file) stays pending: applying it again finishes the move.
        if (state === 'done') completed.add(pending.source)
    }

    /**
     * Reverses the completed steps of a run. Removed copies cannot be restored here and are listed in `excluded`;
     * so is every step whose file is missing, changed or blocked, while the other steps stay in the plan.
     */
    async rollbackPlan(workspace: Workspace, run: RunEntry): Promise<Plan> {
        if (workspace.scope !== run.workspace || run.status === 'undone' || !run.operations.length) throw new Error('ROLLBACK_UNAVAILABLE')
        // Planning only reads; the undo run checks every step again before it acts.
        workspace = workspace.snapshot()
        const completed = new Set(run.completed)
        let linked: Operation | undefined
        // Checked even when the run was dismissed or resumed: the step may have happened before the interruption.
        if (run.pending && !completed.has(run.pending)) {
            const pending = run.operations.find(item => item.source === run.pending)
            const state = pending ? await workspace.courseOfMove(pending) : 'pending'
            if (state === 'ambiguous' && !run.dismissed) throw new Error('RECOVERY_REQUIRED')
            if (state === 'done') completed.add(pending!.source)
            if (state === 'linked') { completed.add(pending!.source); linked = pending }
        }
        const operations: Operation[] = []
        const plannedBySource = new Map<string, Operation>()
        const excluded: Plan['excluded'] = []
        for (const original of [...run.operations].reverse()) {
            if (!completed.has(original.source) || original.action === 'remove-folder') continue
            if (original.action === 'trash' || original.action === 'delete') {
                excluded.push({ path: original.source, reason: original.action === 'trash' ? 'RESTORE_FROM_TRASH' : 'DELETION_NOT_REVERSIBLE' })
                continue
            }
            const { answers: _answers, competingPath: _competing, ...rest } = original
            const operation: Operation = { ...rest, source: original.destination, destination: original.source, issue: null }
            const reason = await this.blocker(workspace, operation, plannedBySource, original === linked)
            // Put back already, for instance by an undo that was interrupted: nothing left to do for this step.
            if (reason === restored) continue
            if (reason) excluded.push({ path: operation.source, reason })
            else {
                operations.push(operation)
                if (!plannedBySource.has(operation.source)) plannedBySource.set(operation.source, operation)
            }
        }
        // Folders the run created go too, innermost first, when they still exist; the step itself checks they are empty.
        const folders = [...new Set(run.createdFolders ?? [])].sort((a, b) => b.split('/').length - a.split('/').length || b.localeCompare(a))
        for (const folder of folders) {
            const info = await workspace.inspect(folder).catch(() => null)
            if (info?.type !== 'folder') continue
            operations.push({ source: folder, destination: '', size: 0, modified: 0, fileId: null, issue: null, action: 'remove-folder', children: [] })
        }
        return { id: randomUUID(), operations, excluded }
    }

    private async blocker(workspace: Workspace, operation: Operation, planned: ReadonlyMap<string, Operation>, linked = false): Promise<string | null> {
        try {
            if (folderStep(operation)) {
                const course = await workspace.courseOfMove(operation)
                return course === 'pending' ? null : course === 'done' ? restored : 'FOLDER_CHANGED'
            }
            const earlier = planned.get(operation.destination)
            if (earlier) {
                try { await workspace.checkPlan([earlier, operation]); return null } catch { return 'FILE_CONFLICT' }
            }
            const course = await workspace.courseOfMove(operation)
            if (course === 'done') return restored
            // Two names for one file: applying the step finishes the interrupted move.
            if (course === 'pending' || course === 'linked') return null
            const [source, destination] = await Promise.all([workspace.inspect(operation.source), workspace.inspect(operation.destination)])
            if (!source) return 'FILE_MISSING'
            if (destination) return 'DESTINATION_OCCUPIED'
            return 'FILE_CHANGED'
        } catch (error) { return errorCodeOf(error, 'UNSAFE_PATH') }
    }

    /** Says which side of a step that can no longer run changed: its file, or the place it goes to. */
    private async conflictOf(workspace: Workspace, operation: Operation): Promise<string> {
        if (operation.action === 'trash' || operation.action === 'delete') return (await workspace.courseOfMove(operation).catch(() => null)) === 'done' ? 'FILE_MISSING' : 'FILE_CHANGED'
        const [source, destination] = await Promise.all([workspace.inspect(operation.source), workspace.inspect(operation.destination)]).catch(() => [null, null])
        if (!source) return 'FILE_MISSING'
        if (destination) return 'DESTINATION_OCCUPIED'
        return 'FILE_CHANGED'
    }

    async markUndone(id: string): Promise<void> {
        await this.record({ type: 'end', id, status: 'undone', error: null })
    }

    /**
     * Records the end of an undo of run `id`. A complete undo marks the run undone and closes the interrupted undos
     * of the same run, which have nothing left to do; a partial one keeps the run restorable for the rest.
     */
    async undoFinished(id: string, complete: boolean): Promise<void> {
        if (!complete) { await this.record({ type: 'mark', id, partiallyUndone: true }); return }
        await this.markUndone(id)
        const state = await this.serial(() => this.load())
        const stale = [...state.runs.values()].filter(run => run.undoes === id && !run.dismissed && (run.status === 'running' || run.status === 'failed'))
        for (const run of stale) await this.record({ type: 'dismiss', id: run.id })
    }

    /** Run `id` was interrupted and the run `by` finished it. */
    async resumed(id: string, by: string): Promise<void> {
        await this.record({ type: 'mark', id, resumedBy: by })
    }

    /** Whether every file of `run` is back where it was: nothing is left to put back and nothing is blocked. */
    async fullyUndone(workspace: Workspace, run: RunEntry): Promise<boolean> {
        const plan = await this.rollbackPlan(workspace, run).catch(() => null)
        return !!plan && !plan.excluded.length && plan.operations.every(folderStep)
    }

    /** Continues an interrupted run. Steps that can no longer run are listed in `excluded` with a reason. */
    async resumePlan(workspace: Workspace, run: RunEntry): Promise<Plan> {
        if (workspace.scope !== run.workspace || !['failed', 'running'].includes(run.status) || run.dismissed
            || !run.operations.length) throw new Error('RESUME_UNAVAILABLE')
        // Planning only reads; the resumed run checks every step again before it acts.
        workspace = workspace.snapshot()
        const completed = new Set(run.completed)
        await this.settlePending(workspace, run, completed)
        const operations: Operation[] = []
        // Steps already done are simply not in the plan: they are not left out.
        const excluded: Plan['excluded'] = []
        const plannedBySource = new Map<string, Operation>()
        for (const original of run.operations) {
            if (completed.has(original.source)) continue
            const { answers: _answers, ...operation } = original
            try {
                const earlier = plannedBySource.get(operation.destination)
                await workspace.checkPlan(earlier ? [earlier, operation] : [operation])
                operations.push(operation)
                if (!operation.issue && !plannedBySource.has(operation.source)) plannedBySource.set(operation.source, operation)
            } catch (error) {
                const code = errorCodeOf(error, 'FILE_CONFLICT')
                excluded.push({ path: operation.source, reason: code === 'FILE_CONFLICT' ? await this.conflictOf(workspace, operation) : code })
            }
        }
        return { id: randomUUID(), operations, excluded }
    }
}
