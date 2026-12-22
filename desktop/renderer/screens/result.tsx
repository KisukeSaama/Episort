import { useEffect, useMemo, useRef, useState } from 'react'
import { CheckCircle2, ChevronRight, FolderOpen, History as HistoryIcon, ListRestart, RotateCcw, XCircle } from 'lucide-react'
import type { Operation, RunEntry } from '../../shared/model.ts'
import { supports } from '../api.ts'
import { errorCode } from '../i18n/index.ts'
import type { Locale } from '../i18n/index.ts'
import { counts, entryRemovals } from '../model/history.ts'
import { displayPath, fileName, lastSegment, separatorFor } from '../model/paths.ts'
import { filterByQuery } from '../model/table-filter.ts'
import { DataGrid, Highlight, NoMatch, TableCount, TableSearch } from '../ui/data-grid.tsx'
import type { GridColumn } from '../ui/data-grid.tsx'
import { PathText } from '../ui/path-text.tsx'
import * as actions from '../store/actions.ts'
import { analysedFolder } from '../store/state.ts'
import { useSlice } from '../store/hooks.ts'
import { useApp, useLocale } from '../store/locale.ts'
import { progress } from '../store/state.ts'
import { Alert, Badge, Button, StageHead, TopLine, quietFocus } from '../ui/primitives.tsx'
import { Poster } from '../ui/poster.tsx'
import { useShortcut } from '../ui/shortcuts.ts'
import { SortTop } from '../ui/trail.tsx'
import { libraryTiles } from '../model/posters.ts'

export default function Result() {
    return <RunResult recovery={false} />
}

export function RunResult({ recovery: inRecovery }: { recovery: boolean }) {
    const locale = useLocale()
    const { t } = locale
    const recovery = useApp(state => inRecovery ? state.recovery : null)
    const workflowResult = useApp(state => state.result)
    const running = useApp(state => inRecovery ? state.recovery?.status === 'running' : state.running)
    const remaining = useApp(state => state.rows.length)
    const notice = useApp(state => state.notice)
    const busy = useApp(state => state.busy)
    const root = useApp(state => analysedFolder(state.workspace))
    const run = inRecovery ? recovery?.result ?? null : workflowResult
    const mode = recovery?.mode ?? 'workflow'
    const fromHistory = recovery?.origin === 'history'
    const primaryRef = useRef<HTMLDivElement>(null)
    useSortNotice(running, run, locale)
    const destination = useApp(state => state.workspace.destination?.path ?? null)
    useEffect(() => { if (run && !running) primaryRef.current?.querySelector<HTMLButtonElement>('button')?.focus(quietFocus) }, [run, running])
    useShortcut({ key: 'Enter', ctrl: true }, () => {
        if (!run) return
        if (run.status === 'failed' && mode !== 'restore') void actions.openRecovery('resume', run.id, fromHistory ? 'history' : 'workflow')
        else if (inRecovery) actions.closeRecovery()
        else actions.newAnalysis()
    }, !!run && !running)
    if (running || !run) {
        return <div className="page assistant">
            {!inRecovery && <SortTop />}
            <LiveProgress locale={locale} title={t(mode === 'restore' ? 'result.restoring' : 'result.running')} />
        </div>
    }
    const finished = run.status === 'finished'
    const separator = separatorFor(root)
    // Files the restore plan could not put back: the result says so instead of claiming everything is back.
    const leftBehind = mode === 'restore' ? recovery?.plan?.excluded ?? [] : []
    const partial = finished && leftBehind.length > 0
    const title = mode === 'restore' ? t(!finished ? 'result.restoreFailed' : partial ? 'result.restoredPartly' : 'result.restored')
        : finished ? t('result.done', { count: counts(run).placed }) : t('result.failed')
    const needsResolve = errorCode(run.error) === 'RECOVERY_REQUIRED' && supports('dismissRun')
    const blocked = !finished ? run.blockedBy ?? null : null
    const blockedStep = blocked ? run.operations.find(operation => operation.source === blocked.source) : undefined
    const sentence = finished && mode === 'workflow' ? sortedSentence(run, locale, destination)
        : mode === 'restore' && finished ? t(partial ? 'result.restoredPartly.text' : 'result.restored.text', { count: leftBehind.length })
            : blocked ? t('result.blocked.text') : t('result.count', { done: run.completed.length, count: run.operations.length })
    const primary = !finished && mode !== 'restore'
        ? <Button variant="primary" size="lg" icon={ListRestart} keys={t('keys.primary')} onClick={() => void actions.openRecovery('resume', run.id, fromHistory ? 'history' : 'workflow')}>{t('result.resume')}</Button>
        : inRecovery ? <Button variant="primary" size="lg" keys={t('keys.primary')} onClick={actions.closeRecovery}>{t(fromHistory ? 'plan.restore.back' : 'common.back')}</Button>
            : <Button variant="primary" size="lg" icon={FolderOpen} keys={t('keys.primary')} onClick={actions.newAnalysis}>{t('result.new')}</Button>
    return <div className="page assistant">
        {!inRecovery && <SortTop />}
        <section className="stage" role={finished ? 'status' : 'alert'} aria-labelledby="result-title">
            {finished && mode === 'workflow' && <span className="brand-line" aria-hidden="true" />}
            <StageHead id="result-title" title={title} lead={sentence}
                icon={finished && !partial ? <CheckCircle2 size={26} strokeWidth={1.5} aria-hidden="true" className="success-icon" />
                    : <XCircle size={26} strokeWidth={1.5} aria-hidden="true" className="danger-icon" />} />
            {blocked && <div className="blocked" data-testid="blocked">
                <p><Badge tone="warning">{locale.issue(blocked.reason)}</Badge> <span className="filename wrap">{displayPath(blocked.source, separator)}</span></p>
                {blockedStep?.destination && <p className="meta filename wrap">{t('result.blocked.destination', { path: displayPath(blockedStep.destination, separator) })}</p>}
            </div>}
            {!finished && !blocked && run.pending && <p className="meta filename wrap">{t('result.failed.file', { path: displayPath(run.pending, separator) })}</p>}
            {run.error && !blocked && <p className="meta">{locale.error(run.error)}</p>}
            <div className="stage-actions">
                <div className="primary-action" ref={primaryRef}>{primary}</div>
                {/* Undo stays one click away, right next to the primary action. */}
                {finished && mode !== 'restore' && run.completed.length > 0 && <Button icon={RotateCcw} disabled={busy}
                    onClick={() => void actions.openRecovery('restore', run.id, fromHistory ? 'history' : 'workflow')}>{t('result.restore')}</Button>}
                {!inRecovery && finished && remaining > 0 && <Button onClick={actions.continueRemaining}>{t('result.continue', { count: remaining })}</Button>}
                {needsResolve && <Button disabled={busy} onClick={() => void actions.dismissRun(run.id)}>{t('result.resolve')}</Button>}
                {!finished && <Button variant="ghost" icon={HistoryIcon} onClick={() => { if (inRecovery) actions.closeRecovery(); actions.openHistoryFor(run.id) }}>{t('result.history')}</Button>}
                {!finished && !inRecovery && <Button variant="ghost" icon={FolderOpen} onClick={actions.newAnalysis}>{t('result.new')}</Button>}
                {!finished && mode !== 'restore' && run.completed.length > 0 && <><span className="spacer" /><Button variant="ghost" icon={RotateCcw} disabled={busy}
                    onClick={() => void actions.openRecovery('restore', run.id, fromHistory ? 'history' : 'workflow')}>{t('result.restore')}</Button></>}
            </div>
        </section>
        {notice !== null && notice !== undefined && <Alert message={locale.error(notice)} dismiss={actions.dismissNotice} dismissLabel={t('common.dismiss')} />}
        {partial && <section className="stage" aria-label={t('result.leftBehind')}>
            <h2 className="section-title">{t('result.leftBehind')}</h2>
            <ul className="left-behind">{leftBehind.slice(0, 200).map(item => <li key={item.path}>
                <PathText path={item.path} separator={separator} /><Badge tone="warning">{locale.issue(item.reason)}</Badge>
            </li>)}</ul>
        </section>}
        <Skipped run={run} locale={locale} separator={separator} />
        {mode === 'workflow' && finished && <PosterWall run={run} locale={locale} />}
        <Details run={run} locale={locale} separator={separator} open={!finished && !blocked} />
    </div>
}

/**
 * A sort that took a while and ended while Episort was in the background says so with a system notification; a click
 * brings the window back on this screen.
 */
function useSortNotice(running: boolean, run: RunEntry | null, locale: Locale) {
    const started = useRef<number | null>(null)
    useEffect(() => {
        if (running) { started.current ??= Date.now(); return }
        const since = started.current
        started.current = null
        if (!run || since === null || Date.now() - since < 10_000 || document.hasFocus() || typeof Notification === 'undefined') return
        const notice = new Notification('Episort', { body: run.status === 'finished' ? locale.t('sort.notify', { count: counts(run).placed }) : locale.t('sort.notify.failed') })
        notice.onclick = () => window.focus()
    }, [running, run, locale])
}

/** What the run added to the library: one poster per series or film, with its number of files. */
function PosterWall({ run, locale }: { run: RunEntry; locale: Locale }) {
    const { t } = locale
    const choices = useApp(state => state.choices)
    const tiles = useMemo(() => libraryTiles(run, choices), [run, choices])
    if (!tiles.length) return null
    return <section className="poster-wall" aria-label={t('result.wall')}>
        <h2 className="section-title">{t('result.wall')}</h2>
        <ul>{tiles.slice(0, 60).map(tile => <li key={tile.title} className="wall-tile">
            <Poster src={tile.poster} kind={tile.kind} size="md" />
            <span className="tile-title truncate" title={tile.title}>{tile.title}</span>
            <span className="meta">{t('identities.files', { count: tile.files })}</span>
        </li>)}</ul>
        {tiles.length > 60 && <p className="meta">{t('common.andMore', { count: tiles.length - 60 })}</p>}
    </section>
}

function Details({ run, locale, separator, open: initial }: { run: RunEntry; locale: Locale; separator: string; open: boolean }) {
    const { t } = locale
    const [open, setOpen] = useState(initial)
    return <details className="disclosure" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
        <summary><ChevronRight size={16} strokeWidth={1.5} aria-hidden="true" className="disclosure-chevron" />{t('result.details', { count: run.operations.length })}</summary>
        {open && <RunOperations run={run} locale={locale} separator={separator} bare />}
    </details>
}

/** The run in progress: the count, the file being handled, the signature bar. */
function LiveProgress({ locale, title }: { locale: Locale; title: string }) {
    const { t } = locale
    const value = useSlice(progress, state => state.execution)
    const root = useApp(state => analysedFolder(state.workspace))
    const fraction = value && value.total ? Math.min(1, value.completed / value.total) : 0
    return <section className="stage run-live" aria-labelledby="run-title">
        <h1 id="run-title" className="headline"><span role="status">{title}</span>
            <span className="headline-count">{value ? t('result.progress', { done: value.completed, count: value.total }) : '-'}</span></h1>
        <div className="brand-progress" role="progressbar" aria-label={title} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(fraction * 100)}>
            <span style={{ transform: `scaleX(${fraction})` }} />
        </div>
        {/* The file being handled; between two files the line stays empty rather than showing a lone dash. */}
        <div className="run-pending">{value?.pending && <PathText path={value.pending} separator={separatorFor(root)} />}</div>
        <p className="meta">{t('result.running.text')}</p>
    </section>
}

function Skipped({ run, locale, separator }: { run: RunEntry; locale: Locale; separator: string }) {
    if (!run.skipped?.length) return null
    return <Alert tone="warning" dismissLabel={locale.t('common.dismiss')} message={`${locale.t('result.skipped', { count: run.skipped.length })} ${run.skipped.slice(0, 5)
        .map(item => `${displayPath(item.source, separator)} (${locale.issue(item.reason)})`).join(', ')}${run.skipped.length > 5 ? ` ${locale.t('common.andMore', { count: run.skipped.length - 5 })}` : ''}`} />
}

type RunState = 'done' | 'failed' | 'pending'
interface RunRow { key: string; operation: Operation; state: RunState }
const stateRank: Record<RunState, number> = { failed: 0, pending: 1, done: 2 }

/** The steps of a run: where each file was and where it went, with what became of it. Searchable once it is long. */
export function RunOperations({ run, locale, separator, height, bare = false }: { run: RunEntry; locale: Locale; separator: string; height?: number; bare?: boolean }) {
    const { t } = locale
    const compact = height !== undefined
    const rowHeight = compact ? 56 : 40
    const [query, setQuery] = useState('')
    const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
    const rows = useMemo(() => {
        const done = new Set(run.completed)
        return run.operations.map((operation, index): RunRow => ({ key: `${index}\u0000${operation.source}`, operation,
            state: done.has(operation.source) ? 'done' : run.pending === operation.source && run.status !== 'finished' ? 'failed' : 'pending' }))
    }, [run])
    const label = (row: RunRow) => t(`result.op.${row.state}`)
    const shown = useMemo(() => filterByQuery(rows, query, row => `${row.operation.source}\u0000${row.operation.destination}\u0000${label(row)}`), [rows, query, locale])
    const searchable = rows.length > 8
    const destination = (operation: Operation) => operation.destination ? <PathText path={operation.destination} separator={separator} />
        : <span className="meta">{operation.action === 'trash' ? t('plan.dest.trash') : operation.action === 'delete' ? t('plan.dest.delete') : t('plan.dest.removed')}</span>
    const badge = (row: RunRow) => <Badge tone={row.state === 'done' ? 'success' : row.state === 'failed' ? 'danger' : 'neutral'}><Highlight text={label(row)} /></Badge>
    const columns = useMemo((): GridColumn<RunRow>[] => compact ? [
        { id: 'source', label: t('plan.column.source'), width: 240, min: 160, flex: true, className: 'stack', sort: row => fileName(row.operation.source),
            cell: row => <><PathText path={row.operation.source} separator={separator} /><span className="meta arrow-line">{destination(row.operation)}</span></> },
        { id: 'status', label: t('history.column.status'), width: 112, sort: row => stateRank[row.state], cell: badge },
    ] : [
        { id: 'source', label: t('plan.column.source'), width: 260, min: 160, flex: true, sort: row => fileName(row.operation.source),
            cell: row => <PathText path={row.operation.source} separator={separator} /> },
        { id: 'destination', label: t('plan.column.destination'), width: 340, min: 160, priority: 2, sort: row => row.operation.destination || null,
            cell: row => destination(row.operation) },
        { id: 'status', label: t('history.column.status'), width: 140, sort: row => stateRank[row.state], cell: badge },
    ], [compact, locale, separator])
    const visible = Math.max(1, shown.length)
    const table = <>
        {searchable && <div className="toolbar">
            <TableCount shown={shown.length} total={rows.length} />
            <span className="spacer" />
            <TableSearch value={query} onChange={setQuery} label={t('plan.search')} placeholder={t('plan.search')} />
        </div>}
        <DataGrid id={compact ? 'run-compact' : 'run'} label={t('result.table')} className={compact ? 'result-compact' : 'result-table'} rows={shown} rowKey={runKey}
            columns={columns} rowHeight={rowHeight} query={query} selected={selected} onSelect={setSelected} typeAhead={row => fileName(row.operation.source)}
            copyRun={run.id} copyPath={row => row.operation.destination ? { source: row.operation.source, destination: row.operation.destination } : row.operation.source}
            rowTitle={row => displayPath(row.operation.source, separator)}
            listStyle={{ height: Math.min(height ?? 400, 36 + visible * rowHeight), flex: 'none', minHeight: 0 }}
            empty={<NoMatch query={query} clear={() => setQuery('')} />} />
    </>
    return bare ? <div className="run-operations">{table}</div> : <section className="table-card" aria-label={t('result.table')}>{table}</section>
}

const runKey = (row: RunRow) => row.key

/**
 * "They are renamed and sorted into Videos. 2 extra copies sent to the trash." Under a headline that counts the files
 * placed. Only what Episort did: a media server sees the files at its own next scan.
 */
function sortedSentence(run: RunEntry, locale: Locale, destination: string | null): string {
    const removals = entryRemovals(run)
    const folder = lastSegment(run.location?.destination ?? destination)
    const count = counts(run).placed
    const sorted = folder ? locale.t('result.done.text', { count, folder }) : locale.t('result.done.plain', { count })
    return removals ? `${sorted} ${locale.t(removals.key, removals.params)}.` : sorted
}
