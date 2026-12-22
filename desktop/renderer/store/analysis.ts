import { useEffect, useMemo } from 'react'
import { groupCards, questionQueue } from '../model/groups.ts'
import { computePreviews } from '../model/rows.ts'
import type { Preview } from '../model/rows.ts'
import * as actions from './actions.ts'
import { useApp } from './locale.ts'

/** Rows, choices, details and matches combined once per change, shared by the titles, the table and the panel. */
export function usePreviews() {
    const rows = useApp(state => state.rows)
    const choices = useApp(state => state.choices)
    const details = useApp(state => state.details)
    const matches = useApp(state => state.matches)
    return useMemo(() => computePreviews(rows, choices, details, matches), [rows, choices, details, matches])
}

/** The titles of the analysis and those to settle, published for the sidebar badge and the steps. */
export function useQuestions(previews: Map<string, Preview>, asking: boolean) {
    const rows = useApp(state => state.rows)
    const choices = useApp(state => state.choices)
    const matches = useApp(state => state.matches)
    const matching = useApp(state => state.matching || state.detailing)
    const asked = useApp(state => state.asked)
    const passed = useApp(state => state.passed)
    const groups = useMemo(() => groupCards(rows, previews, choices, matches, matching), [rows, previews, choices, matches, matching])
    const queue = useMemo(() => questionQueue(groups.cards, asked, passed), [groups, asked, passed])
    const current = asking && !matching ? queue.current : null
    // Questions start once TMDB answered every group, so the count does not move under the user.
    useEffect(() => { if (asking && !matching && queue.order.length > asked.length) actions.noteAsked(queue.order) }, [asking, matching, queue, asked])
    useEffect(() => {
        actions.noteOpenQuestions(matching ? 0 : queue.open, current ? { index: queue.index, total: queue.total } : null)
        return () => actions.noteOpenQuestions(0)
    }, [matching, queue.open, current, queue.index, queue.total])
    return { groups, queue }
}
