import { memo } from 'react'
import { Check, ChevronRight, Clapperboard, Tv } from 'lucide-react'
import type { SortMode } from '../../shared/model.ts'
import { command, displayKeys } from '../../shared/commands.ts'
import { sortStep, sortTrail } from '../model/steps.ts'
import * as actions from '../store/actions.ts'
import { useApp, useLocale } from '../store/locale.ts'
import { Segmented } from './primitives.tsx'

/**
 * Where the user is in a sort, in one quiet caption line at the top of the Sort page: done steps with a check (the
 * groups can be reopened from the plan, keeping every answer, as Back does), the current step with a small accent dot,
 * the steps ahead muted. The questions step shows "2/5" while it is on screen and is left out when nothing was asked.
 * Under 760 px only the current step and "step 3 of 5" remain.
 */
export const SortTrail = memo(function SortTrail() {
    const { t } = useLocale()
    const at = useApp(state => sortStep({ step: state.step, scanStatus: state.scanStatus, matching: state.matching, rows: state.rows.length,
        question: state.questionAt !== null, items: state.workspace.items?.length ?? 0 }))
    const asked = useApp(state => state.asked.length > 0)
    const question = useApp(state => state.questionAt)
    const busy = useApp(state => state.busy)
    const crumbs = sortTrail({ at, asked })
    if (!crumbs.length) return null
    const position = crumbs.findIndex(crumb => crumb.state === 'current') + 1
    return <nav className="trail" aria-label={t('trail.label')}>
        <ol>
            {crumbs.map((crumb, index) => {
                const label = t(`trail.${crumb.id}`)
                const count = crumb.id === 'questions' && crumb.state === 'current' && question ? <span className="nums"> {question.index}/{question.total}</span> : null
                return <li key={crumb.id} className={`trail-step ${crumb.state}`}>
                    {index > 0 && <ChevronRight size={12} strokeWidth={1.5} aria-hidden="true" className="trail-sep" />}
                    {crumb.state === 'current'
                        ? <span aria-current="step"><span className="trail-dot" aria-hidden="true" />{label}{count}</span>
                        : crumb.back
                            ? <button type="button" className="trail-back" disabled={busy} title={crumb.id === 'selection' ? t('selection.edit') : `${t('trail.back', { step: label })} (Alt+Left)`} onClick={() => crumb.id === 'selection' ? actions.editSelection() : actions.goStep('files')}>
                                <Check size={12} strokeWidth={2} aria-hidden="true" />{label}</button>
                            : <span>{crumb.state === 'done' && <Check size={12} strokeWidth={2} aria-hidden="true" />}{label}</span>}
                </li>
            })}
        </ol>
        <span className="trail-position">{t('trail.position', { index: position, total: crumbs.length })}</span>
    </nav>
})

/**
 * Series or films, the one global choice of an analysis: a segmented control at the top of the Sort page, the same in
 * the menu Sort (Ctrl+1, Ctrl+2). Changing it reads the analysis on screen again in the new mode.
 */
export const ModeSwitch = memo(function ModeSwitch() {
    const { t, language } = useLocale()
    const mode: SortMode = useApp(state => state.workspace.mode ?? 'series')
    // A sort moving files finishes first; an analysis being read or a pending action too. The reason is the group's tooltip.
    const lock = useApp(state => state.running || state.recovery?.status === 'running' ? 'mode.locked.sort'
        : state.busy || state.scanStatus === 'scanning' ? 'mode.locked.busy' : null)
    const keys = (id: 'sort.modeSeries' | 'sort.modeMovies') => displayKeys(command(id).keys?.[0] ?? '', language)
    return <Segmented<SortMode> label={t('mode.label')} value={mode} onChange={actions.setMode} disabled={lock !== null}
        title={lock ? t(lock) : undefined} className="mode-switch" options={[
        { value: 'series', label: t('mode.series'), icon: Tv, title: `${command('sort.modeSeries').label[language]} (${keys('sort.modeSeries')})` },
        { value: 'movies', label: t('mode.movies'), icon: Clapperboard, title: `${command('sort.modeMovies').label[language]} (${keys('sort.modeMovies')})` },
    ]} />
})

/** Top of the Sort page: where the user is in the sort. The mode lives in the title bar, on every screen. */
export function SortTop({ trail = true }: { trail?: boolean }) {
    return trail ? <SortTrail /> : null
}
