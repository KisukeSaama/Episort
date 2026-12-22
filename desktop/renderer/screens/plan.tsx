import { memo, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowRight, BadgeCheck, AlertTriangle, ChevronDown, ChevronRight, Copy, EyeOff, FolderOpen, PlayCircle, RotateCcw, Sparkles, Undo2, Server, X } from 'lucide-react'
import type { Operation, Plan } from '../../shared/model.ts'
import { posterFor, posterIndex } from '../model/posters.ts'
import { api, supports } from '../api.ts'
import type { Locale } from '../i18n/index.ts'
import { frameSize } from '../model/layout.ts'
import { displayPath, fileName, separatorFor } from '../model/paths.ts'
import { answerOrder, copyPair, networkBackupsNote, operationKind, planLines, planShelf, questions, setAsideConsequence, summarize } from '../model/plan.ts'
import type { OperationKind, PlanLine, Question, ShelfSeries } from '../model/plan.ts'
import { canLeaveOut, canPutBack, filterPlanRows, planChipCounts, planRows, rowSource, statusRank } from '../model/plan-table.ts'
import type { PlanChip, PlanRow } from '../model/plan-table.ts'
import { hiddenCount } from '../model/selection-range.ts'
import { DataGrid, FilterChips, Highlight, NoMatch, TableCount, TableSearch } from '../ui/data-grid.tsx'
import type { FilterChip, GridColumn } from '../ui/data-grid.tsx'
import { compareCopies, qualityLabel, qualityOf } from '../model/quality.ts'
import { errorCode } from '../i18n/index.ts'
import * as actions from '../store/actions.ts'
import { analysedFolder, app } from '../store/state.ts'
import { useApp, useLocale } from '../store/locale.ts'
import { Alert, Badge, Button, Checkbox, ErrorState, PrimaryAction, ProgressBar, StageHead, TopLine, quietFocus } from '../ui/primitives.tsx'
import { useCommandHandler } from '../ui/commands.ts'
import { openContextMenu } from '../ui/context-menu.tsx'
import { SortTop } from '../ui/trail.tsx'
import { Poster, Still, usePreviewFocus } from '../ui/poster.tsx'
import { seasonRanges } from '../model/groups.ts'
import { useSlice } from '../store/hooks.ts'
import { progress } from '../store/state.ts'
import type { AppState, Step } from '../store/state.ts'
import { rovingKeys, useShortcut } from '../ui/shortcuts.ts'
import { VirtualLines } from '../ui/virtual.tsx'
import type { Line } from '../ui/virtual.tsx'
import { PathText } from '../ui/path-text.tsx'
import { RunResult } from './result.tsx'

type Mode = 'workflow' | 'restore' | 'resume'

/** The workflow's plan and sort steps, from one chunk: the sort starts without loading anything. */
export function WorkflowSteps({ step }: { step: Step }) {
    return step === 'plan' ? <PlanScreen recovery={false} /> : <RunResult recovery={false} />
}

export default function PlanScreen({ recovery: inRecovery }: { recovery: boolean }) {
    const locale = useLocale()
    const { t } = locale
    const recovery = useApp(state => inRecovery ? state.recovery : null)
    const planStatus = useApp(state => state.planStatus)
    const planError = useApp(state => state.planError)
    const workflowPlan = useApp(state => state.plan)
    const busy = useApp(state => state.busy)
    const plan = inRecovery ? recovery?.plan ?? null : workflowPlan
    const mode: Mode = recovery?.mode ?? 'workflow'
    const fromHistory = recovery?.origin === 'history'
    // A restore or resume of a server sort needs that server: name it and offer to connect.
    const runServer = useApp(state => state.history?.find(entry => entry.id === recovery?.runId)?.location?.connection ?? null)
    const savedHost = useApp(state => state.preferences?.remote?.host ?? null)
    const back = inRecovery ? { label: t(fromHistory ? 'plan.restore.back' : 'common.back'), onClick: actions.closeRecovery }
        : { label: t('plan.back'), onClick: () => actions.goStep('files') }
    useShortcut({ key: 'ArrowLeft', alt: true }, back.onClick, !busy && recovery?.status !== 'running')
    if (recovery && (recovery.status === 'running' || recovery.status === 'done')) return <RunResult recovery />
    // The workflow's way back is the breadcrumb (Groups); a restore or resume plan keeps its Back button.
    const top = inRecovery ? <TopLine back={back} /> : <SortTop />
    const loading = inRecovery ? recovery?.status === 'loading' : planStatus === 'building'
    if (loading) return <div className="page assistant">{top}<Preparing recovery={inRecovery} /></div>
    const failure = inRecovery ? (recovery?.status === 'error' ? recovery.error : null) : planStatus === 'error' ? planError : null
    if (failure !== null && failure !== undefined || !plan) {
        const server = errorCode(failure) === 'RUN_SERVER_REQUIRED' ? runServer : null
        return <div className="page assistant">{top}<ErrorState title={t(mode === 'restore' ? 'plan.restore.title' : mode === 'resume' ? 'plan.resume.title' : 'plan.title')}
            message={server ? t('error.RUN_SERVER_REQUIRED.host', { host: server.host }) : locale.error(failure)} retryLabel={t('common.retry')}
            retry={() => inRecovery && recovery ? void actions.openRecovery(recovery.mode, recovery.runId, recovery.origin) : void actions.buildPlan()}>
            {errorCode(failure) === 'RUN_SERVER_REQUIRED' && <Button icon={Server} disabled={busy} onClick={() => savedHost && savedHost === server?.host
                ? void actions.reconnectSaved() : actions.navigate('settings')}>{t('history.connect')}</Button>}
        </ErrorState></div>
    }
    return <PlanBody plan={plan} mode={mode} top={top} locale={locale} busy={busy} inRecovery={inRecovery} />
}

function Preparing({ recovery }: { recovery: boolean }) {
    const { t } = useLocale()
    const value = useSlice(progress, state => state.plan)
    return <section className="stage" aria-labelledby="preparing-title">
        <StageHead id="preparing-title" title={t('plan.building')} status
            lead={!recovery ? <span className="nums">{value ? t('plan.building.count', { done: value.done, total: value.total }) : '-'}</span> : undefined} />
        <ProgressBar label={t('plan.building')} {...(value && !recovery ? { value: value.done, max: Math.max(1, value.total) } : {})} />
        {!recovery && <div className="stage-actions"><Button variant="ghost" onClick={actions.cancelPlan}>{t('plan.building.cancel')}</Button></div>}
    </section>
}

/** Questions keep their place in the count while they are answered: "2 of 3" never jumps back. */
function useAsked(list: Question[], inRecovery: boolean): { current: Question | null; index: number; total: number } {
    const stored = useApp(state => state.planAsked)
    const [local, setLocal] = useState<string[]>([])
    const asked = inRecovery ? local : stored
    const sources = list.map(item => item.source)
    const known = new Set(asked)
    const fresh = sources.filter(source => !known.has(source))
    useEffect(() => {
        if (!fresh.length) return
        if (inRecovery) setLocal(current => [...current, ...fresh])
        else actions.noteAsked(fresh, true)
    }, [fresh.join('\u0000'), inRecovery])
    const order = [...asked, ...fresh]
    const open = new Map(list.map(item => [item.source, item]))
    const position = order.findIndex(source => open.has(source))
    return { current: position < 0 ? null : open.get(order[position]!)!, index: position + 1, total: order.length }
}

function PlanBody({ plan, mode, top, locale, busy, inRecovery }: {
    plan: Plan; mode: Mode; top: React.ReactNode; locale: Locale; busy: boolean; inRecovery: boolean
}) {
    const { t } = locale
    const notice = useApp(state => state.notice)
    const root = useApp(state => analysedFolder(state.workspace))
    const remote = useApp(planOnServer)
    const canSkip = !inRecovery || supports('omitOperation')
    const { list, waiting } = useMemo(() => questions(plan, canSkip), [plan, canSkip])
    const asked = useAsked(list, inRecovery)
    const separator = separatorFor(root)
    const alert = notice !== null && notice !== undefined && <Alert message={locale.error(notice)} dismiss={actions.dismissNotice} dismissLabel={t('common.dismiss')} />
    // The exact files in a table for who works in the table, one line per season with the titles; the last choice holds.
    const [full, setFullState] = useState(() => fullView ?? app.get().view === 'files')
    const setFull = (value: boolean) => { fullView = value; setFullState(value) }
    return <div className={`page assistant ${asked.current ? '' : `page-fit ${full ? 'page-wide' : ''}`}`}>
        {top}
        {alert}
        {asked.current ? <PlanQuestion key={asked.current.source} question={asked.current} list={list} index={asked.index} total={asked.total} plan={plan}
            locale={locale} busy={busy} separator={separator} remote={remote} canSkip={canSkip} inRecovery={inRecovery} />
            : <PlanSummary plan={plan} mode={mode} locale={locale} busy={busy} separator={separator} remote={remote} canSkip={canSkip} waiting={waiting} inRecovery={inRecovery} full={full} setFull={setFull} />}
    </div>
}

// One question at a time: both copies side by side, the better one marked

/** Whether the plan on screen touches a server: a restored or resumed sort has its own side, whatever is analysed now. */
function planOnServer(state: AppState): boolean {
    const run = state.recovery ? state.history?.find(entry => entry.id === state.recovery?.runId) : undefined
    return (run?.location?.kind ?? state.workspace.kind) === 'sftp'
}

function PlanQuestion({ question, list, index, total, plan, locale, busy, separator, remote, canSkip, inRecovery }: {
    question: Question; list: Question[]; index: number; total: number; plan: Plan; locale: Locale; busy: boolean; separator: string; remote: boolean; canSkip: boolean; inRecovery: boolean
}) {
    const { t } = locale
    const choices = useApp(state => state.choices)
    const frame = useRef<HTMLElement>(null)
    useEffect(() => { frame.current?.querySelector<HTMLElement>('[data-autofocus], .stage-actions button:not(:disabled)')?.focus({ preventScroll: true }) }, [question.source])
    const operation = plan.operations.find(item => item.source === question.source)
    const pair = copyPair(plan, question)
    const batchable = list.filter(item => item.kind !== 'other' && item.answers.includes('keep') && item.answers.includes('delete')).length
    if (!operation || !pair) return null
    // A copy outside the plan already sits in the library: the choice is new file against old one.
    const incoming = question.kind === 'library' || question.kind === 'exists' || (pair.other !== null && !pair.other.inPlan)
    const verdict = pair.other ? compareCopies(pair.self, pair.other) : 0
    const label = (answer: 'keep' | 'delete' | 'ignore') => answer === 'ignore' ? t(question.kind === 'other' ? 'plan.answer.leaveOut' : 'plan.answer.both')
        : t(`plan.answer.${answer}.${incoming ? 'incoming' : 'pair'}`)
    const consequence = question.kind === 'exists' ? t('plan.answer.consequence.backup')
        : question.kind === 'other' ? t('plan.answer.consequence.other') : t(setAsideConsequence(plan.removal, remote))
    const target = operation.destination || operation.source
    const identity = posterFor(posterIndex(choices), target)
    const text = question.kind === 'other' ? locale.issueHelp(operation.issue ?? '') ?? t('plan.question.other')
        : t(incoming ? 'plan.question.library' : 'plan.question.duplicate')
    // The answer that keeps the clearly better copy leads; without a clear winner no answer is put forward.
    const better = verdict > 0 ? 'keep' : verdict < 0 ? 'delete' : null
    const ordered = answerOrder(question.answers, better)
    return <article className="question stage" ref={frame} aria-labelledby="question-title" data-testid="question">
        <div className="question-head">
            <Poster src={identity?.poster} kind={identity?.kind ?? 'series'} size="md" />
            <StageHead id="question-title" eyebrow={<>{t('question.count', { index, total })} · {locale.issue(operation.issue ?? '')}</>} title={text}
                lead={<span className="filename wrap">{fileName(target)}</span>} />
        </div>
        {pair.other && <div className="copies">
            <CopyCard title={t(incoming ? 'plan.copy.new' : 'plan.copy.this')} path={pair.self.path} size={pair.self.size} modified={pair.self.modified}
                better={verdict > 0} locale={locale} separator={separator} />
            <CopyCard title={t(incoming ? (question.kind === 'exists' ? 'plan.copy.destination' : 'plan.copy.library') : 'plan.copy.other')}
                path={pair.other.path} size={pair.other.size} modified={pair.other.modified} better={verdict < 0} locale={locale} separator={separator} />
        </div>}
        {!pair.other && <p className="filename path-block">{displayPath(operation.source, separator)}</p>}
        {question.answers.length > 1 && <p className="meta">{consequence}</p>}
        <div className="stage-actions">
            {/* Another destination settles these; a restore or resume keeps its own. */}
            {!inRecovery && (operation.issue === 'PATH_TOO_LONG' || operation.issue === 'CROSS_VOLUME')
                && <Button icon={FolderOpen} disabled={busy} onClick={actions.chooseDestination}>{t('selection.destination.choose')}</Button>}
            {/* The clearly better copy leads, in the accent; "keep both" or "leave out" comes last. */}
            {ordered.map(answer => <Button key={answer} variant={answer === better ? 'primary' : answer === 'ignore' ? 'ghost' : 'secondary'} size={answer === better ? 'lg' : 'md'}
                disabled={busy} {...(answer === better ? { 'data-autofocus': true } : {})} onClick={() => void actions.answer(question.source, answer)}>{label(answer)}</Button>)}
            {!question.answers.length && <Button onClick={() => actions.goStep('files')}>{t('plan.back')}</Button>}
            {batchable > 1 && <><span className="spacer" /><Button variant="ghost" icon={Sparkles} disabled={busy} onClick={() => void actions.keepBestCopies(canSkip)}>
                {t('plan.keepBest.all', { count: batchable })}</Button></>}
        </div>
    </article>
}

function CopyCard({ title, path, size, modified, better, locale, separator }: {
    title: string; path: string; size: number | null; modified: number | null; better: boolean; locale: Locale; separator: string
}) {
    const { t } = locale
    const quality = qualityLabel(qualityOf(path))
    return <div className={`copy ${better ? 'better' : ''}`}>
        <div className="copy-head"><span className="label">{title}</span>{better && <Badge tone="success">{t('plan.copy.better')}</Badge>}</div>
        <p className="filename copy-path">{displayPath(path, separator)}</p>
        <dl className="copy-facts">
            <div><dt>{t('plan.copy.quality')}</dt><dd>{quality ?? <span className="dash">-</span>}</dd></div>
            <div><dt>{t('plan.column.size')}</dt><dd className="nums">{size === null ? <span className="dash">-</span> : locale.bytes(size)}</dd></div>
            <div><dt>{t('plan.copy.date')}</dt><dd className="nums">{modified === null ? <span className="dash">-</span> : locale.date(modified)}</dd></div>
        </dl>
    </div>
}

// The summary: one line per season or film, each opening on its exact files

/** Whether the plan shows its table rather than its lines, once the user chose, for this session. */
let fullView: boolean | null = null

function PlanSummary({ plan, mode, locale, busy, separator, remote, canSkip, waiting, inRecovery, full, setFull }: {
    plan: Plan; mode: Mode; locale: Locale; busy: boolean; separator: string; remote: boolean; canSkip: boolean; waiting: Set<string>; inRecovery: boolean
    full: boolean; setFull: (value: boolean) => void
}) {
    const { t } = locale
    const choices = useApp(state => state.choices)
    const [confirm, setConfirm] = useState(false)
    const summary = summarize(plan, 0)
    const destructive = plan.operations.filter(item => !item.issue && (item.action === 'trash' || item.action === 'delete'))
    const runnable = plan.operations.some(item => !item.issue)
    const blocked = plan.operations.some(item => item.issue)
    const canRun = runnable && !blocked && !busy
    const reason = !runnable ? t(inRecovery ? 'plan.recovery.empty' : 'plan.execute.empty') : blocked ? t('plan.execute.blocked', { count: 1 }) : null
    const start = () => { void (inRecovery ? actions.runRecovery() : actions.execute()) }
    const run = () => {
        if (!canRun || confirm) return
        if (!destructive.length) { start(); return }
        // Removals are confirmed in a native message box worded by main (desktop/main/confirm.ts).
        setConfirm(true)
        void actions.confirm('run-deletions', { count: destructive.length, remote }).then(answer => {
            setConfirm(false)
            if (answer === 'confirm') start()
        })
    }
    useShortcut({ key: 'Enter', ctrl: true }, run, canRun && !confirm)
    // The Sort menu reaches the same button: destructive steps still go through the confirmation below.
    useCommandHandler('sort.run', run, canRun && !confirm)
    const primary = useRef<HTMLButtonElement>(null)
    useEffect(() => { if (!primary.current?.disabled) primary.current?.focus(quietFocus) }, [])
    const headline = mode === 'restore' ? t('plan.summary.restore', { count: summary.files })
        : mode === 'resume' ? t('plan.summary.resume', { count: summary.files }) : summary.files ? t('plan.summary.files', { count: summary.files }) : t('plan.summary.nothing')
    const label = mode === 'restore' ? t('plan.restore.execute') : mode === 'resume' ? t('plan.resume.execute') : t('plan.execute')
    return <section className="stage stage-fill" aria-labelledby="plan-title">
        <div className="stage-head">
            <h1 id="plan-title" className="headline" data-testid="plan-summary">{headline}</h1>
            {summary.removals > 0 && <p className="consequence-line"><AlertTriangle size={16} strokeWidth={1.5} aria-hidden="true" />
                <span>{t(remote ? 'plan.summary.removals.remote' : 'plan.summary.removals', { count: summary.removals })}</span></p>}
            {networkBackupsNote(plan) && <p className="consequence-line"><AlertTriangle size={16} strokeWidth={1.5} aria-hidden="true" />
                <span>{t('plan.network.backups')}</span></p>}
            {mode !== 'workflow' && <p className="lead">{t(mode === 'restore' ? 'plan.restore.text' : 'plan.resume.text')}</p>}
            {mode === 'workflow' && summary.files > 0 && <p className="naming-line" title={t('naming.pattern')}>
                <BadgeCheck size={14} strokeWidth={1.5} aria-hidden="true" /><span>{t('naming.plex')}</span></p>}
        </div>
        {full ? <FullList plan={plan} locale={locale} separator={separator} waiting={waiting} canSkip={canSkip && !busy} inRecovery={inRecovery} busy={busy} />
            : <Lines plan={plan} locale={locale} separator={separator} canSkip={canSkip && !busy} inRecovery={inRecovery} busy={busy} />}
        <div className="stage-actions">
            <PrimaryAction label={label} keys={t('keys.primary')} onClick={run} disabled={!canRun} reason={reason} ref={primary}
                icon={mode === 'restore' ? RotateCcw : PlayCircle} busy={busy} />
            <button type="button" className="link-button" onClick={() => setFull(!full)}>{t(full ? 'plan.view.summary' : 'plan.view.full')}</button>
            {mode === 'workflow' && canRun && <p className="action-hint reassure"><RotateCcw size={14} strokeWidth={1.5} aria-hidden="true" />{t('plan.undoable')}</p>}
        </div>
    </section>
}

type Item =
    | { type: 'series'; series: ShelfSeries }
    | { type: 'line'; line: PlanLine; open: boolean; nested: boolean }
    | { type: 'operation'; operation: Operation; line: PlanLine }
    | { type: 'excluded-line'; count: number; open: boolean }
    | { type: 'excluded'; path: string; reason: string }

/** Average glyph widths of Inter at 13 px semibold and 12 px regular, rounded up so wrapped rows never clip. */
const nameGlyph = 7.6
const metaGlyph = 6.9

function lineCount(text: string, width: number, glyph: number): number {
    return Math.min(6, Math.max(1, Math.ceil(text.length / Math.max(12, Math.floor(width / glyph)))))
}

/** "Example Show (2020) · Season 1" with the year quieter: it tells The Office (2005) from The Office (2001), nothing more. */
function yearMuted(text: string): React.ReactNode {
    const match = /^(.+?) (\(\d{4}\))(.*)$/u.exec(text)
    if (!match) return text
    return <>{match[1]} <span className="year">{match[2]}</span>{match[3]}</>
}

function lineTitle(line: PlanLine, locale: Locale): string {
    const { t } = locale
    if (line.kind === 'season') return line.season === 0 ? t('plan.line.specials', { title: line.title }) : t('plan.line.season', { title: line.title, season: line.season ?? 0 })
    if (line.kind === 'folder' || line.kind === 'movie') return line.title
    return t(`plan.bucket.${line.kind}`)
}

function lineCountText(line: PlanLine, locale: Locale, restore: boolean): string {
    const { t } = locale
    const count = line.operations.length
    if (restore && (line.kind === 'season' || line.kind === 'folder' || line.kind === 'movie')) return t('plan.line.back', { count })
    if (line.kind === 'season') return t('plan.line.episodes', { count })
    if (line.kind === 'folder') return t('plan.line.files', { count })
    if (line.kind === 'movie') return t('plan.line.movie')
    if (line.kind === 'cleanup') return t('plan.line.folders', { count })
    return t('identities.files', { count })
}

function Lines({ plan, locale, separator, canSkip, inRecovery, busy }: {
    plan: Plan; locale: Locale; separator: string; canSkip: boolean; inRecovery: boolean; busy: boolean
}) {
    const { t } = locale
    const choices = useApp(state => state.choices)
    const resolutions = useApp(state => state.resolutions)
    const skipped = useApp(state => state.skipped)
    const restore = useApp(state => state.recovery?.mode === 'restore')
    const posters = useMemo(() => posterIndex(choices), [choices])
    const lines = useMemo(() => planLines(plan), [plan])
    const [toggled, setToggled] = useState(() => new Set<string>())
    const [width, setWidth] = useState(800)
    // A plan of one line opens on its files; otherwise every line starts closed. Excluded files start closed too.
    const isOpen = (key: string) => toggled.has(key) !== (lines.length === 1 && key !== 'excluded')
    const answered = useMemo(() => new Set(resolutions.map(item => item.source)), [resolutions])
    const back = useMemo(() => new Set(skipped), [skipped])
    const items = useMemo(() => {
        const result: Line<Item>[] = []
        const text = width - (width < 720 ? 120 : 280)
        for (const entry of planShelf(lines)) {
            if (entry.type === 'series') { result.push({ key: entry.series.key, height: seriesHeight, item: { type: 'series', series: entry.series } }); continue }
            const { line, nested } = entry
            const open = isOpen(line.key)
            // A season under its series head is a plain compact line (DESIGN.md compact row); other lines keep 56.
            result.push({ key: line.key, height: nested ? 40 : 56, item: { type: 'line', line, open, nested } })
            if (!open) continue
            for (const operation of line.operations) {
                const from = displayPath(operation.source, separator)
                const name = rowName(operation)
                const still = operation.still ? 54 : 0
                const kind = operationKind(operation)
                // Before and after: the current path (caption lines), then the arrow and the whole new path (text lines).
                const lines = kind === 'move' || kind === 'rename'
                    ? 16 * lineCount(from, text - 130, metaGlyph) + 2 + 20 * lineCount(displayPath(operation.destination, separator), text - 140, 7.2)
                    : 20 * lineCount(name, text, nameGlyph) + 16 * lineCount(from, text - 48, metaGlyph)
                result.push({ key: line.key + '\u0000' + operation.source + '\u0000' + operation.action,
                    height: Math.max(still + 16, 16 + lines),
                    item: { type: 'operation', operation, line } })
            }
        }
        if (plan.excluded.length) {
            const open = isOpen('excluded')
            result.push({ key: 'excluded', height: 56, item: { type: 'excluded-line', count: plan.excluded.length, open } })
            if (open) for (const item of plan.excluded) {
                result.push({ key: 'x\u0000' + item.path, height: 16 + 20 * lineCount(displayPath(item.path, separator), text, metaGlyph) + 20, item: { type: 'excluded', ...item } })
            }
        }
        return result
    }, [lines, toggled, width, separator, plan.excluded])
    const toggle = (key: string) => setToggled(current => { const next = new Set(current); if (next.has(key)) next.delete(key); else next.add(key); return next })
    if (!lines.length && !plan.excluded.length) return <p className="meta">{t('plan.execute.empty')}</p>
    return <div className="plan-lines-frame" data-preview-frame style={frameSize(items.map(item => item.height), 3 * 56)} onKeyDown={rovingKeys}>
        <VirtualLines lines={items} label={t('plan.table')} className="plan-lines" onWidth={setWidth}
            render={(item, top, height) => {
                const style = { transform: `translateY(${top}px)`, height }
                if (item.type === 'series') {
                    const found = posterFor(posters, item.series.path + '/x/x')
                    return <SeriesHead key={item.series.key} series={item.series} poster={found?.poster ?? null} style={style} locale={locale} />
                }
                if (item.type === 'line') {
                    const line = item.line
                    // Under a series head, a season reads as text: the head carries the title and the poster.
                    if (item.nested) return <LineRow key={line.key} id={line.key} open={item.open} style={style} nested
                        title={line.season === 0 ? t('plan.shelf.specials') : t('plan.shelf.season', { seasons: line.season ?? 0 })} count={lineCountText(line, locale, restore)}
                        poster={null} warn={false} toggle={toggle} />
                    const poster = line.kind === 'folder' ? posterFor(posters, line.path + '/x')
                        : line.kind === 'movie' ? posterFor(posters, line.operations[0]!.destination) : null
                    return <LineRow key={line.key} id={line.key} open={item.open} style={style} title={line.kind === 'season' || line.kind === 'folder' || line.kind === 'movie' ? yearMuted(lineTitle(line, locale)) : lineTitle(line, locale)} count={lineCountText(line, locale, restore)}
                        poster={line.kind === 'season' || line.kind === 'folder' || line.kind === 'movie' ? { src: poster?.poster ?? null, kind: poster?.kind ?? (line.kind === 'movie' ? 'movie' : 'series') } : null}
                        warn={line.kind === 'trash' || line.kind === 'delete'} toggle={toggle} />
                }
                if (item.type === 'excluded-line') return <LineRow key="excluded" id="excluded" open={item.open} style={style} title={t(inRecovery ? 'plan.recovery.excluded' : 'plan.excluded', { count: item.count })}
                    count="" poster={null} warn={false} toggle={toggle} muted />
                if (item.type === 'excluded') return <div key={'x' + item.path} className="plan-file" style={style}>
                    <div className="plan-file-copy">
                        <span className="filename wrap">{displayPath(item.path, separator)}</span>
                        <span className="meta">{locale.issue(item.reason)}</span>
                    </div>
                    {!inRecovery && (back.has(item.path) || item.reason === 'SKIPPED') && <Button size="sm" variant="ghost" icon={Undo2} disabled={busy}
                        onClick={() => void actions.putBack(item.path)}>{t('plan.putBack')}</Button>}
                </div>
                return <FileRow key={item.line.key + item.operation.source + item.operation.action} operation={item.operation} style={style} locale={locale} separator={separator}
                    canSkip={canSkip} answeredBy={inRecovery ? null : answerOf(item.operation, answered)} />
            }} />
    </div>
}

const seriesHeight = 88

/** The head of a series on the shelf: its poster, "Title (Year)" and what the plan files into it. Not a control. */
const SeriesHead = memo(function SeriesHead({ series, poster, style, locale }: { series: ShelfSeries; poster: string | null; style: React.CSSProperties; locale: Locale }) {
    const { t } = locale
    const regular = series.seasons.filter(season => season > 0)
    const seasons = [regular.length ? t(regular.length > 1 ? 'plan.shelf.seasons' : 'plan.shelf.season', { seasons: seasonRanges(regular) }) : '',
        series.seasons.includes(0) ? t('plan.shelf.specials') : '', t('plan.line.episodes', { count: series.episodes })].filter(Boolean).join(' · ')
    return <div className="plan-series" style={style} data-preview-line>
        <Poster src={poster} kind="series" size="sm" preview />
        <div className="plan-series-copy">
            <strong className="truncate">{yearMuted(series.title)}</strong>
            <span className="meta nums truncate">{seasons}</span>
        </div>
    </div>
})

const LineRow = memo(function LineRow({ id, open, style, title, count, poster, warn, toggle, muted = false, nested = false }: {
    id: string; open: boolean; style: React.CSSProperties; title: React.ReactNode; count: string; poster: { src: string | null; kind: 'series' | 'movie' } | null
    warn: boolean; toggle: (key: string) => void; muted?: boolean; nested?: boolean
}) {
    const Chevron = open ? ChevronDown : ChevronRight
    const focus = usePreviewFocus(poster?.src)
    return <div className={`plan-line ${muted ? 'muted' : ''} ${nested ? 'nested' : ''}`} style={style} data-preview-line>
        <button type="button" className="plan-line-button" data-roving aria-expanded={open} onClick={() => toggle(id)} {...focus}>
            <Chevron size={16} strokeWidth={1.5} aria-hidden="true" />
            {poster && <Poster src={poster.src} kind={poster.kind} size="xs" preview />}
            <span className="plan-line-title truncate">{title}</span>
            <span className={`plan-line-count ${warn ? 'warn' : ''}`}>{warn && <AlertTriangle size={14} strokeWidth={1.5} aria-hidden="true" />}{count}</span>
        </button>
    </div>
})

/** The duplicate answer that produced this step, so it can be taken back. */
function answerOf(operation: Operation, answered: Set<string>): string | null {
    if (answered.has(operation.source)) return operation.source
    if (operation.competingPath && answered.has(operation.competingPath) && (operation.action === 'trash' || operation.action === 'delete' || operation.action === 'backup')) return operation.competingPath
    return null
}

function rowName(operation: Operation): string {
    const kind = operationKind(operation)
    return kind === 'move' || kind === 'rename' ? fileName(operation.destination) : fileName(operation.source)
}

/**
 * Before and after at a glance: the current name, muted, then an arrow and the new path, its folders quieter and
 * the new file name emphasised. Both in full and wrapped, never cut.
 */
function BeforeAfter({ from, to, separator, locale }: { from: string; to: string; separator: string; locale: Locale }) {
    const cut = to.lastIndexOf(separator)
    return <div className="plan-file-copy before-after">
        <span className="meta filename wrap"><span className="visually-hidden">{locale.t('plan.before')} </span>{from}</span>
        <span className="filename wrap after">
            <ArrowRight size={14} strokeWidth={1.5} aria-label={locale.t('plan.after')} />
            <span>{cut > 0 && <span className="after-folder">{to.slice(0, cut + 1)}</span>}<strong>{to.slice(cut + 1)}</strong></span>
        </span>
    </div>
}

/** One file of an opened line: its new name and where it comes from, in full. */
const FileRow = memo(function FileRow({ operation, style, locale, separator, canSkip, answeredBy }: {
    operation: Operation; style: React.CSSProperties; locale: Locale; separator: string; canSkip: boolean; answeredBy: string | null
}) {
    const { t } = locale
    const kind = operationKind(operation)
    const folderStep = kind === 'removeFolder' || kind === 'renameFolder'
    const from = displayPath(operation.source, separator)
    const detail = kind === 'trash' ? t('plan.dest.trashFrom', { path: from }) : kind === 'delete' ? t('plan.dest.deleteFrom', { path: from })
        : kind === 'removeFolder' ? t('plan.dest.removedFrom', { path: from })
            : kind === 'backup' ? t('plan.dest.backup', { path: displayPath(operation.destination, separator) })
                : kind === 'renameFolder' ? t('plan.dest.renamed', { path: displayPath(operation.destination, separator) }) : t('plan.from', { path: from })
    const remote = useApp(planOnServer)
    const canLeave = !folderStep && !operation.issue && !operation.action
    return <div className="plan-file" style={style} tabIndex={-1} onContextMenu={event => openContextMenu(event, [
        { id: 'reveal', label: t('context.reveal'), icon: FolderOpen, disabled: remote || folderStep, reason: t('context.server'),
            run: () => void api.reveal(operation.source).catch(() => {}) },
        { id: 'copy', label: t('context.copyPath'), icon: Copy, disabled: folderStep,
            run: () => void api.copyMediaPath(operation.source).then(() => actions.toast(t('context.copied'), 'neutral')).catch(() => {}) },
        ...(answeredBy ? [{ id: 'undo', label: t('plan.answer.undo'), icon: Undo2, run: () => void actions.forgetAnswer(answeredBy) }]
            : canLeave ? [{ id: 'skip', label: t('plan.skip'), icon: EyeOff, disabled: !canSkip, reason: t('plan.skip.unavailable'), run: () => void actions.skipOperation(operation.source) }] : []),
    ])}>
        {operation.still && <Still src={operation.still} />}
        {kind === 'move' || kind === 'rename' ? <BeforeAfter from={from} to={displayPath(operation.destination, separator)} separator={separator} locale={locale} />
            : <div className="plan-file-copy">
                <span className={`filename wrap strong ${kind === 'trash' || kind === 'delete' ? 'removed' : ''}`}>{rowName(operation)}</span>
                <span className="meta filename wrap">{detail}</span>
            </div>}
        <span className="plan-file-side">
            {!folderStep && <span className="meta nums">{locale.bytes(operation.size)}</span>}
            {answeredBy ? <Button size="sm" variant="ghost" icon={Undo2} onClick={() => void actions.forgetAnswer(answeredBy)}>{t('plan.answer.undo')}</Button>
                : !folderStep && !operation.issue && !operation.action && <span className="reveal"><Button size="sm" variant="ghost" icon={EyeOff} disabled={!canSkip}
                    title={canSkip ? t('plan.skip.hint') : t('plan.skip.unavailable')} aria-label={`${t('plan.skip')} · ${rowName(operation)}`}
                    onClick={() => void actions.skipOperation(operation.source)}>{t('plan.skip')}</Button></span>}
        </span>
    </div>
})

/** Every step as a table, before and after side by side, in execution order: for checking a large plan quickly. */
function FullList({ plan, locale, separator, waiting, canSkip, inRecovery, busy }: {
    plan: Plan; locale: Locale; separator: string; waiting: Set<string>; canSkip: boolean; inRecovery: boolean; busy: boolean
}) {
    // A restore or a resume lists the steps of an earlier run: their paths are those of that run's folder.
    const copyRun = useApp(state => inRecovery ? state.recovery?.runId ?? null : null)
    const { t } = locale
    const remote = useApp(planOnServer)
    const skippedList = useApp(state => state.skipped)
    const skipped = useMemo(() => new Set(skippedList), [skippedList])
    const [query, setQuery] = useState('')
    const [chips, setChips] = useState<ReadonlySet<PlanChip>>(new Set())
    const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
    const rows = useMemo(() => planRows(plan), [plan])
    const status = (row: PlanRow) => row.excluded ? t('plan.status.skipped') : row.operation!.issue ? locale.issue(row.operation!.issue) : t(`plan.op.${row.kind as OperationKind}`)
    const shown = useMemo(() => filterPlanRows(rows, query, chips, status), [rows, query, chips, locale])
    const counts = useMemo(() => planChipCounts(rows), [rows])
    const byKey = useMemo(() => new Map(rows.map(row => [row.key, row])), [rows])
    // A selection keeps only rows still in the plan (a new plan after an answer drops the others).
    const live = useMemo(() => new Set([...selected].filter(key => byKey.has(key))), [selected, byKey])
    const leavable = (row: PlanRow) => canSkip && canLeaveOut(row)
    const returnable = (row: PlanRow) => !inRecovery && !busy && canPutBack(row, skipped)
    const chosen = [...live].map(key => byKey.get(key)!)
    const toLeave = chosen.filter(leavable)
    const toReturn = chosen.filter(returnable)
    const leave = (list: PlanRow[]) => { const sources = list.filter(leavable).map(rowSource); if (sources.length) { setSelected(new Set()); void actions.skipOperations(sources) } }
    const putBackRows = (list: PlanRow[]) => { const sources = list.filter(returnable).map(rowSource); if (sources.length) { setSelected(new Set()); void actions.putBackAll(sources) } }
    const filtered = query.trim() !== '' || chips.size > 0
    const clear = () => { setQuery(''); setChips(new Set()) }
    const hidden = hiddenCount(live, new Set(shown.map(row => row.key)))
    const columns = useMemo((): GridColumn<PlanRow>[] => [
        { id: 'check', label: t('plan.bulk.label'), width: 40, fixed: true, className: 'check',
            header: <SelectAll rows={shown} selected={live} selectable={row => leavable(row) || returnable(row)} setSelected={setSelected} label={t('files.selectAll')} />,
            cell: row => <RowCheck row={row} selected={live.has(row.key)} disabled={!leavable(row) && !returnable(row)} setSelected={setSelected} locale={locale} /> },
        { id: 'before', label: t('plan.column.before'), width: 200, min: 140, flex: true, sort: row => fileName(rowSource(row)),
            cell: row => <PathText path={rowSource(row)} separator={separator} /> },
        { id: 'after', label: t('plan.column.after'), width: 300, min: 160, sort: row => row.operation?.destination || null,
            cell: row => <PlanAfter row={row} locale={locale} separator={separator} /> },
        { id: 'size', label: t('plan.column.size'), width: 80, numeric: true, priority: 1, sort: row => row.operation && !row.operation.action?.endsWith('folder') ? row.operation.size : null,
            has: row => !!row.operation, className: 'meta',
            cell: row => !row.operation ? <span className="dash">-</span> : row.kind === 'removeFolder' || row.kind === 'renameFolder'
                ? (row.operation.children?.length ? t('plan.op.folderItems', { count: row.operation.children.length }) : <span className="dash">-</span>) : locale.bytes(row.operation.size) },
        { id: 'status', label: t('plan.column.status'), width: 128, sort: statusRank,
            cell: row => <PlanStatus row={row} locale={locale} waiting={!!row.operation && waiting.has(row.operation.source)} label={status(row)} /> },
        { id: 'actions', label: t('plan.skip'), width: 44, fixed: true, quiet: true, className: 'row-actions reveal',
            cell: row => leavable(row) || (canLeaveOut(row) && !canSkip) ? <Button size="sm" variant="ghost" icon={EyeOff} disabled={!canSkip}
                aria-label={`${t('plan.skip')} · ${fileName(rowSource(row))}`} title={canSkip ? t('plan.skip.hint') : t('plan.skip.unavailable')}
                onClick={() => leave([row])} />
                : returnable(row) ? <Button size="sm" variant="ghost" icon={Undo2} aria-label={`${t('plan.putBack')} · ${fileName(rowSource(row))}`} title={t('plan.putBack')}
                    onClick={() => putBackRows([row])} /> : null },
    ], [shown, live, canSkip, inRecovery, busy, skipped, locale, separator, waiting])
    const chipList: FilterChip<PlanChip>[] = [
        { id: 'issues', label: t('plan.chip.issues'), count: counts.get('issues') ?? 0 },
        { id: 'skipped', label: t('plan.chip.skipped'), count: counts.get('skipped') ?? 0 },
        ...(['move', 'rename', 'trash', 'delete', 'backup', 'removeFolder', 'renameFolder'] as const).map(kind => ({ id: kind, label: t(`plan.op.${kind}`), count: counts.get(kind) ?? 0 })),
    ]
    return <section className="table-card" aria-label={t('plan.table')}>
        <div className="toolbar">
            <TableCount shown={shown.length} total={rows.length} testId="plan-count" />
            <FilterChips chips={chipList.filter(chip => chip.count < rows.length || chips.has(chip.id))} active={chips} label={t('table.filters')}
                toggle={id => setChips(current => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next })} />
            {filtered && <span className="filter-active" title={t('plan.filter.scope')}>{t('table.filterActive')}</span>}
            <span className="spacer" />
            <TableSearch value={query} onChange={setQuery} label={t('plan.search')} placeholder={t('plan.search')} />
        </div>
        {live.size > 0 && <div className="toolbar bulk" role="toolbar" aria-label={t('plan.bulk.label')}>
            <strong className="bulk-count">{t('plan.bulk.selected', { count: live.size })}</strong>
            {hidden > 0 && <span className="meta">{t('bulk.hidden', { count: hidden })}</span>}
            {toLeave.length > 0 && <Button size="sm" icon={EyeOff} disabled={busy} keys={locale.language === 'fr' ? 'Suppr' : 'Delete'} onClick={() => leave(toLeave)}>{t('plan.bulk.skip', { count: toLeave.length })}</Button>}
            {toReturn.length > 0 && <Button size="sm" icon={Undo2} disabled={busy} onClick={() => putBackRows(toReturn)}>{t('plan.bulk.putBack', { count: toReturn.length })}</Button>}
            <Button size="sm" variant="ghost" icon={X} className="bulk-close" aria-label={t('bulk.clear')} title={`${t('bulk.clear')} (Esc)`} onClick={() => setSelected(new Set())} />
        </div>}
        <DataGrid id="plan" label={t('plan.table')} className="plan-table" rows={shown} rowKey={planKey} columns={columns} rowHeight={44} query={query}
            selected={live} onSelect={setSelected} selectable={row => leavable(row) || returnable(row)}
            onDelete={leave} typeAhead={row => fileName(rowSource(row))} sortNote={t('plan.sort.note')}
            rowClass={row => row.operation?.issue ? 'attention' : row.excluded ? 'muted-row' : ''} rowTitle={row => displayPath(rowSource(row), separator)}
            copyRun={copyRun} copyPath={row => row.operation?.destination && !row.operation.action?.endsWith('folder') && row.kind !== 'trash' && row.kind !== 'delete'
                ? { source: row.operation.source, destination: row.operation.destination } : rowSource(row)}
            contextItems={list => {
                const single = list.length === 1 ? list[0]! : null
                const leaveRows = list.filter(leavable)
                const backRows = list.filter(returnable)
                return [
                    ...(single?.operation && !single.kind.endsWith('Folder') ? [{ id: 'reveal', label: t('context.reveal'), icon: FolderOpen, disabled: remote, reason: t('context.server'),
                        run: () => void api.reveal(single.operation!.source).catch(() => {}) }] : []),
                    ...(leaveRows.length ? [{ id: 'skip', label: list.length > 1 ? t('plan.bulk.skip', { count: leaveRows.length }) : t('plan.skip'), icon: EyeOff,
                        keys: locale.language === 'fr' ? 'Suppr' : 'Delete', disabled: busy, run: () => leave(leaveRows) }] : []),
                    ...(backRows.length ? [{ id: 'back', label: list.length > 1 ? t('plan.bulk.putBack', { count: backRows.length }) : t('plan.putBack'), icon: Undo2,
                        disabled: busy, run: () => putBackRows(backRows) }] : []),
                ]
            }}
            empty={filtered ? <NoMatch query={query} clear={clear} /> : <p>{t('plan.execute.empty')}</p>} />
    </section>
}

const planKey = (row: PlanRow) => row.key

function SelectAll<Row extends { key: string }>({ rows, selected, selectable, setSelected, label }: {
    rows: readonly Row[]; selected: ReadonlySet<string>; selectable: (row: Row) => boolean; setSelected: (next: Set<string>) => void; label: string
}) {
    const eligible = rows.filter(selectable)
    const all = eligible.length > 0 && eligible.every(row => selected.has(row.key))
    const some = !all && eligible.some(row => selected.has(row.key))
    return <Checkbox aria-label={label} disabled={!eligible.length} checked={all} indeterminate={some} tabIndex={-1} onMouseDown={event => event.preventDefault()}
        onChange={event => setSelected(event.target.checked ? new Set([...selected, ...eligible.map(row => row.key)])
            : new Set([...selected].filter(key => !eligible.some(row => row.key === key))))} />
}

function RowCheck({ row, selected, disabled, setSelected, locale }: { row: PlanRow; selected: boolean; disabled: boolean; setSelected: (update: (current: ReadonlySet<string>) => Set<string>) => void; locale: Locale }) {
    return <Checkbox tabIndex={-1} aria-label={locale.t('files.selectRow', { name: fileName(rowSource(row)) })} checked={selected} disabled={disabled && !selected}
        onMouseDown={event => event.preventDefault()} onClick={event => { if (event.shiftKey || event.ctrlKey || event.metaKey) { event.preventDefault() } }}
        onChange={event => { const value = event.target.checked; setSelected(current => { const next = new Set(current); if (value) next.add(row.key); else next.delete(row.key); return next }) }} />
}

function PlanAfter({ row, locale, separator }: { row: PlanRow; locale: Locale; separator: string }) {
    const { t } = locale
    // A file left out stays where it is: the reason only when it is not the user's own choice (the status says that).
    if (!row.operation) return row.excluded!.reason === 'SKIPPED' ? <span className="dash">-</span> : <span className="meta">{locale.issue(row.excluded!.reason)}</span>
    if (row.kind === 'trash') return <span className="meta">{t('plan.dest.trash')}</span>
    if (row.kind === 'delete') return <span className="meta">{t('plan.dest.delete')}</span>
    if (row.kind === 'removeFolder') return <span className="meta">{t('plan.dest.removed')}</span>
    return <PathText path={row.operation.destination} separator={separator} />
}

function PlanStatus({ row, locale, waiting, label }: { row: PlanRow; locale: Locale; waiting: boolean; label: string }) {
    const issue = row.operation?.issue
    if (issue) return <Badge tone={waiting ? 'neutral' : 'warning'} title={waiting ? locale.t('plan.waiting') : locale.issueHelp(issue) ?? undefined}><Highlight text={label} /></Badge>
    return <Badge tone={row.kind === 'delete' || row.kind === 'trash' ? 'warning' : 'neutral'}><Highlight text={label} /></Badge>
}
