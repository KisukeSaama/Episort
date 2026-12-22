import { randomUUID } from 'node:crypto'
import type { Candidate, ConflictAnswer, GroupChoice, MediaRow, Operation, Plan, ReviewResult, RunEntry, ScanResult, SeriesDetails } from '../shared/model.ts'
import type { Workspace } from '../filesystem/workspace.ts'
import type { Journal } from '../persistence/journal.ts'
import { groupFor } from '../domain/filename.ts'
import { remainingScanRows } from '../domain/run-inventory.ts'
import { makePlan, removalOf, resolveConflict } from '../domain/plan.ts'
import type { PlanOptions } from '../domain/plan.ts'

export class Workflow {
    scan: ScanResult | null = null
    private review: ReviewResult | null = null
    private prepared: Plan | null = null
    /** The analysed folder the current plan was made in. */
    private preparedIn: Workspace | null = null
    /** Undo and resume plans work in their run's own folder, which may differ from the analysed folder. */
    private undo: { plan: Plan; runId: string; omitted: boolean; workspace: Workspace } | null = null
    /** Resume plans live apart from the current plan so reviewing one in History keeps the Scan page plan. */
    private resume: { plan: Plan; runId: string; workspace: Workspace } | null = null
    private generation = 0
    busy = false

    reset(): void {
        this.generation++
        this.scan = null
        this.review = null
        this.prepared = null
        this.preparedIn = null
        this.undo = null
        this.resume = null
    }

    validate(scanId: string, edited: MediaRow[]): ReviewResult {
        if (this.busy || !this.scan || this.scan.id !== scanId || this.scan.rows.length < edited.length) throw new Error('STALE_SCAN')
        this.generation++
        const byPath = new Map(edited.map(row => [row.path, row]))
        const rows = this.scan.rows.map(original => {
            const input = byPath.get(original.path)
            if (!input) return original
            if (typeof input.title !== 'string' || typeof input.ignored !== 'boolean'
                || !['series', 'movie', 'unknown', 'extra'].includes(input.kind)
                || !Number.isInteger(input.season ?? 0) || (input.season ?? 0) < 0 || (input.season ?? 0) > 9999
                || !Array.isArray(input.episodes) || input.episodes.some(n => !Number.isInteger(n) || n < 0 || n > 9999)
                || !Number.isInteger(input.year ?? 0) || (input.year ?? 0) < 0 || (input.year ?? 0) > 9999) throw new Error('PATTERN_INVALID')
            const row = {
                ...original, title: input.title.trim().slice(0, 300), kind: input.kind, season: input.season,
                episodes: [...new Set(input.episodes)], year: input.year, ignored: input.ignored,
            }
            if (input.episodeTitle !== original.episodeTitle && typeof input.episodeTitle === 'string') row.episodeTitle = input.episodeTitle.trim().slice(0, 300)
            if (input.absolute === null) row.absolute = null
            if (input.airDate === null) row.airDate = null
            if (input.manualEpisode && Number.isSafeInteger(input.manualEpisode) && input.manualEpisode > 0) row.manualEpisode = input.manualEpisode
            else if (input.manualEpisode === 0) delete row.manualEpisode
            row.group = groupFor(row)
            return row
        })
        this.prepared = null
        this.review = { id: randomUUID(), rows }
        return this.review
    }

    async plan(
        workspace: Workspace, reviewId: string, choices: GroupChoice[], excluded: string[],
        details: (candidate: Candidate, order: GroupChoice['order'], group: string) => Promise<SeriesDetails>,
        options: PlanOptions = {},
    ): Promise<Plan> {
        if (this.busy || !this.review || this.review.id !== reviewId) throw new Error('PATTERN_NOT_VALIDATED')
        this.prepared = null
        const generation = ++this.generation
        const plan = await makePlan(workspace, this.review.rows, choices, excluded,
            choice => details(choice.identity, choice.order, choice.episodeGroup), options)
        if (this.generation !== generation) throw new Error('STALE_PLAN')
        this.prepared = plan
        this.preparedIn = workspace
        return plan
    }

    /** The plan to execute: the current plan or a resume plan. approvedRun's `resumes` names the interrupted run it continues. */
    approved(planId: string): Plan {
        return this.approvedRun(planId).plan
    }

    approvedRun(planId: string): { plan: Plan; resumes: string | null; workspace: Workspace } {
        if (this.prepared?.id === planId && this.preparedIn) {
            const plan = this.prepared
            const workspace = this.preparedIn
            this.prepared = null
            return { plan, resumes: null, workspace }
        }
        if (this.resume?.plan.id === planId) {
            const { plan, runId, workspace } = this.resume
            this.resume = null
            return { plan, resumes: runId, workspace }
        }
        throw new Error('PLAN_NOT_VALIDATED')
    }

    /** The folder whichever prepared plan carries `planId` works in. */
    workspaceOf(planId: string): Workspace {
        if (this.prepared?.id === planId && this.preparedIn) return this.preparedIn
        if (this.resume?.plan.id === planId) return this.resume.workspace
        if (this.undo?.plan.id === planId) return this.undo.workspace
        throw new Error('STALE_PLAN')
    }

    /** Leaves one step out of whichever prepared plan carries `planId`, without computing the plan again. */
    omit(planId: string, source: string): Plan {
        if (this.busy) throw new Error('STALE_PLAN')
        this.generation++
        if (this.prepared?.id === planId) return this.prepared = omitStep(this.prepared, source)
        if (this.resume?.plan.id === planId) return (this.resume = { ...this.resume, plan: omitStep(this.resume.plan, source) }).plan
        if (this.undo?.plan.id === planId) return (this.undo = { ...this.undo, plan: omitStep(this.undo.plan, source), omitted: true }).plan
        throw new Error('STALE_PLAN')
    }

    recordExecution(run: RunEntry): void {
        this.generation++
        this.review = null
        if (this.scan) this.scan = { ...this.scan, rows: remainingScanRows(this.scan.rows, run) }
    }

    /** Answers a conflict in the folder the plan works in: trash locally, deleted on a server, backed up on a network share. */
    async resolve(id: string, source: string, resolution: ConflictAnswer): Promise<Plan> {
        const resume = this.resume
        const plan = this.prepared?.id === id ? this.prepared : resume?.plan.id === id ? resume.plan : null
        if (!plan || this.busy) throw new Error('STALE_PLAN')
        const workspace = this.workspaceOf(id)
        const generation = ++this.generation
        const resolved = await resolveConflict(workspace, plan, source, resolution, removalOf(workspace))
        if (this.generation !== generation) throw new Error('STALE_PLAN')
        if (this.prepared === plan) this.prepared = resolved
        else if (resume && this.resume === resume) this.resume = { ...resume, plan: resolved }
        else throw new Error('STALE_PLAN')
        return resolved
    }

    async prepareRollback(workspace: Workspace, journal: Journal, runId: string, legacy?: RunEntry): Promise<Plan> {
        const generation = this.generation
        const run = await journal.run(runId, legacy ? [legacy] : []) ?? legacy
        if (!run) throw new Error('ROLLBACK_UNAVAILABLE')
        const plan = await journal.rollbackPlan(workspace, run)
        if (this.generation !== generation || this.busy) throw new Error('STALE_PLAN')
        this.undo = { plan, runId, omitted: false, workspace }
        return plan
    }

    async prepareResume(workspace: Workspace, journal: Journal, runId: string): Promise<Plan> {
        const generation = this.generation
        const run = await journal.run(runId)
        if (!run) throw new Error('RESUME_UNAVAILABLE')
        const plan = await journal.resumePlan(workspace, run)
        if (this.generation !== generation || this.busy) throw new Error('STALE_PLAN')
        this.resume = { plan, runId, workspace }
        return plan
    }

    /** `omitted`: the user left steps out, so the run is only partly restored. */
    approvedRollback(planId: string): { plan: Plan; runId: string; omitted: boolean; workspace: Workspace } {
        const undo = this.undo
        if (!undo || undo.plan.id !== planId) throw new Error('PLAN_NOT_VALIDATED')
        this.undo = null
        return undo
    }
}

const folderStep = (operation: Operation) => operation.action === 'remove-folder' || operation.action === 'rename-folder'
const releasable = new Set(['DUPLICATE_DESTINATION'])

/** A copy of `plan` without the step for `source` and the steps that only made sense with it. */
export function omitStep(plan: Plan, source: string): Plan {
    const step = plan.operations.find(item => item.source === source && !folderStep(item))
        ?? plan.operations.find(item => item.source === source)
    if (!step) throw new Error('STALE_PLAN')
    const key = (value: string) => value.normalize('NFC').toLowerCase()
    const dropped = new Set<Operation>([step])
    if (!folderStep(step)) {
        // The folders above a file that stays are no longer emptied nor sorted.
        for (const item of plan.operations) {
            if (folderStep(item) && source.startsWith(item.source + '/')) dropped.add(item)
        }
        // A backup only frees the destination of the move that follows it, and the other way round.
        if (step.action === 'backup') {
            for (const item of plan.operations) if (!item.action && key(item.destination) === key(step.source)) dropped.add(item)
        }
        if (!step.action && step.destination) {
            for (const item of plan.operations) if (item.action === 'backup' && key(item.source) === key(step.destination)) dropped.add(item)
        }
    }
    const operations = plan.operations.filter(item => !dropped.has(item)).map(item => {
        if (!item.issue || !releasable.has(item.issue) || !item.competingPath || ![...dropped].some(other => other.source === item.competingPath)) return item
        const { competingPath: _competing, answers: _answers, ...rest } = item
        return { ...rest, issue: null }
    })
    const excluded = [...plan.excluded, ...[...dropped].filter(item => !folderStep(item) || item === step).map(item => ({ path: item.source, reason: 'SKIPPED' }))]
    return { id: randomUUID(), operations, excluded }
}
