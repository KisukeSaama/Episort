import { randomUUID } from 'node:crypto'
import type { Candidate, GroupChoice, MediaRow, Plan, ReviewResult, RunEntry, ScanResult, SeriesDetails } from '../shared/model.ts'
import type { Workspace } from '../filesystem/workspace.ts'
import type { Journal } from '../persistence/journal.ts'
import { groupFor } from '../domain/filename.ts'
import { remainingScanRows } from '../domain/run-inventory.ts'
import { makePlan, resolveConflict } from '../domain/plan.ts'

export class Workflow {
    scan: ScanResult | null = null
    private review: ReviewResult | null = null
    private prepared: Plan | null = null
    private undo: { plan: Plan; runId: string } | null = null
    private generation = 0
    busy = false

    reset(): void {
        this.generation++
        this.scan = null
        this.review = null
        this.prepared = null
        this.undo = null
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
    ): Promise<Plan> {
        if (this.busy || !this.review || this.review.id !== reviewId) throw new Error('PATTERN_NOT_VALIDATED')
        this.prepared = null
        const generation = ++this.generation
        const plan = await makePlan(workspace, this.review.rows, choices, excluded,
            choice => details(choice.identity, choice.order, choice.episodeGroup))
        if (this.generation !== generation) throw new Error('STALE_PLAN')
        this.prepared = plan
        return plan
    }

    approved(planId: string): Plan {
        const plan = this.prepared
        if (!plan || plan.id !== planId) throw new Error('PLAN_NOT_VALIDATED')
        this.prepared = null
        return plan
    }

    recordExecution(run: RunEntry): void {
        this.generation++
        this.review = null
        if (this.scan) this.scan = { ...this.scan, rows: remainingScanRows(this.scan.rows, run) }
    }

    async resolve(workspace: Workspace, id: string, source: string, resolution: 'replace' | 'delete', localTrash: boolean): Promise<Plan> {
        const plan = this.prepared
        if (!plan || plan.id !== id || this.busy) throw new Error('STALE_PLAN')
        const generation = ++this.generation
        const resolved = await resolveConflict(workspace, plan, source, resolution, localTrash)
        if (this.generation !== generation || this.prepared !== plan) throw new Error('STALE_PLAN')
        this.prepared = resolved
        return resolved
    }

    async prepareRollback(workspace: Workspace, journal: Journal, runId: string, legacy?: RunEntry): Promise<Plan> {
        const generation = this.generation
        const run = (await journal.history()).find(item => item.id === runId) ?? legacy
        if (!run) throw new Error('ROLLBACK_UNAVAILABLE')
        const plan = await journal.rollbackPlan(workspace, run)
        if (this.generation !== generation || this.busy) throw new Error('STALE_PLAN')
        this.undo = { plan, runId }
        return plan
    }

    async prepareResume(workspace: Workspace, journal: Journal, runId: string): Promise<Plan> {
        const generation = ++this.generation
        this.prepared = null
        const run = (await journal.history()).find(item => item.id === runId)
        if (!run) throw new Error('RESUME_UNAVAILABLE')
        const plan = await journal.resumePlan(workspace, run)
        if (this.generation !== generation || this.busy) throw new Error('STALE_PLAN')
        this.prepared = plan
        return plan
    }

    approvedRollback(planId: string): { plan: Plan; runId: string } {
        const undo = this.undo
        if (!undo || undo.plan.id !== planId) throw new Error('PLAN_NOT_VALIDATED')
        this.undo = null
        return undo
    }
}
