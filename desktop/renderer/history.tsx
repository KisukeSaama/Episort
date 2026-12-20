import { useMemo, useState } from 'react'
import type { RunEntry } from '../shared/model.ts'
import { Button, Empty, VirtualRows } from './components.tsx'
import { errorMessage } from './i18n.ts'
import type { Localize, Translate } from './i18n.ts'
import { ResizableHeader, useTableWidths } from './table-columns.tsx'

const filters = ['all', 'successful', 'warnings', 'conflicts', 'failed', 'ignored'] as const
const columnWidths = [140, 175, 140, 120, 160, 170, 100, 130]
type Filter = typeof filters[number]
function status(entry: RunEntry): Filter {
    switch (entry.category) {
        case 'success': return 'successful'
        case 'warning': return 'warnings'
        case 'conflict': return 'conflicts'
        case 'failed': return 'failed'
        case 'ignored': return 'ignored'
    }
    if (entry.status === 'failed') return entry.error === 'FILE_CONFLICT' ? 'conflicts' : 'failed'
    if (entry.status === 'running' || Number(entry.metrics?.warnings ?? 0) > 0) return 'warnings'
    return 'successful'
}

function summary(entry: RunEntry, t: Translate, l: Localize): string {
    if (entry.summary === 'SCAN_COMPLETED') return t('history.event.scanCompleted')
    if (entry.summary === 'SCAN_FAILED') return t('history.event.scanFailed')
    if (entry.summary) return entry.summary
    if (entry.status === 'undone') return t('history.event.rollbackCompleted')
    if (entry.status === 'running') return l('Interrupted', 'Interrompu')
    return t(entry.status === 'failed' ? 'history.event.executionFailed' : 'history.event.executionCompleted')
}

function workspaceLabel(entry: RunEntry): string {
    try {
        const scope: unknown = JSON.parse(entry.workspace)
        if (Array.isArray(scope) && typeof scope[1] === 'string') return scope[1]
    } catch { /* Java events carry the workspace as text. */ }
    return entry.workspace
}

export function HistoryTable({ entries, initialSelected, connected, busy, language, l, t, clear, restore, resume }: {
    entries: RunEntry[]; initialSelected: string | null; connected: boolean; busy: boolean; language: 'en' | 'fr'; l: Localize; t: Translate
    clear: () => void; restore: (id: string) => void; resume: (id: string) => void
}) {
    const table = useTableWidths('history', columnWidths)
    const [query, setQuery] = useState('')
    const [filter, setFilter] = useState<Filter>('all')
    const [selected, setSelected] = useState(initialSelected)
    const stats = useMemo(() => {
        const counters: Record<Filter, number> = { all: entries.length, successful: 0, warnings: 0, conflicts: 0, failed: 0, ignored: 0 }
        for (const entry of entries) counters[status(entry)]++
        return counters
    }, [entries])
    const visible = useMemo(() => {
        const search = query.trim().toLowerCase()
        return entries.filter(entry => (filter === 'all' || status(entry) === filter) && (!search
            || [summary(entry, t, l), entry.date, entry.subject, ...Object.values(entry.metrics ?? {})].some(item => item?.toLowerCase().includes(search))
            || entry.operations.some(item => (item.source + ' ' + item.destination).toLowerCase().includes(search))))
    }, [entries, query, filter, t, l])
    const current = visible.find(item => item.id === selected)
    const canRestore = current && connected && current.status !== 'undone' && (current.completed.length || current.pending)
        && !current.operations.some(item => item.action === 'trash' || item.action === 'delete')
    const columns = ['history.column.timestamp', 'history.column.source', 'history.column.eventType', 'scan.column.tmdb',
        'scan.column.destination', 'scan.column.proposed', 'history.column.status', 'history.column.result']
    return <>
        <div className="scan-heading"><h1 className="section-heading">{t('history.heading')}</h1>
            <input type="search" aria-label={t('history.searchPlaceholder')} placeholder={t('history.searchPlaceholder')}
                value={query} onChange={event => setQuery(event.target.value)} />
        </div>
        <p className="banner">{t('history.banner')}</p>
        <div className="metrics scan-metrics">{([['all', 'total'], ['successful', 'success'], ['warnings', 'warning'],
            ['conflicts', 'conflict'], ['failed', 'failed']] as const).map(([key, label]) =>
            <div className="card" key={key}><small>{t('history.metric.' + label)}</small><strong>{stats[key]}</strong></div>)}</div>
        <div className="toolbar">
            {filters.map(item => <button key={item} type="button" className="chip" aria-pressed={filter === item} onClick={() => setFilter(item)}>{t('history.filter.' + item)}</button>)}
            <Button disabled={busy || !entries.length} onClick={clear}>{t('history.clear.button')}</Button>
        </div>
        <div className="split scan-browser">
            <div className="widget table-frame horizontal-scan" style={table.style} role="table" aria-label={t('history.heading')}>
                <div className="table-grid table-header caption" role="row">
                    {columns.map((column, index) => {
                        const label = t(column)
                        return <ResizableHeader key={column} label={label} resizeLabel={l(`Resize ${label}`, `Redimensionner ${label}`)}
                            width={table.widths[index]!} defaultWidth={columnWidths[index]!}
                            resize={(width, save) => table.resize(index, width, save)} />
                    })}
                </div>
                {!visible.length && <Empty title={entries.length ? l('No matching runs', 'Aucune opération correspondante') : t('history.empty.title')}
                    {...(!entries.length ? { hint: t('history.empty.hint') } : {})} />}
                {!!visible.length && <VirtualRows rows={visible} itemKey={entry => entry.id} label={t('history.heading')} render={(entry, offset) => {
                    const item = entry.operations.length === 1 ? entry.operations[0] : undefined
                    const metrics = entry.metrics ?? {}
                    const operation = t('history.filter.' + status(entry))
                    return <div className="table-grid table-row positioned" role="row" aria-selected={entry.id === selected}
                        style={{ top: offset }} onClick={() => setSelected(entry.id)}>
                        <span className="table-cell mono" role="cell">{new Date(entry.date).toLocaleString(language)}</span>
                        <span className="table-cell mono" role="cell">{entry.subject ?? item?.source ?? '—'}</span>
                        <span className="table-cell" role="cell"><button type="button" onClick={() => setSelected(entry.id)}>{summary(entry, t, l)}</button></span>
                        <span className="table-cell" role="cell">{metrics.tmdbMatch ?? metrics.tmdb_match ?? '—'}</span>
                        <span className="table-cell mono" role="cell">{metrics.destination ?? item?.destination ?? '—'}</span>
                        <span className="table-cell mono" role="cell">{metrics.proposedFilename ?? item?.destination.split('/').at(-1) ?? '—'}</span>
                        <span className="table-cell" role="cell">{operation}</span>
                        <span className="table-cell" role="cell">{metrics.confidence ?? (entry.operations.length ? `${entry.completed.length} / ${entry.operations.length}` : (metrics.files ?? '—'))}</span>
                    </div>
                }} />}
            </div>
            <aside className="widget detail-panel">
                {current ? <>
                    <h2>{summary(current, t, l)}</h2>
                    <p className="mono">{workspaceLabel(current)}</p>
                    {current.error && <p className="error">{errorMessage(current.error, l)}</p>}
                    {Object.entries(current.metrics ?? {}).map(([key, value]) => <p className="muted" key={key}>{key} · {value}</p>)}
                    {!!current.operations.length && <details><summary>{t('plan.dialog.title')}</summary>{current.operations.map(operation =>
                        <p key={operation.source} className="mono">{operation.source} → {operation.destination || '—'}</p>)}</details>}
                    {!!current.operations.length && ['failed', 'running'].includes(current.status) && <Button disabled={busy || !connected}
                        onClick={() => resume(current.id)}>{l('Review and resume', 'Vérifier et reprendre')}</Button>}
                </> : <Empty title={t('history.detail.empty.title')} hint={t('history.detail.empty.hint')} />}
                <Button disabled={busy || !canRestore} onClick={() => { if (current) restore(current.id) }}>{t('history.rollback.button')}</Button>
            </aside>
        </div>
    </>
}
