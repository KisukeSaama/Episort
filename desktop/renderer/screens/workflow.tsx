import { lazy, Suspense, useEffect, useRef } from 'react'
import { History as HistoryIcon, ListRestart, XCircle } from 'lucide-react'
import * as actions from '../store/actions.ts'
import { useApp, useLocale } from '../store/locale.ts'
import { Alert, Button, StageHead, quietFocus } from '../ui/primitives.tsx'
import { FoundScreen } from './found.tsx'

const loadPlan = () => import('./plan.tsx')
const PlanScreen = lazy(loadPlan)
// The plan and the sort share one chunk and one lazy component: starting the sort never suspends on a new chunk.
const Steps = lazy(() => loadPlan().then(module => ({ default: module.WorkflowSteps })))

/** The next steps are fetched while the user looks at the first one, so a step change never shows a blank page. */
function usePrefetch() {
    useEffect(() => {
        const warm = () => { void loadPlan(); void import('./row-sheet.tsx'); void import('./candidate-picker.tsx') }
        if ('requestIdleCallback' in window) {
            const id = requestIdleCallback(warm, { timeout: 3000 })
            return () => cancelIdleCallback(id)
        }
        const timer = setTimeout(warm, 1500)
        return () => clearTimeout(timer)
    }, [])
}

/** Placeholder shaped like the step it stands for (a headline and its sentence), never like a table. */
function StepFallback({ live = false }: { live?: boolean }) {
    return <div className="page assistant">
        <section className={`stage start ${live ? 'run-live' : ''}`} aria-hidden="true">
            <span className="skeleton-bar headline-bar" />
            <span className="skeleton-bar text-bar" />
            {live && <span className="skeleton-bar meter-bar" />}
        </section>
    </div>
}

/** One screen that advances like an assistant: what was found, the plan, the sort. */
export function Workflow() {
    usePrefetch()
    const step = useApp(state => state.step)
    const recovery = useApp(state => state.recovery?.origin === 'workflow')
    const interrupted = useApp(state => state.interrupted)
    if (interrupted) return <Interrupted done={interrupted.done} total={interrupted.total} />
    if (recovery) return <Suspense fallback={<StepFallback />}><PlanScreen recovery /></Suspense>
    if (step === 'files') return <FoundScreen />
    return <Suspense fallback={<StepFallback live={step === 'result'} />}><Steps step={step} /></Suspense>
}

/** The file engine or the server went away during a sort: say how far it got and lead to the resume plan. */
function Interrupted({ done, total }: { done: number; total: number }) {
    const locale = useLocale()
    const { t } = locale
    const busy = useApp(state => state.busy)
    const notice = useApp(state => state.notice)
    const primary = useRef<HTMLButtonElement>(null)
    useEffect(() => { primary.current?.focus(quietFocus) }, [])
    return <div className="page assistant">
        <section className="stage start" role="alert" aria-labelledby="interrupted-title">
            <StageHead id="interrupted-title" title={t('interrupted.title', { done, total })} lead={t('interrupted.text')}
                icon={<XCircle size={26} strokeWidth={1.5} aria-hidden="true" className="danger-icon" />} />
            <div className="stage-actions">
                <Button variant="primary" size="lg" icon={ListRestart} disabled={busy} ref={primary} onClick={() => void actions.resumeInterrupted()}>{t('interrupted.resume')}</Button>
                <Button variant="ghost" icon={HistoryIcon} onClick={() => { actions.dismissInterrupted(); actions.openHistoryFor('') }}>{t('result.history')}</Button>
            </div>
        </section>
        {notice !== null && notice !== undefined && <Alert tone="warning" message={locale.error(notice)} dismiss={actions.dismissNotice} dismissLabel={t('common.dismiss')} />}
    </div>
}
