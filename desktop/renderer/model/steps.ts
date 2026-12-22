/** The steps of a sort, always the same five, numbered at the top of every screen of the Sort page. */
export type SortStep = 'selection' | 'analysis' | 'matches' | 'plan' | 'sort'
const steps: readonly SortStep[] = ['selection', 'analysis', 'matches', 'plan', 'sort']

export interface Crumb {
    id: SortStep
    number: number
    state: 'done' | 'current' | 'future'
    /** A done step the user can go back to: the matches keep every answer (the same as Back); the selection starts the analysis again. */
    back: boolean
}

/** Where the user is in the sort: done steps, the current one, the ones ahead. Nothing before a selection exists. */
export function sortTrail(at: SortStep | null): Crumb[] {
    if (at === null) return []
    const current = steps.indexOf(at)
    return steps.map((id, index) => {
        const state = index < current ? 'done' : index === current ? 'current' : 'future'
        // Nothing returns past a sort.
        const back = state === 'done' && at !== 'sort' && (id === 'matches' || (id === 'selection' && at !== 'analysis'))
        return { id, number: index + 1, state, back }
    })
}

/** The step on screen, from the workflow state. The files are on screen while TMDB answers: that is already the matches. */
export function sortStep(state: { step: 'files' | 'plan' | 'result'; scanStatus: string; rows: number; items?: number }): SortStep | null {
    if (state.step === 'plan') return 'plan'
    if (state.step === 'result') return 'sort'
    if (state.scanStatus === 'scanning') return 'analysis'
    if (state.scanStatus === 'idle' && state.items) return 'selection'
    return state.scanStatus === 'done' && state.rows ? 'matches' : null
}
