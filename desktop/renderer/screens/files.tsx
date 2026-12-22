import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, Clapperboard, Eye, EyeOff, FileQuestion, Film, FolderOpen, Play, RefreshCw, RotateCcw, RotateCw, Tv, X } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import type { GroupChoice, MediaRow, SeriesDetails } from '../../shared/model.ts'
import { choiceForRow } from '../../domain/episode-match.ts'
import { parseFilename } from '../../domain/filename.ts'
import type { Locale } from '../i18n/index.ts'
import { attentionOrder, attentionRanks, filterRows, isIgnored, parseEpisodes, statusRank } from '../model/rows.ts'
import { displayPath, separatorFor } from '../model/paths.ts'
import { hiddenCount } from '../model/selection-range.ts'
import type { MatchState, Preview, RowStatus } from '../model/rows.ts'
import { activeCounter, computeCounters, counterFilter, counterIds, editTargets } from '../model/workbench.ts'
import type { CounterId } from '../model/workbench.ts'
import { usePreviews, useQuestions } from '../store/analysis.ts'
import * as actions from '../store/actions.ts'
import { useSlice } from '../store/hooks.ts'
import { useApp, useLocale } from '../store/locale.ts'
import { analysedFolder, app, progress } from '../store/state.ts'
import { useCommandHandler } from '../ui/commands.ts'
import { Alert, Badge, Button, Checkbox, ProgressBar, SkeletonRows, useEscape } from '../ui/primitives.tsx'
import type { Tone } from '../ui/primitives.tsx'
import { useShortcut } from '../ui/shortcuts.ts'
import { SortTop, ViewSwitch } from '../ui/trail.tsx'
import { Menu } from '../ui/overlays.tsx'
import { DataGrid, FilterChips, Highlight, NoMatch, TableCount, TableSearch } from '../ui/data-grid.tsx'
import type { GridColumn } from '../ui/data-grid.tsx'
import { AddMenu, MixedKindsLine } from './selection.tsx'

const RowSheet = lazy(() => import('./row-sheet.tsx'))

const rowHeight = 40

export const statusTone: Record<RowStatus, Tone> = {
    tmdb: 'success', review: 'warning', choice: 'warning', none: 'warning', ignored: 'neutral', pattern: 'warning', conflict: 'warning', type: 'warning', matching: 'neutral',
}

/** Below this width the panel floats over the table (app.css, .workbench) and only shows for a row the user opened. */
const narrowPanel = matchMedia('(max-width: 1180px)')
const watchNarrow = (notify: () => void) => { narrowPanel.addEventListener('change', notify); return () => narrowPanel.removeEventListener('change', notify) }

/**
 * The analysis as a workbench: every file in a table filled in as TMDB answers, the file in focus in a panel beside it,
 * counters that filter, and the next step always at the top right. This is the first validation: the button confirms
 * what the table shows, then the exact plan is prepared.
 */
export function Workbench() {
    const locale = useLocale()
    const { t } = locale
    const notice = useApp(state => state.notice)
    const matching = useApp(state => state.matching || state.detailing)
    const opened = useApp(state => state.sheet && state.focused !== null)
    const busy = useApp(state => state.busy)
    const planning = useApp(state => state.planStatus === 'building')
    const rows = useApp(state => state.rows)
    const choices = useApp(state => state.choices)
    const previews = usePreviews()
    const { queue } = useQuestions(previews, false)
    const counts = useMemo(() => computeCounters(rows, previews, choices), [rows, previews, choices])
    const floating = useSyncExternalStore(watchNarrow, () => narrowPanel.matches)
    const panel = !floating || opened
    const recognised = counts.matched + counts.conflict > 0
    const canValidate = recognised && !matching && !busy && !planning
    const validate = () => void actions.validatePattern()
    useShortcut({ key: 'Enter', ctrl: true }, validate, canValidate)
    useCommandHandler('sort.validate', validate, canValidate)
    // Esc closes the floating panel first, then stops the lookup.
    useEscape(matching && !(floating && opened), actions.cancelMatching)
    const reason = matching ? t('workbench.wait') : counts.ignored === counts.total ? t('files.validate.allIgnored') : recognised ? undefined : t('workbench.none')
    return <div className="page page-files">
        <h1 className="visually-hidden">{t('files.table')}</h1>
        <SortTop>
            <AddMenu busy={busy} locale={locale} />
            <Button size="sm" variant="ghost" icon={RefreshCw} className="compact-action" keys="F5" title={`${t('workbench.again')} (F5)`} disabled={busy} onClick={actions.analyseAgain}><span className="button-text">{t('workbench.again')}</span></Button>
            <Button size="sm" variant="ghost" icon={RotateCcw} className="compact-action" title={t('workbench.reset')} disabled={busy} onClick={actions.clearItems}><span className="button-text">{t('workbench.reset')}</span></Button>
            <Button variant="primary" icon={busy || planning ? RotateCw : CheckCircle2} className={busy || planning ? 'busy' : ''} disabled={!canValidate}
                {...(canValidate || !reason ? { keys: t('keys.primary') } : { title: reason })} onClick={validate}>{t('files.validate')}</Button>
        </SortTop>
        {notice !== null && notice !== undefined && <Alert message={locale.error(notice)} dismiss={actions.dismissNotice} dismissLabel={t('common.dismiss')}
            tone={String(notice).includes('429') ? 'warning' : 'danger'} />}
        <Counters counts={counts} locale={locale} />
        {matching ? <Lookup locale={locale} /> : queue.open > 0 && <p className="notice-line workbench-line" role="status" data-testid="to-settle">
            <AlertTriangle size={16} strokeWidth={1.5} aria-hidden="true" /><span>{t('workbench.open', { count: queue.open })}</span>
            <Button size="sm" onClick={actions.answerQuestions}>{t('workbench.resolve')}</Button></p>}
        <MixedKindsLine />
        <div className={`workbench ${panel ? 'with-sheet' : ''}`}>
            <FilesTable previews={previews} />
            {panel && <Suspense fallback={<aside className="sheet"><SkeletonRows rows={6} columns={1} /></aside>}><RowSheet previews={previews} docked={!floating} /></Suspense>}
        </div>
        <Unreadable />
    </div>
}

/** What the analysis holds. A figure shows its files; the figure on, or Total, shows them all again. */
function Counters({ counts, locale }: { counts: Record<CounterId, number>; locale: Locale }) {
    const { t } = locale
    const active = useApp(state => activeCounter(state.filter))
    return <div className="counters" role="group" aria-label={t('counter.label')}>
        {counterIds.map(id => <button key={id} type="button" aria-pressed={active === id} data-counter={id}
            className={`counter ${counts[id] ? id === 'review' || id === 'conflict' ? 'attention' : '' : 'none'}`}
            onClick={() => actions.setFilter(counterFilter(active === id ? 'total' : id))}>
            <span className="counter-label">{t(`counter.${id}`)}</span>
            <span className="counter-value" {...(id === 'total' ? { 'data-testid': 'files-total' } : {})}>{locale.number(counts[id])}</span>
        </button>)}
    </div>
}

/** TMDB is answering while the table is already usable: one line, with the way to stop. */
function Lookup({ locale }: { locale: Locale }) {
    const { t } = locale
    const value = useSlice(progress, state => state.match)
    const seconds = useCountdown(value?.retryAt)
    const label = t('files.matching')
    return <div className="workbench-line">
        <span className="meta nums">{label} {value ? t('files.matching.count', { done: value.done, total: value.total }) : ''}</span>
        <ProgressBar label={label} {...(value ? { value: value.done, max: Math.max(1, value.total) } : {})} />
        {seconds > 0 && <span className="meta">{t('files.matching.wait', { seconds })}</span>}
        <Button size="sm" variant="ghost" onClick={actions.cancelMatching} keys="Esc">{t('files.matching.stop')}</Button>
    </div>
}

export function useCountdown(until: number | undefined) {
    const [now, setNow] = useState(Date.now())
    useEffect(() => {
        if (!until) return
        setNow(Date.now())
        const timer = setInterval(() => setNow(Date.now()), 1000)
        return () => clearInterval(timer)
    }, [until])
    return until && until > now ? Math.ceil((until - now) / 1000) : 0
}

export function Unreadable() {
    const { t } = useLocale()
    const warnings = useApp(state => state.scan?.warnings)
    const [open, setOpen] = useState(false)
    if (!warnings?.length) return null
    return <details className="disclosure" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
        <summary><ChevronRight size={16} strokeWidth={1.5} aria-hidden="true" className="disclosure-chevron" />{t('files.unreadable', { count: warnings.length })}</summary>
        {open && <ul className="path-list">{warnings.slice(0, 500).map(item => <li key={item} className="mono">{item}</li>)}</ul>}
    </details>
}

// Files as a table

interface ColumnInput {
    previews: Map<string, Preview>
    choices: ReadonlyMap<string, GroupChoice>
    details: ReadonlyMap<string, SeriesDetails>
    matches: ReadonlyMap<string, MatchState>
    locale: Locale
    header: React.ReactNode
    checked: ReadonlySet<string>
    onCheck: (path: string, value: boolean) => void
}

/** Edits a cell: the row alone, or every checked file when it is one of them, said in a toast. */
function change(row: MediaRow, patch: Partial<MediaRow>, t: Locale['t']): true {
    const { rows, checked } = app.get()
    const targets = editTargets(rows, checked, row.path)
    actions.updateRows(new Map(targets.map(path => [path, patch])))
    if (targets.length > 1) actions.toast(t('bulk.applied', { count: targets.length }), 'neutral')
    return true
}

const nameOf = (row: MediaRow) => row.path.split('/').at(-1) ?? row.path

/**
 * Current name, new name, then what the new name is made of, each part editable in place, and the status last. When the
 * table is narrow the parts give way first: the new name already says them all.
 */
function fileColumns({ previews, choices, details, matches, locale, header, checked, onCheck }: ColumnInput): GridColumn<MediaRow>[] {
    const { t } = locale
    const preview = (row: MediaRow) => previews.get(row.path)!
    const edit = (column: string, row: MediaRow) => `${column} · ${nameOf(row)}`
    const seriesTitle = (row: MediaRow) => preview(row).candidate?.title || row.title
    const episodeTitle = (row: MediaRow) => preview(row).episodes.map(episode => episode.title).filter(Boolean).join(' · ') || row.episodeTitle
    const orderName = (row: MediaRow) => {
        const choice = choiceForRow(choices, row)
        if (choice?.identity.kind !== 'series') return ''
        return choice.episodeGroup ? details.get(choice.group)?.groups.find(group => group.id === choice.episodeGroup)?.name ?? '' : t('sheet.order.default')
    }
    const confidence = (row: MediaRow) => matches.get(row.group)?.confidence ?? null
    const dash = <span className="dash">-</span>
    const number = /^\d{0,4}$/u
    return [
        { id: 'check', label: t('files.selectAll'), width: 40, fixed: true, className: 'check', header,
            cell: row => <Checkbox tabIndex={-1} aria-label={t('files.selectRow', { name: nameOf(row) })} checked={checked.has(row.path)}
                disabled={isIgnored(row) && !checked.has(row.path)} onMouseDown={event => event.preventDefault()}
                onClick={event => { if (event.shiftKey || event.ctrlKey || event.metaKey) event.preventDefault() }}
                onChange={event => onCheck(row.path, event.target.checked)} /> },
        { id: 'original', label: t('files.column.original'), width: 170, min: 140, flex: true, className: 'filename name', sort: nameOf,
            // A double click on the name plays the video, to check what the file really is.
            cell: row => <button type="button" className="row-open" tabIndex={-1} onDoubleClick={event => { event.stopPropagation(); actions.playVideo(row.path) }}>
                <Highlight text={nameOf(row)} /></button> },
        { id: 'proposed', label: t('files.column.proposed'), width: 300, min: 160, sort: row => preview(row).proposed || null, className: 'filename strong proposed',
            cell: row => <InlineCell label={edit(t('files.column.proposed'), row)} display={preview(row).proposed} value={preview(row).proposed} apply={value => {
                if (!value.trim() || /[/\\]/u.test(value)) return false
                const parsed = parseFilename(value)
                if (!parsed.title) return false
                actions.updateRow(row.path, { title: parsed.title, kind: parsed.kind, season: parsed.season, episodes: parsed.episodes, year: parsed.year,
                    episodeTitle: parsed.episodeTitle, absolute: parsed.absolute, airDate: parsed.airDate, manualEpisode: 0 })
                return true
            }} /> },
        { id: 'series', label: t('files.column.series'), width: 150, min: 100, priority: 8, sort: row => seriesTitle(row) || null,
            cell: (row, first) => <InlineCell label={edit(t('files.column.series'), row)} display={seriesTitle(row)} value={row.title} className={first ? 'block-title' : 'block-rest'}
                apply={value => !!value.trim() && change(row, { title: value.trim() }, t)} /> },
        { id: 'season', label: t('files.column.season'), width: 72, numeric: true, priority: 6, sort: row => preview(row).episodes[0]?.season ?? row.season,
            cell: row => <InlineCell label={edit(t('files.column.season'), row)} display={(preview(row).episodes[0]?.season ?? row.season)?.toString() ?? ''} value={row.season?.toString() ?? ''}
                apply={value => number.test(value.trim()) && change(row, { season: value.trim() ? Number(value) : null, airDate: null, manualEpisode: 0 }, t)} /> },
        { id: 'episode', label: t('files.column.episode'), width: 88, numeric: true, priority: 9, sort: row => preview(row).episodes[0]?.number ?? row.episodes[0] ?? null,
            cell: row => {
                const item = preview(row)
                const numbers = item.episodes.length ? item.episodes.map(episode => episode.number) : row.episodes
                // The same number on several files is never what someone wants: this one stays with its row.
                return <InlineCell label={edit(t('files.column.episode'), row)} display={numbers.join(', ') || row.airDate || ''} value={row.episodes.join(', ')} apply={value => {
                    const episodes = parseEpisodes(value)
                    if (episodes === null) return false
                    actions.updateRow(row.path, { episodes, absolute: null, airDate: null, manualEpisode: 0 })
                    return true
                }} />
            } },
        { id: 'title', label: t('files.column.title'), width: 180, min: 100, priority: 4, sort: row => episodeTitle(row) || null, has: row => !!episodeTitle(row),
            cell: row => <InlineCell label={edit(t('files.column.title'), row)} display={episodeTitle(row)} value={row.episodeTitle}
                apply={value => { actions.updateRow(row.path, { episodeTitle: value.trim() }); return true }} /> },
        { id: 'year', label: t('files.column.year'), width: 72, numeric: true, priority: 3, sort: row => preview(row).candidate?.year ?? row.year,
            has: row => (preview(row).candidate?.year ?? row.year) !== null,
            cell: row => <InlineCell label={edit(t('files.column.year'), row)} display={(preview(row).candidate?.year ?? row.year)?.toString() ?? ''} value={row.year?.toString() ?? ''}
                apply={value => number.test(value.trim()) && change(row, { year: value.trim() ? Number(value) : null }, t)} /> },
        { id: 'kind', label: t('files.column.kind'), width: 108, priority: 7, sort: row => t(`kind.${row.kind}`),
            cell: row => <select className="cell-select" aria-label={edit(t('files.column.kind'), row)} tabIndex={-1} value={row.kind}
                onChange={event => change(row, { kind: event.target.value as MediaRow['kind'] }, t)}>
                {(['series', 'movie', 'unknown', 'extra'] as const).map(kind => <option key={kind} value={kind}>{t(`kind.${kind}`)}</option>)}
            </select> },
        { id: 'order', label: t('files.column.order'), width: 120, priority: 2, className: 'meta', sort: row => orderName(row) || null, has: row => !!orderName(row),
            cell: row => orderName(row) ? <span className="truncate">{orderName(row)}</span> : dash },
        { id: 'extension', label: t('files.column.extension'), width: 64, priority: 1, className: 'meta', sort: row => row.extension.toLowerCase(), cell: row => row.extension.replace('.', '').toLowerCase() || dash },
        { id: 'confidence', label: t('files.column.confidence'), width: 72, numeric: true, priority: 0, className: 'meta', sort: confidence, has: row => confidence(row) !== null,
            cell: row => { const value = confidence(row); return value === null ? dash : `${Math.round(value * 100)} %` } },
        { id: 'size', label: t('files.column.size'), width: 88, numeric: true, priority: 0, className: 'meta', sort: row => row.size, has: row => row.size > 0,
            cell: row => row.size > 0 ? locale.bytes(row.size) : dash },
        { id: 'folder', label: t('files.column.folder'), width: 240, visible: false, priority: 0, sort: row => row.path.split('/').slice(0, -1).join('/') || null,
            has: row => row.path.includes('/'), cell: row => <span className="meta truncate-start" dir="rtl"><bdi><Highlight text={row.path.split('/').slice(0, -1).join('/')} /></bdi></span> },
        { id: 'status', label: t('files.column.status'), width: 124, sort: row => statusRank(preview(row).status),
            cell: row => {
                const item = preview(row)
                return <>
                    <Badge tone={statusTone[item.status]}>{t(`files.status.${item.status}`)}</Badge>
                    {item.alerts.length > 0 && <span className="alert-badge" title={item.alerts.map(locale.warning).join('\n')}
                        aria-label={t('files.warnings', { count: item.alerts.length })}>
                        <AlertTriangle size={14} strokeWidth={1.5} aria-hidden="true" />{item.alerts.length}
                    </span>}
                </>
            } },
    ]
}

function FilesTable({ previews }: { previews: Map<string, Preview> }) {
    const locale = useLocale()
    const { t } = locale
    const rows = useApp(state => state.rows)
    const choices = useApp(state => state.choices)
    const details = useApp(state => state.details)
    const matches = useApp(state => state.matches)
    const filter = useApp(state => state.filter)
    const focused = useApp(state => state.focused)
    const checked = useApp(state => state.checked)
    const remote = useApp(state => state.workspace.kind === 'sftp')
    const [checkedOnly, setCheckedOnly] = useState(false)
    const separator = useApp(state => separatorFor(analysedFolder(state.workspace)))
    const filtered = useMemo(() => filterRows(rows, previews, choices, filter), [rows, previews, choices, filter])
    const displayed = useMemo(() => checkedOnly ? filtered.filter(row => checked.has(row.path)) : filtered, [filtered, checkedOnly, checked])
    const selectable = useMemo(() => displayed.filter(row => !isIgnored(row)), [displayed])
    const allChecked = selectable.length > 0 && selectable.every(row => checked.has(row.path))
    const groupTitle = filter.group ? rows.find(row => row.group === filter.group)?.title ?? '' : ''
    const groupIdentity = filter.group ? choices.get(filter.group)?.identity.title ?? groupTitle : ''
    const onCheck = useCallback((path: string, value: boolean) => {
        const next = new Set(app.get().checked)
        const row = app.get().rows.find(item => item.path === path)
        if (value && row && isIgnored(row)) return
        if (value) next.add(path)
        else next.delete(path)
        actions.setChecked(next)
    }, [])
    const someChecked = !allChecked && selectable.some(row => checked.has(row.path))
    const header = <Checkbox aria-label={t('files.selectAll')} disabled={!selectable.length} tabIndex={-1} onMouseDown={event => event.preventDefault()}
        checked={allChecked} indeterminate={someChecked} onChange={event => {
            const visible = new Set(selectable.map(row => row.path))
            actions.setChecked(new Set(event.target.checked ? [...checked, ...visible] : [...checked].filter(path => !visible.has(path))))
        }} />
    const columns = useMemo(() => fileColumns({ previews, choices, details, matches, locale, header, checked, onCheck }),
        [previews, choices, details, matches, locale, allChecked, selectable, checked, onCheck])
    const filtering = filter.query.trim() !== '' || filter.status !== 'all' || filter.kind !== 'all' || !!filter.group || checkedOnly
    // Titles with something to do first, by a snapshot taken once the lookup ends, so rows do not jump while TMDB answers
    // nor while a cell is edited. Work already started during the lookup keeps the order it was started in.
    const snapshot = useRef<{ files: string; ranks: Map<string, number> } | null>(null)
    const files = `${rows.length}\u0000${rows[0]?.path ?? ''}\u0000${rows.at(-1)?.path ?? ''}`
    if (snapshot.current?.files !== files) {
        const ranks = attentionRanks(rows, previews)
        if (ranks) snapshot.current = { files, ranks: checked.size || focused ? noRanks : ranks }
    }
    const ranks = snapshot.current?.files === files ? snapshot.current.ranks : noRanks
    const order = useCallback((list: readonly MediaRow[]) => attentionOrder(list, ranks), [ranks])
    const hidden = hiddenCount(checked, new Set(displayed.map(row => row.path)))
    return <section className="table-card" aria-label={t('files.table')}>
        <div className="toolbar">
            <ViewSwitch />
            {filtering && <TableCount shown={displayed.length} total={rows.length} testId="files-shown" />}
            {filter.group && <span className="filter-tag"><span title={groupIdentity || undefined}>{groupIdentity || '-'}</span>
                <button type="button" aria-label={t('files.group.clear', { title: groupIdentity })} title={t('files.group.clear', { title: groupIdentity })}
                    onClick={() => actions.setFilter({ group: null })}><X size={14} strokeWidth={1.5} aria-hidden="true" /></button></span>}
            <FilterChips chips={[{ id: 'checked', label: t('files.chip.checked'), count: checked.size }]} active={new Set(checkedOnly ? ['checked'] : [])}
                toggle={() => setCheckedOnly(value => !value)} label={t('table.filters')} />
            <span className="spacer" />
            <TableSearch value={filter.query} onChange={query => actions.setFilter({ query })} label={t('files.search')} placeholder={t('files.search')} />
        </div>
        {checked.size > 0 && <BulkBar locale={locale} hidden={hidden} />}
        <DataGrid id="workbench" label={t('files.table')} className="files-list" rows={displayed} rowKey={rowPath} columns={columns} rowHeight={rowHeight}
            query={filter.query} defaultOrder={order} blockOf={rowGroup} focused={focused} onFocusRow={actions.focusRow}
            selected={checked} onSelect={actions.setChecked} selectable={row => !isIgnored(row) || checked.has(row.path)}
            onRowClick={row => actions.focusRow(row.path, true)} onActivate={row => actions.focusRow(row.path, true)}
            onDelete={list => { const paths = list.filter(row => !row.ignored).map(row => row.path); if (paths.length) actions.updateRows(new Map(paths.map(path => [path, { ignored: true }]))) }}
            typeAhead={nameOf} copyPath={row => row.path} rowTitle={row => displayPath(row.path, separator)}
            rowClass={row => `${isIgnored(row) ? 'muted-row' : ''} ${row.path === focused ? 'current' : ''}`}
            contextItems={list => [
                ...(list.length === 1 ? [
                    { id: 'play', label: t('sheet.play'), icon: Play, run: () => actions.playVideo(list[0]!.path) },
                    { id: 'reveal', label: t('sheet.reveal'), icon: FolderOpen, disabled: remote, reason: t('sheet.localOnly'), run: () => actions.revealFile(list[0]!.path) },
                ] : []),
                ...(list.some(row => choiceForRow(choices, row)) ? [{ id: 'reset-match', label: t('row.reset'), icon: RotateCcw, run: () => actions.clearMatches(list) }] : []),
                ...(list.some(row => !row.ignored) ? [{ id: 'ignore', label: t('bulk.ignore'), icon: EyeOff, keys: locale.language === 'fr' ? 'Suppr' : 'Delete',
                    run: () => actions.updateRows(new Map(list.filter(row => !row.ignored).map(row => [row.path, { ignored: true }]))) }] : []),
                ...(list.some(row => row.ignored) ? [{ id: 'include', label: t('bulk.include'), icon: Eye,
                    run: () => actions.updateRows(new Map(list.filter(row => row.ignored).map(row => [row.path, { ignored: false }]))) }] : []),
            ]}
            empty={<NoMatch query={filtering ? filter.query : ''} clear={() => { setCheckedOnly(false); actions.clearFilter() }} />} />
    </section>
}

const rowGroup = (row: MediaRow) => row.group
const rowPath = (row: MediaRow) => row.path
const kindIcon: Record<MediaRow['kind'], LucideIcon> = { series: Tv, movie: Film, unknown: FileQuestion, extra: Clapperboard }
const noRanks = new Map<string, number>()

/** Double-click or F2 edits a cell in place; Escape cancels and Enter commits. */
function InlineCell({ label, display, value, apply, className = '' }: {
    label: string; display: string; value: string; apply: (text: string) => boolean; className?: string
}) {
    const [editing, setEditing] = useState(false)
    const [text, setText] = useState(value)
    const [invalid, setInvalid] = useState(false)
    const start = () => { setText(value); setInvalid(false); setEditing(true) }
    return <>
        {editing ? <input autoFocus className="cell-input" aria-label={label} aria-invalid={invalid} value={text}
            onFocus={event => event.currentTarget.select()} onClick={event => event.stopPropagation()}
            onChange={event => { setText(event.target.value); setInvalid(false) }}
            onBlur={() => { if (text !== value) apply(text); setEditing(false) }}
            onKeyDown={event => {
                event.stopPropagation()
                if (event.key === 'Escape') { event.preventDefault(); setEditing(false) }
                if (event.key === 'Enter') {
                    if (text !== value && !apply(text)) { setInvalid(true); return }
                    setEditing(false)
                }
            }} />
            : <span className={`inline-value ${className}`} aria-label={label} title={display} onDoubleClick={event => { event.stopPropagation(); start() }}
                tabIndex={-1} onKeyDown={event => { if (event.key === 'F2') { event.preventDefault(); event.stopPropagation(); start() } }}>
                {display ? <Highlight text={display} /> : <span className="dash">-</span>}
            </span>}
    </>
}

function BulkBar({ locale, hidden }: { locale: Locale; hidden: number }) {
    const { t } = locale
    const checked = useApp(state => state.checked)
    const rows = useApp(state => state.rows)
    const [title, setTitle] = useState('')
    const [season, setSeason] = useState('')
    const selected = useMemo(() => rows.filter(row => checked.has(row.path)), [rows, checked])
    const anyIgnored = selected.some(row => row.ignored)
    const anyIncluded = selected.some(row => !row.ignored)
    const patchAll = (patch: Partial<MediaRow>) => actions.updateRows(new Map([...checked].map(path => [path, patch])))
    return <div className="toolbar bulk" role="toolbar" aria-label={t('bulk.label')}>
        <strong className="bulk-count">{t('bulk.selected', { count: checked.size })}</strong>
        {hidden > 0 && <span className="meta">{t('bulk.hidden', { count: hidden })}</span>}
        <form className="bulk-field" onSubmit={event => { event.preventDefault(); if (title.trim()) { patchAll({ title: title.trim() }); setTitle('') } }}>
            <input aria-label={t('bulk.title')} placeholder={t('bulk.title')} value={title} onChange={event => setTitle(event.target.value)} />
            <Button size="sm" type="submit" disabled={!title.trim()}>{t('bulk.title.apply')}</Button>
        </form>
        <form className="bulk-field" onSubmit={event => { event.preventDefault(); if (/^\d{1,4}$/u.test(season)) { patchAll({ season: Number(season), airDate: null, manualEpisode: 0 }); setSeason('') } }}>
            <input aria-label={t('bulk.season')} placeholder={t('bulk.season')} inputMode="numeric" className="narrow" value={season} onChange={event => setSeason(event.target.value)} />
            <Button size="sm" type="submit" disabled={!/^\d{1,4}$/u.test(season)}>{t('bulk.season.apply')}</Button>
        </form>
        <Menu label={t('bulk.kind.keep')} items={(['series', 'movie', 'unknown', 'extra'] as const).map(kind => ({
            id: kind, label: t(`kind.${kind}`), icon: kindIcon[kind], run: () => patchAll({ kind }),
        }))} trigger={({ open, toggle, ref }) => <Button size="sm" ref={ref} aria-haspopup="menu" aria-expanded={open} onClick={toggle}>
            {t('bulk.kind.keep')}<ChevronDown size={14} strokeWidth={1.5} aria-hidden="true" className="button-chevron" /></Button>} />
        {anyIncluded && <Button size="sm" icon={EyeOff} onClick={() => patchAll({ ignored: true })}>{t('bulk.ignore')}</Button>}
        {anyIgnored && <Button size="sm" icon={Eye} onClick={() => patchAll({ ignored: false })}>{t('bulk.include')}</Button>}
        <Button size="sm" variant="ghost" icon={X} className="bulk-close" aria-label={t('bulk.clear')} title={`${t('bulk.clear')} (Esc)`} onClick={() => actions.setChecked(new Set())} />
    </div>
}

