import { memo } from 'react'
import { Check, ChevronRight, LayoutList, Table2 } from 'lucide-react'
import { command } from '../../shared/commands.ts'
import { sortStep, sortTrail } from '../model/steps.ts'
import * as actions from '../store/actions.ts'
import type { FilesView } from '../store/state.ts'
import { useApp, useLocale } from '../store/locale.ts'
import { Segmented } from './primitives.tsx'

/**
 * The five steps of a sort, numbered and always the same, at the top of every screen of the Sort page: done steps with a
 * check (the matches can be reopened from the plan, keeping every answer, as Back does), the current step filled, the
 * steps ahead muted. While titles are asked one at a time, the current step shows "2/5".
 * Under 760 px only the current step and "step 3 of 5" remain.
 */
export const SortTrail = memo(function SortTrail() {
    const { t } = useLocale()
    const at = useApp(state => sortStep({ step: state.step, scanStatus: state.scanStatus, rows: state.rows.length, items: state.workspace.items?.length ?? 0 }))
    const question = useApp(state => state.questionAt)
    const busy = useApp(state => state.busy)
    const crumbs = sortTrail(at)
    if (!crumbs.length) return null
    const position = crumbs.findIndex(crumb => crumb.state === 'current') + 1
    return <nav className="trail" aria-label={t('trail.label')}>
        <ol>
            {crumbs.map((crumb, index) => {
                const label = t(`trail.${crumb.id}`)
                const mark = <span className="trail-number" aria-hidden="true">{crumb.state === 'done' ? <Check size={12} strokeWidth={2} /> : crumb.number}</span>
                const count = crumb.id === 'matches' && crumb.state === 'current' && question ? <span className="nums"> {question.index}/{question.total}</span> : null
                return <li key={crumb.id} className={`trail-step ${crumb.state}`}>
                    {index > 0 && <ChevronRight size={12} strokeWidth={1.5} aria-hidden="true" className="trail-sep" />}
                    {crumb.state === 'current' ? <span aria-current="step">{mark}{label}{count}</span>
                        : crumb.back ? <button type="button" className="trail-back" disabled={busy}
                            title={crumb.id === 'selection' ? t('selection.edit') : `${t('trail.back', { step: label })} (Alt+Left)`}
                            onClick={() => crumb.id === 'selection' ? actions.editSelection() : actions.goStep('files')}>{mark}<span className="trail-label">{label}</span></button>
                            : <span>{mark}{label}</span>}
                </li>
            })}
        </ol>
        <span className="trail-position">{t('trail.position', { index: position, total: crumbs.length })}</span>
    </nav>
})

/** The same analysis two ways: every file in a table (the default), or the titles with their posters. */
export const ViewSwitch = memo(function ViewSwitch() {
    const { t, language } = useLocale()
    const view = useApp(state => state.view)
    return <Segmented<FilesView> label={t('view.label')} value={view} onChange={actions.setView} className="view-switch" options={[
        { value: 'files', label: t('view.files'), icon: Table2, title: command('view.files').label[language] },
        { value: 'groups', label: t('view.groups'), icon: LayoutList, title: command('view.titles').label[language] },
    ]} />
})

/** Top of the Sort page: where the user is in the sort, and what the screen offers on the right. */
export function SortTop({ trail = true, children }: { trail?: boolean; children?: React.ReactNode }) {
    if (!trail) return null
    return <div className="sort-top"><SortTrail />{children && <div className="sort-top-actions">{children}</div>}</div>
}
