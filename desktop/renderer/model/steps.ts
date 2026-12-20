/** The steps of a sort, as the breadcrumb at the top of the Sort page names them. */
export type SortStep = 'selection' | 'analysis' | 'questions' | 'groups' | 'plan' | 'sort'

export interface Crumb {
    id: SortStep
    state: 'done' | 'current' | 'future'
    /** A done step the user can go back to: the groups keep every answer (the same as Back); the selection starts the analysis again. */
    back: boolean
}

export interface TrailInput {
    /** The step on screen, or null before an analysis starts (no breadcrumb then). */
    at: SortStep | null
    /** Questions were asked in this analysis: without any, the step is left out. */
    asked: boolean
}

/** Where the user is in the sort: done steps, the current one, the ones ahead. Questions only when there were some. */
export function sortTrail({ at, asked }: TrailInput): Crumb[] {
    if (at === null) return []
    const steps: SortStep[] = ['selection', 'analysis', ...(asked || at === 'questions' ? ['questions' as const] : []), 'groups', 'plan', 'sort']
    const current = steps.indexOf(at)
    return steps.map((id, index) => {
        const state = index < current ? 'done' : index === current ? 'current' : 'future'
        // From the plan, the groups (and the questions before them) are one step back; the selection is reachable until the
        // sort starts. Nothing returns past a sort.
        const back = state === 'done' && ((at === 'plan' && (id === 'groups' || id === 'questions'))
            || (id === 'selection' && (at === 'questions' || at === 'groups' || at === 'plan')))
        return { id, state, back }
    })
}

/** The step on screen, from the workflow state. */
export function sortStep(state: { step: 'files' | 'plan' | 'result'; scanStatus: string; matching: boolean; rows: number; question: boolean; items?: number }): SortStep | null {
    if (state.step === 'plan') return 'plan'
    if (state.step === 'result') return 'sort'
    if (state.scanStatus === 'scanning' || (state.scanStatus === 'done' && state.matching)) return 'analysis'
    if (state.scanStatus === 'idle' && state.items) return 'selection'
    if (state.scanStatus !== 'done' || !state.rows) return null
    return state.question ? 'questions' : 'groups'
}
