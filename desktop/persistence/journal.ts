import { open, readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import type { Operation, Plan, RunEntry } from '../shared/model.ts'
import { errorCode } from '../filesystem/workspace.ts'
import type { Workspace } from '../filesystem/workspace.ts'

type Event =
    | { type: 'start'; run: RunEntry }
    | { type: 'clear'; date: string }
    | { type: 'pending'; id: string; source: string }
    | { type: 'done'; id: string; source: string; destinationInfo?: { fileId: string | null; modified: number; fingerprint: string } }
    | { type: 'end'; id: string; status: RunEntry['status']; error: string | null }

export class Journal {
    constructor(private readonly file: string) {}

    private async record(event: Event): Promise<void> {
        const file = await open(this.file, 'a', 0o600)
        try {
            await file.writeFile('\n' + JSON.stringify(event) + '\n')
            await file.sync()
        } finally { await file.close() }
    }

    async history(legacy: RunEntry[] = []): Promise<RunEntry[]> {
        const source = await readFile(this.file, 'utf8').catch(error => {
            if (errorCode(error) === 'ENOENT') return ''
            throw error
        })
        const runs = new Map(legacy.map(run => [run.id, run]))
        let cleared = ''
        for (const line of source.split('\n').filter(Boolean)) {
            let event: Event
            try { event = JSON.parse(line) as Event } catch { continue }
            if (!event || typeof event !== 'object') continue
            if (event.type === 'clear') {
                if (typeof event.date === 'string') cleared = event.date
                continue
            }
            if (event.type === 'start') {
                runs.set(event.run.id, event.run)
                continue
            }
            const run = runs.get(event.id)
            if (!run) continue
            if (event.type === 'pending') run.pending = event.source
            if (event.type === 'done') {
                if (event.destinationInfo) {
                    const operation = run.operations.find(item => item.source === event.source)
                    if (operation) Object.assign(operation, event.destinationInfo)
                }
                run.completed.push(event.source)
                run.pending = null
            }
            if (event.type === 'end') {
                run.status = event.status
                run.error = event.error
            }
        }
        return [...runs.values()].filter(run => run.date > cleared).sort((a, b) => b.date.localeCompare(a.date))
    }

    async clear(): Promise<void> {
        await this.record({ type: 'clear', date: new Date().toISOString() })
    }

    async scanResult(workspace: Workspace, summary: string, metrics: Record<string, string>, error: string | null, subject?: string): Promise<void> {
        await this.record({ type: 'start', run: {
            id: randomUUID(), date: new Date().toISOString(), workspace: workspace.scope, operations: [],
            completed: [], pending: null, status: error ? 'failed' : 'finished', error, summary, metrics,
            ...(subject ? { subject } : {}),
        } })
    }

    async execute(workspace: Workspace, plan: Plan, notify: (run: RunEntry) => void, trash?: (path: string) => Promise<void>): Promise<RunEntry> {
        if (!plan.operations.length || plan.operations.some(operation => operation.issue)) throw new Error('PLAN_BLOCKED')
        const run: RunEntry = {
            id: randomUUID(), date: new Date().toISOString(), workspace: workspace.scope, operations: plan.operations.map(item => ({ ...item })),
            completed: [], pending: null, status: 'running', error: null,
        }
        await this.record({ type: 'start', run })
        let lastUpdate = 0
        try {
            await workspace.checkPlan(plan.operations)
            for (const operation of run.operations) {
                await this.record({ type: 'pending', id: run.id, source: operation.source })
                run.pending = operation.source
                const moved = await workspace.apply(operation, trash)
                const destinationInfo = moved ? {
                    fileId: moved.id, modified: moved.modified,
                    fingerprint: await workspace.fingerprint(operation.destination, moved.size),
                } : undefined
                await this.record({ type: 'done', id: run.id, source: operation.source, ...(destinationInfo ? { destinationInfo } : {}) })
                if (destinationInfo) Object.assign(operation, destinationInfo)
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
            run.error = error instanceof Error && /^[A-Z_]+$/u.test(error.message) ? error.message : 'OPERATION_FAILED'
        }
        await this.record({ type: 'end', id: run.id, status: run.status, error: run.error })
        notify(run)
        return run
    }

    async rollbackPlan(workspace: Workspace, run: RunEntry): Promise<Plan> {
        if (workspace.scope !== run.workspace || run.status === 'undone'
            || run.operations.some(item => item.action === 'delete' || item.action === 'trash')) throw new Error('ROLLBACK_UNAVAILABLE')
        const completed = new Set(run.completed)
        if (run.pending) {
            const pending = run.operations.find(item => item.source === run.pending)
            if (pending) {
                const state = await workspace.courseOfMove(pending)
                if (state === 'ambiguous') throw new Error('RECOVERY_REQUIRED')
                if (state === 'done') completed.add(pending.source)
            }
        }
        const operations: Operation[] = []
        for (const original of [...run.operations].reverse()) {
            if (!completed.has(original.source) || original.action === 'remove-folder') continue
            const operation: Operation = { ...original, source: original.destination, destination: original.source, issue: null }
            try {
                const earlier = operations.find(item => item.source === operation.destination && !item.issue)
                if (earlier) await workspace.checkPlan([earlier, operation])
                else if (await workspace.courseOfMove(operation) !== 'pending') operation.issue = 'FILE_CONFLICT'
            } catch { operation.issue = 'UNSAFE_PATH' }
            operations.push(operation)
        }
        return { id: randomUUID(), operations, excluded: [] }
    }

    async markUndone(id: string): Promise<void> {
        await this.record({ type: 'end', id, status: 'undone', error: null })
    }

    async resumePlan(workspace: Workspace, run: RunEntry): Promise<Plan> {
        if (workspace.scope !== run.workspace || !['failed', 'running'].includes(run.status)
            || !run.operations.length || run.operations.some(item => item.action === 'trash' || item.action === 'delete')) throw new Error('RESUME_UNAVAILABLE')
        const completed = new Set(run.completed)
        if (run.pending) {
            const pending = run.operations.find(item => item.source === run.pending)
            if (pending) {
                const state = await workspace.courseOfMove(pending)
                if (state === 'ambiguous') throw new Error('RECOVERY_REQUIRED')
                if (state === 'done') completed.add(pending.source)
            }
        }
        const operations: Operation[] = []
        for (const original of run.operations) {
            if (completed.has(original.source)) continue
            const operation = { ...original }
            try {
                const earlier = operations.find(item => item.source === operation.destination && !item.issue)
                await workspace.checkPlan(earlier ? [earlier, operation] : [operation])
            } catch { operation.issue = 'FILE_CONFLICT' }
            operations.push(operation)
        }
        return { id: randomUUID(), operations, excluded: [...completed].map(source => ({ path: source, reason: 'ALREADY_SORTED' })) }
    }
}
