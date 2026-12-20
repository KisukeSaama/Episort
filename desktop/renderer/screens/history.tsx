import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { CheckCheck, ChevronDown, ChevronRight, ListRestart, RotateCcw } from 'lucide-react'
import type { RunEntry, RunSummary } from '../../shared/model.ts'
import { supports } from '../api.ts'
import type { Locale } from '../i18n/index.ts'
import { canResume, counts, entryFolder, entryRemovals, entryStatus, entryTitle, filterHistory, librarySubjects, restoreBlock, statusTone } from '../model/history.ts'
import { frameSize } from '../model/layout.ts'
import { displayPath, lastSegment, separatorFor } from '../model/paths.ts'
import * as actions from '../store/actions.ts'
import { analysedFolder } from '../store/state.ts'
import { useApp, useLocale } from '../store/locale.ts'
import { Alert, Badge, Button, EmptyState, ErrorState, PageHeader, SkeletonRows, useEscape } from '../ui/primitives.tsx'
import { rovingKeys, useShortcut } from '../ui/shortcuts.ts'
import { VirtualLines } from '../ui/virtual.tsx'
import { openContextMenu } from '../ui/context-menu.tsx'
import type { Line } from '../ui/virtual.tsx'
import { RunOperations } from './result.tsx'
import { FilterChips, NoMatch, TableCount, TableSearch } from '../ui/data-grid.tsx'
import type { FilterChip } from '../ui/data-grid.tsx'

type HistoryChip = 'restorable' | 'interrupted'

const PlanScreen = lazy(() => import('./plan.tsx'))

export default function History() {
    const recovery = useApp(state => state.recovery?.origin === 'history')
    if (recovery) return <Suspense fallback={<div className="page assistant"><SkeletonRows /></div>}><PlanScreen recovery /></Suspense>
    return <Timeline />
}

/** Whole runs are read once and only for the entries on screen: they name what went into the library. */
const runs = new Map<string, Promise<RunEntry>>()
function useRun(id: string, enabled: boolean): { run: RunEntry | null; failure: unknown } {
    const [state, setState] = useState<{ id: string; run: RunEntry | null; failure: unknown }>({ id, run: null, failure: null })
    useEffect(() => {
        if (!enabled) return
        let current = true
        let request = runs.get(id)
        if (!request) { request = actions.historyDetail(id).then(run => { if (!run) throw new Error('RUN_NOT_FOUND'); return run }); runs.set(id, request) }
        request.then(run => { if (current) setState({ id, run, failure: null }) })
            .catch(failure => { runs.delete(id); if (current) setState({ id, run: null, failure }) })
        return () => { current = false }
    }, [id, enabled])
    return state.id === id ? state : { run: null, failure: null }
}

const rowHeight = 64
/** Height an opened entry takes until its content is measured: its facts and a short table. */
const detailEstimate = 240
/** Tallest the operations table of an opened entry gets; longer runs scroll inside it. */
const detailTable = 360

function Timeline() {
    const locale = useLocale()
    const { t } = locale
    const entries = useApp(state => state.history)
    const status = useApp(state => state.historyStatus)
    const error = useApp(state => state.historyError)
    const selected = useApp(state => state.historySelected)
    const notice = useApp(state => state.notice)
    const busy = useApp(state => state.busy)
    useEffect(() => { if (status === 'idle') void actions.loadHistory() }, [status])
    // A sort replaced by a new list (a restore, a dismiss) is read again.
    useEffect(() => { runs.clear() }, [entries])
    const back = () => actions.navigate('workflow')
    useShortcut({ key: 'ArrowLeft', alt: true }, back)
    useEscape(true, back)
    const connected = useApp(state => state.workspace.connected)
    const [query, setQuery] = useState('')
    const [chips, setChips] = useState<ReadonlySet<HistoryChip>>(new Set())
    const allRuns = useMemo(() => filterHistory(entries ?? [], { query: '', status: 'all', analyses: false }), [entries])
    const interrupted = (entry: RunSummary) => canResume(entry) && !entry.dismissed
    const restorable = (entry: RunSummary) => !interrupted(entry) && restoreBlock(entry, connected, true) === null
    const visible = useMemo(() => filterHistory(allRuns, { query, status: 'all', analyses: false })
        .filter(entry => !chips.size || (chips.has('restorable') && restorable(entry)) || (chips.has('interrupted') && interrupted(entry))), [allRuns, query, chips, connected])
    const chipList: FilterChip<HistoryChip>[] = useMemo(() => [
        { id: 'restorable', label: t('history.chip.restorable'), count: allRuns.filter(restorable).length },
        { id: 'interrupted', label: t('history.chip.interrupted'), count: allRuns.filter(interrupted).length },
    ], [allRuns, connected, t])
    const filtering = query.trim() !== '' || chips.size > 0
    // An opened entry takes the height of its content, measured once it is on screen.
    const [measured, setMeasured] = useState<{ id: string; height: number } | null>(null)
    const onMeasure = useCallback((id: string, height: number) => setMeasured(current => current?.id === id && current.height === height ? current : { id, height }), [])
    const detailHeight = measured?.id === selected ? measured.height : detailEstimate
    const lines = useMemo(() => visible.flatMap((entry): Line<{ entry: RunSummary; detail: boolean }>[] => entry.id === selected
        ? [{ key: entry.id, height: rowHeight, item: { entry, detail: false } }, { key: entry.id + ':detail', height: detailHeight, item: { entry, detail: true } }]
        : [{ key: entry.id, height: rowHeight, item: { entry, detail: false } }]), [visible, selected, detailHeight])
    let body: React.ReactNode
    if (status === 'loading' && !entries) body = <SkeletonRows rows={6} columns={3} />
    else if (status === 'error') body = <ErrorState title={t('history.error.title')} message={locale.error(error)} retry={() => void actions.loadHistory()} retryLabel={t('common.retry')} />
    else if (!visible.length && filtering) body = <div className="table-empty static"><NoMatch query={query} clear={() => { setQuery(''); setChips(new Set()) }} /></div>
    else if (!visible.length) body = <EmptyState title={t('history.empty.title')} text={t('history.empty.text')}>
        <Button variant="primary" onClick={back}>{t('history.empty.action')}</Button>
    </EmptyState>
    // The frame ends with the last entry; long histories scroll inside it.
    else body = <div className="timeline-frame" style={frameSize(lines.map(line => line.height), 3 * rowHeight)} onKeyDown={rovingKeys}>
        <VirtualLines lines={lines} label={t('history.table')} className="timeline"
            render={(item, top) => item.detail
                ? <Detail key={item.entry.id + ':detail'} entry={item.entry} entries={entries ?? []} top={top} locale={locale} busy={busy} onMeasure={onMeasure} />
                : <Entry key={item.entry.id} entry={item.entry} top={top} open={item.entry.id === selected} locale={locale} busy={busy} />} />
    </div>
    return <div className="page assistant page-fit">
        <PageHeader title={t('history.title')} back={{ label: t('common.back'), onClick: back }} />
        {notice !== null && notice !== undefined && <Alert message={locale.error(notice)} dismiss={actions.dismissNotice} dismissLabel={t('common.dismiss')} />}
        {allRuns.length > 0 && <div className="toolbar compact">
            <TableCount shown={visible.length} total={allRuns.length} />
            <FilterChips chips={chipList} active={chips} label={t('table.filters')}
                toggle={id => setChips(current => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next })} />
            <span className="spacer" />
            <TableSearch value={query} onChange={setQuery} label={t('history.search')} placeholder={t('history.search')} />
        </div>}
        {body}
        {/* Destructive and rare: after the list, away from the entries' own actions. */}
        {allRuns.length > 0 && <div className="stage-actions">
            <Button variant="ghost" size="sm" className="danger" disabled={busy} onClick={() => void actions.clearHistory()}>{t('history.clear')}</Button>
        </div>}
    </div>
}

/** "Breaking Bad and 6 more", or the analysed folder while the run is read or when nothing moved. */
function subjectText(subjects: string[], folder: string, locale: Locale): string {
    const { t } = locale
    if (!subjects.length) return folder || '-'
    if (subjects.length === 1) return subjects[0]!
    if (subjects.length === 2) return t('history.subjects.two', { first: subjects[0]!, second: subjects[1]! })
    return t('history.subjects.many', { first: subjects[0]!, count: subjects.length - 1 })
}

const Entry = memo(function Entry({ entry, top, open, locale, busy }: { entry: RunSummary; top: number; open: boolean; locale: Locale; busy: boolean }) {
    const { t } = locale
    const connected = useApp(state => state.workspace.connected)
    const { run } = useRun(entry.id, counts(entry).done > 0)
    const title = entryTitle(entry)
    const removals = entryRemovals(entry)
    const status = entryStatus(entry)
    const block = restoreBlock(entry, connected, true)
    const resumable = canResume(entry) && !entry.dismissed
    const subject = subjectText(run ? librarySubjects(run) : [], entryFolder(entry), locale)
    const Chevron = open ? ChevronDown : ChevronRight
    return <div className={`timeline-entry ${open ? 'open' : ''}`} style={{ transform: `translateY(${top}px)`, height: rowHeight }} onContextMenu={event => openContextMenu(event, [
        ...(resumable ? [{ id: 'resume', label: t('history.resume'), icon: ListRestart, disabled: busy || !connected, reason: t('history.restore.disconnected'),
            run: () => void actions.openRecovery('resume', entry.id, 'history') }] : []),
        ...(block !== 'undone' && block !== 'nothing' && !resumable ? [{ id: 'restore', label: t('history.restore.short'), icon: RotateCcw, disabled: busy || block !== null,
            reason: block ? t(`history.restore.${block}`) : '', run: () => void actions.openRecovery('restore', entry.id, 'history') }] : []),
    ])}>
        <button type="button" className="timeline-toggle" data-roving aria-expanded={open} onClick={() => actions.selectHistory(open ? null : entry.id)}>
            <Chevron size={16} strokeWidth={1.5} aria-hidden="true" />
            <span className="timeline-day meta nums">{locale.day(entry.date)}</span>
            <span className="timeline-copy">
                <strong className="truncate">{subject}</strong>
                <span className="meta truncate">{entry.mode ? `${t(entry.mode === 'movies' ? 'mode.movies' : 'mode.series')} · ` : ''}{t(title.key, title.params)}{removals ? ` · ${t(removals.key, removals.params)}` : ''}</span>
            </span>
            {status !== 'finished' && <Badge tone={statusTone[status]}>{t(`history.status.${status}`)}</Badge>}
        </button>
        <span className="timeline-action">
            {resumable ? <Button size="sm" icon={ListRestart} disabled={busy || !connected} title={!connected ? t('history.restore.disconnected') : undefined}
                onClick={() => void actions.openRecovery('resume', entry.id, 'history')}>{t('history.resume')}</Button>
                : block !== 'undone' && block !== 'nothing' && <span className="reveal"><Button size="sm" variant="ghost" icon={RotateCcw} disabled={busy || block !== null}
                    title={block ? t(`history.restore.${block}`) : undefined} aria-label={`${t('history.restore.short')} · ${subject}`}
                    onClick={() => void actions.openRecovery('restore', entry.id, 'history')}>{t('history.restore.short')}</Button></span>}
        </span>
    </div>
})

function Detail({ entry, entries, top, locale, busy, onMeasure }: {
    entry: RunSummary; entries: readonly RunSummary[]; top: number; locale: Locale; busy: boolean; onMeasure: (id: string, height: number) => void
}) {
    const { t } = locale
    const node = useRef<HTMLElement>(null)
    useLayoutEffect(() => {
        const element = node.current
        if (!element) return
        const report = () => onMeasure(entry.id, Math.ceil(element.getBoundingClientRect().height))
        const observer = new ResizeObserver(report)
        observer.observe(element)
        report()
        return () => observer.disconnect()
    }, [entry.id, onMeasure])
    const root = useApp(state => analysedFolder(state.workspace))
    const { run, failure } = useRun(entry.id, counts(entry).total > 0)
    const separator = separatorFor(root)
    const resumable = canResume(entry) && !entry.dismissed
    const block = restoreBlock(entry, true, true)
    // Older runs carry only their folder: it was both their destination and their only source.
    const destination = entry.location?.destination ?? entry.destination ?? entry.location?.folder ?? null
    const sources = entry.location?.sources ?? entry.sources ?? (entry.location?.folder ? [{ path: entry.location.folder, kind: 'folder' as const }] : [])
    return <section className="timeline-detail" ref={node} style={{ transform: `translateY(${top}px)` }} aria-label={t('history.sheet')}>
        <dl className="facts">
            <dt>{t('history.sheet.when')}</dt><dd>{locale.date(entry.date)}</dd>
            {entry.mode && <><dt>{t('history.sheet.mode')}</dt><dd>{t(entry.mode === 'movies' ? 'mode.movies' : 'mode.series')}</dd></>}
            <dt>{t('history.sheet.destination')}</dt><dd className="filename">{destination ? <span title={destination}>{lastSegment(destination) || destination}</span> : <span className="dash">-</span>}
                {entry.location && <span className="meta"> · {entry.location.connection ? `${entry.location.connection.username}@${entry.location.connection.host}` : t('history.where.local')}</span>}</dd>
            <dt>{t('history.sheet.sources')}</dt><dd className="filename source-names">{sources.length ? <>
                {sources.slice(0, 3).map((source, index) => <span key={source.path} title={source.path}>{index > 0 ? ', ' : ''}{lastSegment(source.path) || source.path}</span>)}
                {sources.length > 3 && <span className="meta" title={sources.slice(3).map(source => source.path).join('\n')}> {t('common.andMore', { count: sources.length - 3 })}</span>}
            </> : <span className="dash">-</span>}</dd>
            <Related label={t('history.sheet.undoes')} id={entry.undoes} entries={entries} text={date => t('history.sheet.undoes.run', { date })} locale={locale} />
            <Related label={t('history.sheet.resumedBy')} id={entry.resumedBy} entries={entries} text={date => t('history.sheet.resumedBy.run', { date })} locale={locale} />
            {entry.blockedBy && <><dt>{t('history.sheet.blocked')}</dt><dd className="filename">{displayPath(entry.blockedBy.source, separator)} ({locale.issue(entry.blockedBy.reason)})</dd></>}
        </dl>
        {entry.error && !entry.blockedBy && <p className="meta">{locale.error(entry.error)}</p>}
        {block === 'deletions' || block === 'disconnected' ? <p className="meta">{t(`history.restore.${block}`)}</p> : null}
        {counts(entry).skipped > 0 && <p className="meta">{t('result.skipped', { count: counts(entry).skipped })}</p>}
        {failure !== null && <Alert message={locale.error(failure)} dismissLabel={t('common.dismiss')} />}
        {counts(entry).total > 0 && (run ? <RunOperations run={run} locale={locale} separator={separator} height={detailTable} /> : failure === null && <SkeletonRows rows={4} columns={2} />)}
        {resumable && supports('dismissRun') && <div className="button-row">
            <Button size="sm" variant="ghost" icon={CheckCheck} disabled={busy} onClick={() => void actions.dismissRun(entry.id)}>{t('history.dismiss')}</Button>
        </div>}
    </section>
}

/** A link to the run this entry restores or that finished it, when it is still in the history. */
function Related({ label, id, entries, text, locale }: { label: string; id: string | undefined; entries: readonly RunSummary[]; text: (date: string) => string; locale: Locale }) {
    if (!id) return null
    const other = entries.find(entry => entry.id === id)
    return <>
        <dt>{label}</dt>
        <dd>{other ? <button type="button" className="link-button" onClick={() => actions.selectHistory(other.id)}>{text(locale.date(other.date))}</button> : <span className="dash">-</span>}</dd>
    </>
}
