import { lazy, Suspense, useCallback, useMemo, useRef, useState } from 'react'
import { AlertTriangle, ChevronDown, ChevronRight, Clapperboard, Eye, EyeOff, FileQuestion, Film, RefreshCw, Tv, X } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import type { MediaRow } from '../../shared/model.ts'
import { parseFilename } from '../../domain/filename.ts'
import type { Locale } from '../i18n/index.ts'
import { attentionOrder, attentionRanks, computePreviews, filterRows, isIgnored, needsReview, parseEpisodes, statusRank } from '../model/rows.ts'
import { displayPath, separatorFor } from '../model/paths.ts'
import { hiddenCount } from '../model/selection-range.ts'
import type { KindFilter, Preview, RowStatus, StatusFilter } from '../model/rows.ts'
import * as actions from '../store/actions.ts'
import { useApp, useLocale } from '../store/locale.ts'
import { analysedFolder, app } from '../store/state.ts'
import { Alert, Badge, Button, Checkbox, PageHeader, QuietSelect, SkeletonRows, useEscape } from '../ui/primitives.tsx'
import type { Tone } from '../ui/primitives.tsx'
import { useShortcut } from '../ui/shortcuts.ts'
import { Menu } from '../ui/overlays.tsx'
import { DataGrid, FilterChips, Highlight, NoMatch, TableCount, TableSearch } from '../ui/data-grid.tsx'
import type { FilterChip, GridColumn } from '../ui/data-grid.tsx'

const RowSheet = lazy(() => import('./row-sheet.tsx'))

const rowHeight = 40

export const statusTone: Record<RowStatus, Tone> = {
    tmdb: 'success', review: 'warning', choice: 'warning', none: 'warning', ignored: 'neutral', pattern: 'warning', conflict: 'warning', type: 'warning', matching: 'neutral',
}

/** Rows, choices, details and matches combined once per change, shared by the cards, the table and the sheet. */
export function usePreviews() {
    const rows = useApp(state => state.rows)
    const choices = useApp(state => state.choices)
    const details = useApp(state => state.details)
    const matches = useApp(state => state.matches)
    return useMemo(() => computePreviews(rows, choices, details, matches), [rows, choices, details, matches])
}

/** Every file of the analysis in a table, one level below the assistant. Edits here feed the same answers. */
export function FilesDetail() {
    const locale = useLocale()
    const { t } = locale
    const notice = useApp(state => state.notice)
    const sheet = useApp(state => state.sheet && state.focused !== null)
    const status = useApp(state => state.scanStatus)
    const inputSelected = useApp(state => state.workspace.inputSelected)
    const busy = useApp(state => state.busy)
    const previews = usePreviews()
    const back = () => actions.setView('groups')
    useShortcut({ key: 'ArrowLeft', alt: true }, back)
    // Esc goes back, unless the file sheet is open: Esc closes it first.
    useEscape(!sheet, back)
    return <div className="page page-files">
        <PageHeader title={t('detail.title')} back={{ label: t('detail.back'), onClick: back }} actions={<>
            <Button variant="ghost" size="sm" icon={RefreshCw} keys="F5" disabled={!inputSelected || status === 'scanning' || busy}
                onClick={() => void actions.startScan()}>{t('files.analyseAgain')}</Button>
        </>} />
        {notice !== null && notice !== undefined && <Alert message={locale.error(notice)} dismiss={actions.dismissNotice} dismissLabel={t('common.dismiss')}
            tone={String(notice).includes('429') ? 'warning' : 'danger'} />}
        {status === 'scanning' ? <SkeletonRows rows={8} columns={7} /> : <div className={`workbench ${sheet ? 'with-sheet' : ''}`}>
            <FilesTable previews={previews} />
            {sheet && <Suspense fallback={<aside className="sheet"><SkeletonRows rows={6} columns={1} /></aside>}><RowSheet previews={previews} /></Suspense>}
        </div>}
        <Unreadable />
    </div>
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

type FileChip = 'review' | 'ignored' | 'checked'

/**
 * The columns a check of the analysis needs, in reading order: the file as it is (with its folder, which tells two
 * same names apart), what Episort made of it, the name it will get, what it was recognised as, its size. Season,
 * episode, year and folder stay in the column chooser: "Recognised as" already says them.
 */
function fileColumns(previews: Map<string, Preview>, locale: Locale, header: React.ReactNode,
    onCheck: (path: string, value: boolean) => void, checked: ReadonlySet<string>, twins: ReadonlySet<string>): GridColumn<MediaRow>[] {
    const { t } = locale
    const preview = (row: MediaRow) => previews.get(row.path)!
    const name = (row: MediaRow) => row.path.split('/').at(-1) ?? row.path
    const patch = (row: MediaRow, change: Partial<MediaRow>) => { actions.updateRow(row.path, change); return true }
    const edit = (column: string, row: MediaRow) => `${column} · ${name(row)}`
    return [
        { id: 'check', label: t('files.selectAll'), width: 40, fixed: true, className: 'check', header,
            cell: row => <Checkbox tabIndex={-1} aria-label={t('files.selectRow', { name: name(row) })} checked={checked.has(row.path)}
                disabled={isIgnored(row) && !checked.has(row.path)} onMouseDown={event => event.preventDefault()}
                onClick={event => { if (event.shiftKey || event.ctrlKey || event.metaKey) event.preventDefault() }}
                onChange={event => onCheck(row.path, event.target.checked)} /> },
        { id: 'file', label: t('files.column.file'), width: 220, min: 140, flex: true, className: 'filename name', sort: name,
            cell: row => {
                // The folder only where it tells two files of the same name apart.
                const folder = twins.has(name(row)) ? row.path.split('/').slice(0, -1).at(-1) : undefined
                return <><button type="button" className="row-open" tabIndex={-1}><Highlight text={name(row)} /></button>
                    {folder && <span className="row-folder"><Highlight text={folder} /></span>}</>
            } },
        { id: 'status', label: t('files.column.status'), width: 132, sort: row => statusRank(preview(row).status),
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
        { id: 'proposed', label: t('files.column.proposed'), width: 300, min: 160, sort: row => preview(row).proposed || null, className: 'filename strong',
            cell: row => <InlineCell label={edit(t('files.column.proposed'), row)} display={preview(row).proposed} value={preview(row).proposed} apply={value => {
                if (!value.trim() || /[/\\]/u.test(value)) return false
                const parsed = parseFilename(value)
                return !!parsed.title && patch(row, { title: parsed.title, kind: parsed.kind, season: parsed.season, episodes: parsed.episodes, year: parsed.year,
                    episodeTitle: parsed.episodeTitle, absolute: parsed.absolute, airDate: parsed.airDate, manualEpisode: 0 })
            }} /> },
        { id: 'recognised', label: t('files.column.recognised'), width: 200, min: 120, priority: 2, sort: row => preview(row).candidate?.title || row.title || null,
            cell: row => <InlineCell label={edit(t('files.column.series'), row)} display={recognised(row, preview(row))} value={row.title}
                apply={value => patch(row, { title: value.trim() })} /> },
        { id: 'size', label: t('files.column.size'), width: 88, numeric: true, priority: 1, className: 'meta', sort: row => row.size, has: row => row.size > 0,
            cell: row => row.size > 0 ? locale.bytes(row.size) : <span className="dash">-</span> },
        { id: 'season', label: t('files.column.season'), width: 80, numeric: true, visible: false, priority: 0, sort: row => preview(row).episodes[0]?.season ?? row.season,
            cell: row => <InlineCell label={edit(t('files.column.season'), row)} display={(preview(row).episodes[0]?.season ?? row.season)?.toString() ?? ''} value={row.season?.toString() ?? ''}
                apply={value => /^\d{0,4}$/u.test(value.trim()) && patch(row, { season: value.trim() ? Number(value) : null, airDate: null, manualEpisode: 0 })} /> },
        { id: 'episode', label: t('files.column.episode'), width: 88, numeric: true, visible: false, priority: 0, sort: row => preview(row).episodes[0]?.number ?? row.episodes[0] ?? null,
            cell: row => {
                const item = preview(row)
                const numbers = item.episodes.length ? item.episodes.map(episode => episode.number) : row.episodes
                return <InlineCell label={edit(t('files.column.episode'), row)} display={numbers.join(', ') || row.airDate || ''} value={row.episodes.join(', ')} apply={value => {
                    const episodes = parseEpisodes(value)
                    return episodes !== null && patch(row, { episodes, absolute: null, airDate: null, manualEpisode: 0 })
                }} />
            } },
        { id: 'year', label: t('files.column.year'), width: 72, numeric: true, visible: false, priority: 0, sort: row => preview(row).candidate?.year ?? row.year,
            cell: row => <InlineCell label={edit(t('files.column.year'), row)} display={(preview(row).candidate?.year ?? row.year)?.toString() ?? ''} value={row.year?.toString() ?? ''}
                apply={value => /^\d{0,4}$/u.test(value.trim()) && patch(row, { year: value.trim() ? Number(value) : null })} /> },
        { id: 'folder', label: t('files.column.folder'), width: 240, visible: false, priority: 0, sort: row => row.path.split('/').slice(0, -1).join('/') || null,
            has: row => row.path.includes('/'), cell: row => <span className="meta truncate-start" dir="rtl"><bdi><Highlight text={row.path.split('/').slice(0, -1).join('/')} /></bdi></span> },
    ]
}

/** "Example Show (2020) · S01E02", "Film (2024)": what the file was recognised as, in one line. */
function recognised(row: MediaRow, preview: Preview): string {
    const title = preview.candidate?.title || row.title
    if (!title) return ''
    const year = preview.candidate?.year ?? row.year
    const season = preview.episodes[0]?.season ?? row.season
    const numbers = preview.episodes.length ? preview.episodes.map(item => item.number) : row.episodes
    const named = year ? `${title} (${year})` : title
    if (season === null || season === undefined || !numbers.length) return named
    const pad = (value: number) => String(value).padStart(2, '0')
    return `${named} · S${pad(season)}E${numbers.map(pad).join('-E')}`
}

function FilesTable({ previews }: { previews: Map<string, Preview> }) {
    const locale = useLocale()
    const { t } = locale
    const rows = useApp(state => state.rows)
    const choices = useApp(state => state.choices)
    const filter = useApp(state => state.filter)
    const focused = useApp(state => state.focused)
    const checked = useApp(state => state.checked)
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
        checked={allChecked} indeterminate={someChecked} onChange={event => actions.setChecked(event.target.checked
            ? new Set([...checked, ...selectable.map(row => row.path)])
            : new Set([...checked].filter(path => !selectable.some(row => row.path === path))))} />
    const twins = useMemo(() => {
        const seen = new Set<string>()
        const twice = new Set<string>()
        for (const row of rows) { const name = row.path.split('/').at(-1) ?? row.path; if (seen.has(name)) twice.add(name); else seen.add(name) }
        return twice
    }, [rows])
    const columns = useMemo(() => fileColumns(previews, locale, header, onCheck, checked, twins), [previews, locale, allChecked, selectable, checked, onCheck, twins])
    const counts = useMemo(() => {
        let review = 0, ignored = 0
        for (const row of rows) {
            const status = previews.get(row.path)?.status
            if (status === 'ignored') ignored++
            else if (status && needsReview(status)) review++
        }
        return { review, ignored }
    }, [rows, previews])
    const chips: FilterChip<FileChip>[] = [
        { id: 'review', label: t('files.filter.status.review'), count: counts.review },
        { id: 'ignored', label: t('files.filter.status.ignored'), count: counts.ignored },
        { id: 'checked', label: t('files.chip.checked'), count: checked.size },
    ]
    const active = new Set<FileChip>([...(filter.status === 'review' ? ['review' as const] : []), ...(filter.status === 'ignored' ? ['ignored' as const] : []),
        ...(checkedOnly ? ['checked' as const] : [])])
    const toggleChip = (chip: FileChip) => {
        if (chip === 'checked') setCheckedOnly(value => !value)
        else actions.setFilter({ status: filter.status === chip ? 'all' : chip })
    }
    const filtering = filter.query.trim() !== '' || filter.status !== 'all' || filter.kind !== 'all' || !!filter.group || checkedOnly
    // Problems first, by a snapshot of the statuses taken once the lookup ends: rows do not jump while TMDB answers
    // or while a cell is edited; a new analysis (other files) takes a new snapshot.
    const snapshot = useRef<{ files: string; ranks: Map<string, number> } | null>(null)
    const files = `${rows.length}\u0000${rows[0]?.path ?? ''}\u0000${rows.at(-1)?.path ?? ''}`
    if (snapshot.current?.files !== files) {
        const ranks = attentionRanks(rows, previews)
        if (ranks) snapshot.current = { files, ranks }
    }
    const ranks = snapshot.current?.files === files ? snapshot.current.ranks : noRanks
    const order = useCallback((list: readonly MediaRow[]) => attentionOrder(list, ranks), [ranks])
    const hidden = hiddenCount(checked, new Set(displayed.map(row => row.path)))
    return <section className="table-card" aria-label={t('files.table')}>
        <div className="toolbar">
            <TableCount shown={displayed.length} total={rows.length} />
            <FilterChips chips={chips} active={active} toggle={toggleChip} label={t('table.filters')} />
            {filter.group && <span className="filter-tag">{groupIdentity || '-'}
                <button type="button" aria-label={t('files.group.clear', { title: groupIdentity })} title={t('files.group.clear', { title: groupIdentity })}
                    onClick={() => actions.setFilter({ group: null })}><X size={14} strokeWidth={1.5} aria-hidden="true" /></button></span>}
            <QuietSelect<KindFilter> label={t('files.filter.kind')} value={filter.kind} onChange={kind => actions.setFilter({ kind })} options={[
                { value: 'all', label: t('files.filter.kind.all') }, { value: 'series', label: t('kind.series') },
                { value: 'movie', label: t('kind.movie') }, { value: 'unknown', label: t('kind.unknown') },
            ]} />
            <QuietSelect<StatusFilter> label={t('files.filter.status')} value={filter.status} onChange={status => actions.setFilter({ status })} options={[
                { value: 'all', label: t('files.filter.status.all') }, { value: 'review', label: t('files.filter.status.review') },
                { value: 'matched', label: t('files.filter.status.matched') }, { value: 'warnings', label: t('files.filter.status.warnings') },
                { value: 'conflict', label: t('files.filter.status.conflict') }, { value: 'ignored', label: t('files.filter.status.ignored') },
            ]} />
            <span className="spacer" />
            <TableSearch value={filter.query} onChange={query => actions.setFilter({ query })} label={t('files.search')} placeholder={t('files.search')} />
        </div>
        {checked.size > 0 && <BulkBar locale={locale} hidden={hidden} />}
        <DataGrid id="files" label={t('files.table')} className="files-list" rows={displayed} rowKey={rowPath} columns={columns} rowHeight={rowHeight}
            query={filter.query} defaultOrder={order} focused={focused} onFocusRow={actions.focusRow}
            selected={checked} onSelect={actions.setChecked} selectable={row => !isIgnored(row) || checked.has(row.path)}
            onRowClick={row => actions.focusRow(row.path, true)} onActivate={row => actions.focusRow(row.path, true)}
            onDelete={list => { const paths = list.filter(row => !row.ignored).map(row => row.path); if (paths.length) actions.updateRows(new Map(paths.map(path => [path, { ignored: true }]))) }}
            typeAhead={row => row.path.split('/').at(-1) ?? row.path} copyPath={row => row.path} rowTitle={row => displayPath(row.path, separator)}
            rowClass={row => `${isIgnored(row) ? 'muted-row' : ''} ${row.path === focused ? 'current' : ''}`}
            contextItems={list => [
                ...(list.some(row => !row.ignored) ? [{ id: 'ignore', label: t('bulk.ignore'), icon: EyeOff, keys: locale.language === 'fr' ? 'Suppr' : 'Delete',
                    run: () => actions.updateRows(new Map(list.filter(row => !row.ignored).map(row => [row.path, { ignored: true }]))) }] : []),
                ...(list.some(row => row.ignored) ? [{ id: 'include', label: t('bulk.include'), icon: Eye,
                    run: () => actions.updateRows(new Map(list.filter(row => row.ignored).map(row => [row.path, { ignored: false }]))) }] : []),
            ]}
            empty={<NoMatch query={filtering ? filter.query : ''} clear={() => { setCheckedOnly(false); actions.clearFilter() }} />} />
    </section>
}

const rowPath = (row: MediaRow) => row.path
const kindIcon: Record<MediaRow['kind'], LucideIcon> = { series: Tv, movie: Film, unknown: FileQuestion, extra: Clapperboard }
const noRanks = new Map<string, number>()

/** Double-click or F2 edits a cell in place; Escape cancels and Enter commits. */
function InlineCell({ label, display, value, apply, numeric = false, strong = false, filename = false }: {
    label: string; display: string; value: string; apply: (text: string) => boolean; numeric?: boolean; strong?: boolean; filename?: boolean
}) {
    const [editing, setEditing] = useState(false)
    const [text, setText] = useState(value)
    const [invalid, setInvalid] = useState(false)
    const start = () => { setText(value); setInvalid(false); setEditing(true) }
    void numeric; void strong; void filename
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
            : <span className="inline-value" aria-label={label} title={display} onDoubleClick={event => { event.stopPropagation(); start() }}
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

