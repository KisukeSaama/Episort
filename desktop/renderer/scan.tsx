import { useDeferredValue, useEffect, useMemo, useState } from 'react'
import type { ReleaseTag } from '../domain/release-tags.ts'
import type { GroupChoice, MediaRow, ScanResult } from '../shared/model.ts'
import { Button, Empty, Field, VirtualRows, bytes } from './components.tsx'
import type { Localize, Translate } from './i18n.ts'
import { errorMessage } from './i18n.ts'

const api = window.episort

function kindLabel(kind: MediaRow['kind'], t: Translate): string {
    return t(`scan.media.type.${kind === 'extra' ? 'ignored' : kind}`)
}

function fileName(path: string): string { return path.split('/').at(-1) ?? path }

export function ScanTable({ scan, rows, selected, select, update, choices, remote, l, t }: {
    scan: ScanResult | null; rows: MediaRow[]; selected: string | null; select: (path: string | null) => void
    update: (path: string, patch: Partial<MediaRow>) => void; choices: Map<string, GroupChoice>; remote: boolean; l: Localize; t: Translate
}) {
    const [query, setQuery] = useState('')
    const [filter, setFilter] = useState<MediaRow['kind'] | 'all' | 'ignored' | 'alerts'>('all')
    const deferredQuery = useDeferredValue(query)
    const metrics = useMemo(() => {
        const stats = { series: 0, movie: 0, unknown: 0, ignored: 0, warnings: 0 }
        for (const row of rows) {
            if (row.ignored) stats.ignored++
            else if (row.kind !== 'extra') stats[row.kind]++
            if (row.warnings.length) stats.warnings++
        }
        return stats
    }, [rows])
    const displayed = useMemo(() => {
        const query = deferredQuery.trim().toLowerCase()
        return rows.filter(row => (filter === 'all' || (filter === 'ignored' ? row.ignored
            : filter === 'alerts' ? row.warnings.length : row.kind === filter && !row.ignored))
            && (!query || row.path.toLowerCase().includes(query) || row.title.toLowerCase().includes(query)))
    }, [rows, deferredQuery, filter])
    const row = selected ? rows.find(item => item.path === selected) : undefined
    const columns = ['original', 'group', 'season', 'episode', 'type']
    return <>
        <div className="metrics">
            {[['total', rows.length], ['series', metrics.series], ['movies', metrics.movie], ['unknown', metrics.unknown],
                ['ignored', metrics.ignored], ['toProcess', rows.length - metrics.ignored], ['warnings', metrics.warnings]].map(([key, count]) =>
                <div className="card" key={key}><small>{t(`scan.metric.${key}`)}</small><strong className="mono">{scan ? count : '—'}</strong></div>)}
        </div>
        <div className="toolbar">
            <input type="search" aria-label={t('scan.searchPlaceholder')} placeholder={t('scan.searchPlaceholder')}
                value={query} onChange={event => setQuery(event.target.value)} />
            {(['all', 'series', 'movie', 'unknown', 'ignored', 'alerts'] as const).map(item =>
                <button type="button" className="chip" key={item} aria-pressed={filter === item} onClick={() => setFilter(item)}>{
                    t(item === 'ignored' || item === 'alerts' ? 'scan.statusFilter.' + item : 'scan.filter.' + (item === 'movie' ? 'movies' : item))
                }</button>)}
        </div>
        <div className={row ? 'split' : ''}>
            <div className="widget table-frame">
                <div className="table-grid table-header caption">{columns.map(column => <span key={column}>{t('scan.column.' + column)}</span>)}</div>
                {!scan && <Empty title={t('scan.empty.title')} hint={t('scan.empty.hint')} />}
                {scan && !displayed.length && <Empty title={l('No matching files', 'Aucun fichier correspondant')} />}
                {!!displayed.length && <VirtualRows rows={displayed} itemKey={item => item.path} label={l('Scan results', 'Résultats de l’analyse')} render={(item, offset) =>
                    <button className="table-grid table-row positioned" aria-pressed={selected === item.path}
                        style={{ top: offset }} onClick={() => select(item.path)} title={item.path}>
                        <span className="mono">{fileName(item.path)}</span><span>{item.title || '—'}</span><span>{item.season ?? '—'}</span>
                        <span>{item.episodes.join(', ') || item.airDate || '—'}</span><span>{item.ignored ? t('scan.media.type.ignored') : kindLabel(item.kind, t)}</span>
                    </button>} />}
            </div>
            {row && <RowDetail key={row.path} row={row} match={choices.get(row.group)} update={patch => update(row.path, patch)}
                close={() => select(null)} remote={remote} l={l} t={t} />}
        </div>
        {!!scan?.warnings.length && <details className="widget">
            <summary>{l('Unreadable files and folders', 'Fichiers et dossiers illisibles')} ({scan.warnings.length})</summary>
            {scan.warnings.map(value => <p key={value} className="mono">{value}</p>)}
        </details>}
    </>
}

function RowDetail({ row, match, update, close, remote, l, t }: {
    row: MediaRow; match: GroupChoice | undefined; update: (patch: Partial<MediaRow>) => void; close: () => void; remote: boolean; l: Localize; t: Translate
}) {
    const [error, setError] = useState<unknown>(null)
    const [episodes, setEpisodes] = useState<{ id: number; label: string }[]>([])
    const [episodeInput, setEpisodeInput] = useState(row.episodes.join(', '))
    const [tags, setTags] = useState<ReleaseTag[]>([])
    useEffect(() => {
        let current = true
        void api.fileTags(row.path).then(result => { if (current) setTags(result) }).catch(setError)
        return () => { current = false }
    }, [row.path])
    return <aside className="widget detail-panel" aria-label={l('File details', 'Détails du fichier')}>
        <h2>{l('File details', 'Détails du fichier')}</h2>
        <p className="mono">{row.path}</p><p className="muted">{bytes(row.size)} · {row.label || '—'} · {Math.round(row.confidence * 100)}%</p>
        {!!tags.length && <p className="muted">{tags.map(tag => tag.raw).join(' · ')}</p>}
        <div className="actions">
            <Button onClick={close}>{l('Close', 'Fermer')}</Button>
            <Button disabled={remote} onClick={() => void api.reveal(row.path).catch(setError)}>{t('scan.context.openFolder')}</Button>
        </div>
        <Field label={t('scan.column.group')}><input value={row.title} onChange={event => update({ title: event.target.value })} /></Field>
        <Field label={t('scan.column.type')}><select value={row.kind} onChange={event => update({ kind: event.target.value as MediaRow['kind'] })}>
            {(['series', 'movie', 'unknown', 'extra'] as const).map(kind => <option key={kind} value={kind}>{kindLabel(kind, t)}</option>)}
        </select></Field>
        <div className="field-row">
            <Field label={t('scan.column.season')}><input type="number" min={0} max={999} value={row.season ?? ''} onChange={event =>
                update({ season: event.target.value === '' ? null : Number(event.target.value) })} /></Field>
            <Field label={t('scan.column.episode')}><input value={episodeInput} onChange={event => {
                const value = event.target.value
                setEpisodeInput(value)
                if (/^\s*(?:\d{1,4}(?:\s*[, ]\s*\d{1,4})*)?\s*$/u.test(value)) {
                    update({ episodes: value.trim().split(/[,\s]+/u).filter(Boolean).map(Number), absolute: null, airDate: null })
                }
            }} /></Field>
        </div>
        <Field label={t('scan.column.title')}><input value={row.episodeTitle} onChange={event => update({ episodeTitle: event.target.value })} /></Field>
        <Field label={t('scan.column.year')}><input type="number" min={0} max={9999} value={row.year ?? ''} onChange={event =>
            update({ year: event.target.value ? Number(event.target.value) : null })} /></Field>
        <label><input type="checkbox" checked={row.ignored} onChange={event => update({ ignored: event.target.checked })} /> {t('scan.context.ignore')}</label>
        <Button disabled={!match || match.identity.kind !== 'series'} onClick={() => {
            if (!match) return
            void api.details(match.identity, match.order, match.episodeGroup).then(result => setEpisodes(result.episodes.map(episode => ({
                id: episode.id, label: `S${episode.season}E${episode.number} · ${episode.title}`,
            })))).catch(setError)
        }}>{l('Choose TMDB episode', 'Choisir un épisode TMDB')}</Button>
        {!!episodes.length && <Field label={t('scan.column.episode')}><select value={row.manualEpisode ?? 0}
            onChange={event => update({ manualEpisode: Number(event.target.value) })}>
            <option value={0}>{l('Detected episode', 'Épisode détecté')}</option>
            {episodes.map(episode => <option key={episode.id} value={episode.id}>{episode.label}</option>)}
        </select></Field>}
        {row.warnings.map(warning => <p key={warning} className="muted">{errorMessage(warning, l)}</p>)}
        {error !== null && <p className="error">{errorMessage(error, l)}</p>}
    </aside>
}
