import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { ReleaseTag } from '../domain/release-tags.ts'
import type { Candidate, Episode, GroupChoice, MediaRow, ScanMatch, ScanResult, SeriesDetails } from '../shared/model.ts'
import { choiceForRow, indexEpisodes, matchEpisodes, nameDestination } from '../domain/episode-match.ts'
import { parseFilename } from '../domain/filename.ts'
import { Button, Empty, Field, Modal, VirtualRows, bytes } from './components.tsx'
import { CandidatePicker } from './review.tsx'
import type { Localize, Translate } from './i18n.ts'
import { errorMessage } from './i18n.ts'
import { ResizableHeader, useTableWidths } from './table-columns.tsx'

const api = window.episort

const columns = ['original', '→', 'proposed', 'group', 'series', 'season', 'episode', 'title', 'year', 'extension', 'type', 'order', 'confidence', 'status']
const columnWidths = [46, 260, 38, 250, 145, 170, 70, 78, 180, 70, 56, 86, 104, 78, 106]

function kindLabel(kind: MediaRow['kind'], t: Translate): string {
    return t(`scan.media.type.${kind === 'extra' ? 'ignored' : kind}`)
}

function fileName(path: string): string { return path.split('/').at(-1) ?? path }

type RowStatus = 'ok' | 'tmdb' | 'review' | 'ignored' | 'pattern' | 'conflict' | 'type'
const ignored = (row: MediaRow) => row.ignored || row.kind === 'extra'
const controlLabel = (label: string, row: MediaRow) => `${label} · ${fileName(row.path)}`
const toProcess = (status: RowStatus) => status !== 'ignored' && status !== 'tmdb' && status !== 'ok'

function orderText(season: number | null, episodes: number[]): string {
    const pad = (value: number) => value.toString().padStart(2, '0')
    return season === null || !episodes.length ? '' : `S${pad(season)}${episodes.map(episode => 'E' + pad(episode)).join('-')}`
}

function draftName(row: MediaRow): string {
    if (!row.title || row.kind === 'unknown' || row.kind === 'extra') return ''
    const episodes = row.season === null ? [] : row.episodes.map(number => ({ season: row.season!, number, title: row.episodeTitle }))
    if (row.kind === 'series' && !episodes.length) return ''
    return fileName(nameDestination({ title: row.title, kind: row.kind, year: row.year }, episodes, row.extension))
}

function InlineCell({ label, display, value, apply }: {
    label: string; display: string; value: string; apply: (text: string) => boolean
}) {
    const [editing, setEditing] = useState(false)
    const [text, setText] = useState(value)
    const [invalid, setInvalid] = useState(false)
    const start = () => { setText(value); setInvalid(false); setEditing(true) }
    return <span className="table-cell" role="cell">
        {editing ? <input autoFocus className="field-inline" aria-label={label} aria-invalid={invalid} value={text}
            onFocus={event => event.currentTarget.select()} onClick={event => event.stopPropagation()}
            onChange={event => { setText(event.target.value); setInvalid(false) }} onBlur={() => {
                if (text !== value) apply(text)
                setEditing(false)
            }} onKeyDown={event => {
                if (event.key === 'Escape') { event.stopPropagation(); setEditing(false) }
                if (event.key === 'Enter' && text !== value && !apply(text)) { setInvalid(true); return }
                if (event.key === 'Enter') setEditing(false)
            }} /> : <button type="button" aria-label={label} title={display} onDoubleClick={start} onKeyDown={event => {
                if (event.key === 'Enter' || event.key === 'F2') { event.preventDefault(); start() }
            }}>{display || '—'}</button>}
    </span>
}

export function ScanTable({ scan, rows, selected, select, update, choices, details, selectMatch, clearMatch, workflow, remote, l, t }: {
    scan: ScanResult | null; rows: MediaRow[]; selected: string | null; select: (path: string | null) => void
    update: (path: string, patch: Partial<MediaRow>) => void; choices: Map<string, GroupChoice>
    details: Map<string, SeriesDetails>
    selectMatch: (choice: GroupChoice, details: SeriesDetails, paths?: string[], assignments?: Map<string, number>) => void
    clearMatch: (row: MediaRow) => void
    workflow: ReactNode; remote: boolean; l: Localize; t: Translate
}) {
    const table = useTableWidths('scan', columnWidths)
    const [query, setQuery] = useState('')
    const [filter, setFilter] = useState<MediaRow['kind'] | 'all'>('all')
    const [statusFilter, setStatusFilter] = useState('all')
    const [checked, setChecked] = useState(new Set<string>())
    const [sequence, setSequence] = useState<Episode[] | null>(null)
    const [pendingMatch, setPendingMatch] = useState<{ choice: GroupChoice; details: SeriesDetails } | null>(null)
    const anchor = useRef<string | null>(null)
    const deferredQuery = useDeferredValue(query)
    const batch = useMemo(() => new Map(scan?.matches?.map(entry => [entry.group, entry])), [scan])
    const previews = useMemo(() => {
        const indexes = new Map([...new Set(details.values())].map(detail => [detail, indexEpisodes(detail.episodes)]))
        const duplicateCounts = new Map<string, number>()
        const result = new Map<string, { proposed: string; status: RowStatus; candidate: Candidate | null | undefined; episodes: Episode[]; destination: string; alert: boolean }>(rows.map(row => {
            const choice = choiceForRow(choices, row)
            const detail = choice && details.get(choice.group)
            const index = detail && indexes.get(detail)
            const mark = batch.get(row.group)
            const candidate = choice?.identity ?? mark?.candidate
            const episodes = choice && index && choice.identity.kind === 'series' ? matchEpisodes(row, choice, index) : []
            const resolved = choice && (choice.identity.kind === 'movie' || episodes.length > 0) ? choice.identity : null
            const destination = resolved && !ignored(row) ? nameDestination(resolved, episodes, row.extension).toLowerCase() : ''
            if (destination) duplicateCounts.set(destination, (duplicateCounts.get(destination) ?? 0) + 1)
            const proposed = resolved ? fileName(nameDestination(resolved, episodes, row.extension)) : draftName(row)
            const status: RowStatus = ignored(row) ? 'ignored' : resolved ? 'tmdb' : choice ? 'pattern'
                : row.kind === 'unknown' ? 'type' : !proposed ? 'pattern' : candidate || mark?.error || row.confidence < .6 ? 'review' : 'ok'
            const alert = status !== 'ignored' && (status === 'pattern' || status === 'type'
                || (!resolved && !!mark?.error && !mark.error.startsWith('TMDB_HTTP_429'))
                || row.warnings.some(warning => warning !== 'NO_EPISODE_TITLE'))
            return [row.path, { proposed, status, candidate, episodes, destination, alert }] as const
        }))
        for (const preview of result.values()) {
            if ((duplicateCounts.get(preview.destination) ?? 0) > 1) preview.status = 'conflict'
        }
        return result
    }, [rows, choices, details, batch])
    const metrics = useMemo(() => {
        const stats = { series: 0, movie: 0, unknown: 0, ignored: 0, warnings: 0, conflicts: 0, toProcess: 0 }
        for (const row of rows) {
            const preview = previews.get(row.path)!
            const kind = choiceForRow(choices, row)?.identity.kind ?? row.kind
            if (preview.status === 'ignored') stats.ignored++
            else if (kind !== 'extra') stats[kind]++
            if (preview.alert) stats.warnings++
            if (preview.status === 'conflict') stats.conflicts++
            if (toProcess(preview.status)) stats.toProcess++
        }
        return stats
    }, [rows, choices, previews])
    const displayed = useMemo(() => {
        const query = deferredQuery.trim().toLowerCase()
        return rows.filter(row => {
            const preview = previews.get(row.path)!
            const status = preview.status
            const matchesStatus = statusFilter === 'all' || statusFilter === status || (statusFilter === 'conflicts' && status === 'conflict')
                || (statusFilter === 'alerts' && preview.alert)
                || (statusFilter === 'toProcess' && toProcess(status))
            const kind = choiceForRow(choices, row)?.identity.kind ?? row.kind
            return (filter === 'all' || kind === filter && !ignored(row)) && matchesStatus
                && (!query || [row.path, row.title, row.episodeTitle, preview?.proposed, preview?.candidate?.title]
                    .some(value => value?.toLowerCase().includes(query)))
        })
    }, [rows, deferredQuery, filter, statusFilter, choices, previews])
    const row = selected ? rows.find(item => item.path === selected) : undefined
    const selectedMatch = row && choiceForRow(choices, row)
    const selectedDetails = selectedMatch && details.get(selectedMatch.group)
    const sequenceTargets = useMemo(() => checked.size > 0 ? rows.filter(item =>
        checked.has(item.path) && !ignored(item)) : [], [checked, rows])
    const sequenceGroupTargets = sequenceTargets.filter(item => item.group === row?.group)
    function assignSequence(targets: MediaRow[], episodes: Episode[]) {
        if (!selectedMatch || !selectedDetails) return
        selectMatch(selectedMatch, selectedDetails, targets.map(target => target.path),
            new Map(targets.map((target, index) => [target.path, episodes[index]!.id])))
        setSequence(null)
    }
    function applyMatch(choice: GroupChoice, details: SeriesDetails) {
        if (sequenceGroupTargets.length < sequenceTargets.length) setPendingMatch({ choice, details })
        else selectMatch(choice, details, sequenceTargets.length ? sequenceTargets.map(target => target.path) : undefined)
    }
    const visibleSelectable = displayed.filter(item => !ignored(item))
    function check(path: string, value: boolean, range: boolean) {
        const previous = displayed.findIndex(item => item.path === anchor.current)
        const next = displayed.findIndex(item => item.path === path)
        const paths = range && previous >= 0 && next >= 0 ? displayed.slice(Math.min(previous, next), Math.max(previous, next) + 1) : displayed.filter(item => item.path === path)
        anchor.current = path
        setChecked(current => {
            const result = new Set(current)
            for (const item of paths) {
                if (ignored(item)) continue
                if (value) result.add(item.path)
                else result.delete(item.path)
            }
            return result
        })
    }
    return <>
        <div className="scan-heading"><h1 className="section-heading">{t('scan.heading')}</h1>
            <input type="search" aria-label={t('scan.searchPlaceholder')} placeholder={t('scan.searchPlaceholder')}
                value={query} onChange={event => setQuery(event.target.value)} />
        </div>
        {workflow}
        <div className="metrics scan-metrics">
            {[['total', rows.length], ['series', metrics.series], ['movies', metrics.movie], ['unknown', metrics.unknown],
                ['ignored', metrics.ignored], ['toProcess', metrics.toProcess], ['conflicts', metrics.conflicts], ['warnings', metrics.warnings]].map(([key, count]) =>
                <div className="card" key={key}><small>{t(`scan.metric.${key}`)}</small><strong className="mono">{scan ? count : '—'}</strong></div>)}
        </div>
        <div className="scan-filters"><div className="toolbar">
            {(['all', 'movie', 'series', 'unknown'] as const).map(item =>
                <button type="button" className="chip" key={item} aria-pressed={filter === item} onClick={() => setFilter(item)}>{
                    t('scan.filter.' + (item === 'movie' ? 'movies' : item))
                }</button>)}
        </div><div className="toolbar">
            {['all', 'toProcess', 'ok', 'tmdb', 'conflicts', 'ignored', 'alerts'].map(id =>
                <button type="button" className="chip" key={id} aria-pressed={statusFilter === id} onClick={() => setStatusFilter(id)}>{t(`scan.statusFilter.${id}`)}</button>)}
        </div></div>
        <div className="split scan-browser">
            <div className="widget table-frame horizontal-scan" style={table.style} role="table" aria-label={l('Scan results', 'Résultats de l’analyse')}>
                <div className="table-grid table-header caption" role="row">
                    <span className="selection-cell" role="columnheader"><input type="checkbox" aria-label={l('Select all visible rows', 'Sélectionner toutes les lignes visibles')}
                        disabled={!visibleSelectable.length} checked={visibleSelectable.length > 0 && visibleSelectable.every(item => checked.has(item.path))} onChange={event => {
                            const value = event.target.checked
                            setChecked(current => {
                                const result = new Set(current)
                                for (const item of visibleSelectable) {
                                    if (value) result.add(item.path)
                                    else result.delete(item.path)
                                }
                                return result
                            })
                        }} /></span>
                    {columns.map((column, index) => {
                        if (column === '→') return <span className="table-arrow" role="columnheader" key={column}>{column}</span>
                        const label = t('scan.column.' + column)
                        return <ResizableHeader key={column} label={label} resizeLabel={l(`Resize ${label}`, `Redimensionner ${label}`)}
                            width={table.widths[index + 1]!} defaultWidth={columnWidths[index + 1]!}
                            resize={(width, save) => table.resize(index + 1, width, save)} />
                    })}
                </div>
                {!scan && <Empty title={t('scan.empty.title')} hint={t('scan.empty.hint')} />}
                {scan && !displayed.length && <Empty title={rows.length
                    ? l('No matching files', 'Aucun fichier correspondant')
                    : l('No files remain in this scan', 'Aucun fichier restant dans cette analyse')} />}
                {!!displayed.length && <VirtualRows rows={displayed} itemKey={item => item.path} label={l('Scan results', 'Résultats de l’analyse')} render={(item, offset, index) => {
                    const preview = previews.get(item.path)!
                    const chosen = choiceForRow(choices, item)
                    const mark = batch.get(item.group)
                    const season = preview.episodes[0]?.season ?? item.season
                    const numbers = preview.episodes.length ? preview.episodes.map(entry => entry.number) : item.episodes
                    const episode = numbers.join(', ') || item.airDate || ''
                    const patch = (change: Partial<MediaRow>) => { update(item.path, change); return true }
                    const label = (id: string) => controlLabel(t('scan.column.' + id), item)
                    const order = orderText(season, numbers) || item.airDate || (item.absolute ? String(item.absolute) : '')
                    return <div className="table-grid table-row positioned" role="row" aria-selected={selected === item.path}
                        style={{ top: offset }} onClick={() => select(item.path)} title={item.path}>
                        <span className="selection-cell" role="cell"><input type="checkbox" aria-label={controlLabel(t('scan.column.selection'), item)}
                            checked={checked.has(item.path)} disabled={ignored(item)} onChange={event => check(item.path, event.target.checked,
                                event.nativeEvent instanceof MouseEvent && event.nativeEvent.shiftKey)} /></span>
                        <span className="table-cell mono" role="cell"><button type="button" onClick={() => select(item.path)}>{fileName(item.path)}</button></span>
                        <span className="table-cell table-arrow muted" role="cell">→</span>
                        <InlineCell label={label('proposed')} display={preview.proposed} value={preview.proposed} apply={value => {
                            if (!value.trim() || /[/\\]/u.test(value)) return false
                            const parsed = parseFilename(value)
                            return !!parsed.title && patch({ title: parsed.title, kind: parsed.kind, season: parsed.season,
                                episodes: parsed.episodes, year: parsed.year, episodeTitle: parsed.episodeTitle,
                                absolute: parsed.absolute, airDate: parsed.airDate, manualEpisode: 0 })
                        }} />
                        <span className="table-cell" role="cell">{index === 0 || displayed[index - 1]?.group !== item.group ? (item.title || '—') : ''}</span>
                        <InlineCell label={label('series')} display={preview.candidate?.title || item.title} value={item.title}
                            apply={value => patch({ title: value.trim() })} />
                        <InlineCell label={label('season')} display={season?.toString() ?? ''} value={item.season?.toString() ?? ''}
                            apply={value => /^\d{0,4}$/u.test(value) && patch({ season: value ? Number(value) : null, airDate: null, manualEpisode: 0 })} />
                        <InlineCell label={label('episode')} display={episode} value={item.episodes.join(', ')}
                            apply={value => (!value || /^\d{1,4}(?:[, ]+\d{1,4})*$/u.test(value.trim())) && patch({
                                episodes: value.trim().split(/[, ]+/u).filter(Boolean).map(Number), absolute: null, airDate: null, manualEpisode: 0,
                            })} />
                        <InlineCell label={label('title')} display={preview.episodes.map(entry => entry.title).filter(Boolean).join(' + ') || item.episodeTitle}
                            value={item.episodeTitle} apply={value => patch({ episodeTitle: value })} />
                        <InlineCell label={label('year')} display={(preview.candidate?.year ?? item.year)?.toString() ?? ''} value={item.year?.toString() ?? ''}
                            apply={value => /^\d{0,4}$/u.test(value) && patch({ year: value ? Number(value) : null })} />
                        <span className="table-cell mono" role="cell">{item.extension}</span>
                        <span className="table-cell" role="cell">{ignored(item) ? t('scan.media.type.ignored') : kindLabel((chosen?.identity.kind ?? item.kind), t)}</span>
                        <InlineCell label={label('order')} display={order} value={orderText(item.season, item.episodes)} apply={value => {
                            const parsed = /^S(\d{1,4})E(\d{1,4})((?:-?E\d{1,4})*)$/iu.exec(value)
                            return !!parsed && patch({ season: Number(parsed[1]), episodes: [Number(parsed[2]),
                                ...[...(parsed[3] ?? '').matchAll(/E(\d{1,4})/giu)].map(item => Number(item[1]))],
                            absolute: null, airDate: null, manualEpisode: 0 })
                        }} />
                        <span className="table-cell mono" role="cell">{Math.round((mark?.confidence ?? item.confidence) * 100)} %</span>
                        <span className={`table-cell caption ${preview.status === 'ok' || preview.status === 'tmdb' ? 'success' : preview.status === 'conflict' ? 'error' : ''}`} role="cell">{t(`scan.row.status.${preview.status}`)}</span>
                    </div>
                }} />}
            </div>
            {row && <RowDetail key={row.path} row={row} match={selectedMatch} detail={selectedDetails} mark={batch.get(row.group)}
                proposed={previews.get(row.path)?.proposed ?? ''} update={patch => update(row.path, patch)}
                sequenceSize={sequenceTargets.length} sequenceMinimum={sequenceGroupTargets.length || sequenceTargets.length} applySequence={episodes => {
                    if (sequenceGroupTargets.length < sequenceTargets.length) setSequence(episodes)
                    else if (episodes.length >= sequenceTargets.length) assignSequence(sequenceTargets, episodes)
                }}
                groupSize={rows.filter(item => item.group === row.group && !ignored(item)).length}
                apply={applyMatch} clear={() => clearMatch(row)}
                close={() => select(null)} remote={remote} l={l} t={t} />}
            {!row && <aside className="widget detail-panel"><div className="empty-detail">
                <Empty title={t('tmdb.noFileSelected')} hint={l('Select a file to see its match and destination.', 'Sélectionnez un fichier pour voir sa correspondance et sa destination.')} />
            </div></aside>}
        </div>
        {row && (sequence || pendingMatch) && <Modal title={l('Checked files span several groups', 'Les fichiers cochés appartiennent à plusieurs groupes')}
            close={() => { setSequence(null); setPendingMatch(null) }}>
            <p>{sequence ? l(`Assign the episode sequence from ${row.title} to all checked files or only to those in its group.`,
                `Attribuer la suite d’épisodes de ${row.title} à tous les fichiers cochés ou uniquement à ceux de son groupe.`)
                : l('Apply this TMDB match and episode order to all checked files or limit the change to this group.',
                    'Appliquer cette correspondance TMDB et cet ordre à tous les fichiers cochés ou limiter la modification à ce groupe.')}</p>
            <div className="actions">
                <Button disabled={!!sequence && sequence.length < sequenceTargets.length} onClick={() => {
                    if (sequence) assignSequence(sequenceTargets, sequence)
                    else if (pendingMatch) selectMatch(pendingMatch.choice, pendingMatch.details, sequenceTargets.map(target => target.path))
                    setPendingMatch(null)
                }}>
                    {l(`Apply to all ${sequenceTargets.length}`, `Appliquer aux ${sequenceTargets.length} fichiers`)}
                </Button>
                <Button disabled={!sequenceGroupTargets.length || !!sequence && sequence.length < sequenceGroupTargets.length}
                    onClick={() => {
                        if (sequence) assignSequence(sequenceGroupTargets, sequence)
                        else if (pendingMatch) selectMatch(pendingMatch.choice, pendingMatch.details, sequenceGroupTargets.map(target => target.path))
                        setPendingMatch(null)
                    }}>
                    {l('Limit to this group', 'Limiter à ce groupe')}
                </Button>
            </div>
        </Modal>}
        {!!scan?.warnings.length && <details className="widget">
            <summary>{l('Unreadable files and folders', 'Fichiers et dossiers illisibles')} ({scan.warnings.length})</summary>
            {scan.warnings.map(value => <p key={value} className="mono">{value}</p>)}
        </details>}
    </>
}

function RowDetail({ row, match, detail, mark, proposed, update, sequenceSize, sequenceMinimum, groupSize, applySequence, apply, clear, close, remote, l, t }: {
    row: MediaRow; match: GroupChoice | undefined; detail: SeriesDetails | undefined; mark: ScanMatch | undefined; proposed: string
    update: (patch: Partial<MediaRow>) => void; apply: (choice: GroupChoice, detail: SeriesDetails) => void
    sequenceSize: number; sequenceMinimum: number; groupSize: number; applySequence: (episodes: Episode[]) => void
    clear: () => void; close: () => void; remote: boolean; l: Localize; t: Translate
}) {
    const [error, setError] = useState<unknown>(null)
    const [picker, setPicker] = useState(false)
    const [loading, setLoading] = useState(false)
    const [pendingOrder, setPendingOrder] = useState<string | null>(null)
    const [firstEpisode, setFirstEpisode] = useState(0)
    const [episodeInput, setEpisodeInput] = useState(row.episodes.join(', '))
    const [tags, setTags] = useState<ReleaseTag[]>([])
    useEffect(() => {
        let current = true
        void api.fileTags(row.path).then(result => { if (current) setTags(result) }).catch(setError)
        return () => { current = false }
    }, [row.path])
    const candidate = match?.identity ?? mark?.candidate
    const episodes = detail?.episodes ?? []
    const orderedEpisodes = useMemo(() => detail?.episodes.toSorted((a, b) => a.season - b.season || a.number - b.number) ?? [], [detail])
    const sequenceStart = orderedEpisodes.findIndex(episode => episode.id === firstEpisode)
    const sequenceFits = sequenceStart >= 0 && sequenceStart + sequenceMinimum <= orderedEpisodes.length
    async function applyCandidate(candidate: Candidate, group = '') {
        setPicker(false)
        setLoading(true)
        setError(null)
        try {
            const order = detail?.groups.find(item => item.id === group)?.order ?? 'aired'
            const fresh = await api.details(candidate, order, group)
            apply({ group: row.group, identity: fresh.identity, order, episodeGroup: group }, fresh)
            setPendingOrder(null)
        } catch (error) { setError(error) } finally { setLoading(false) }
    }
    return <aside className="widget detail-panel file-detail" aria-label={l('File details', 'Détails du fichier')}>
        <h2 className="section-heading">TMDB</h2>
        {candidate ? <div className="tmdb-detail-card">
            {candidate.poster && <img className="tmdb-detail-poster" src={candidate.poster} alt={candidate.title} />}
            <div>
                <strong>{candidate.title}</strong>
                <p className="caption">{candidate.year ?? '—'} · TMDB {candidate.id}</p>
                <p className="muted">{candidate.overview || t('tmdb.noDescription')}</p>
                <Button onClick={() => void api.openTmdb(candidate.kind, candidate.id).catch(setError)}>{t('tmdb.openExternal')}</Button>
            </div>
        </div> : <p className="muted">{t('tmdb.noMatchSelected')}</p>}
        {!match && mark?.error && <p className="error">{errorMessage(mark.error, l)}</p>}
        <div className="actions">
            <Button disabled={loading} onClick={() => setPicker(true)}>{t('tmdb.searchForMatch')}</Button>
            <Button disabled={loading || !match} onClick={clear}>{t('scan.context.resetMatch')}</Button>
        </div>
        {match?.identity.kind === 'series' && !!detail?.groups.length && <Field label={l('TMDB episode order', 'Ordre des épisodes TMDB')}>
            <select value={pendingOrder ?? match.episodeGroup} disabled={loading} onChange={event => setPendingOrder(event.target.value)}>
                {detail.groups.map(group => <option value={group.id} key={group.id}>{group.id ? group.name : t('tmdb.episodeGroup.default')}</option>)}
            </select>
        </Field>}
        <Button disabled={loading || !candidate || ignored(row)} onClick={() => {
            if (candidate) void applyCandidate(candidate, pendingOrder ?? match?.episodeGroup ?? '')
        }}>{sequenceSize ? l(`Apply to checked files (${sequenceSize})`, `Appliquer aux fichiers cochés (${sequenceSize})`)
            : l(`Apply to this group (${groupSize})`, `Appliquer à ce groupe (${groupSize})`)}</Button>
        {!!episodes.length && <Field label={t('scan.column.episode')}>
            <select value={row.manualEpisode ?? 0} onChange={event => update({ manualEpisode: Number(event.target.value) })}>
                <option value={0}>{l('Detected episode', 'Épisode détecté')}</option>
                {episodes.map(episode => <option key={episode.id} value={episode.id}>{`S${episode.season}E${episode.number} · ${episode.title}`}</option>)}
            </select>
        </Field>}
        {orderedEpisodes.length > 0 && sequenceSize > 1 && <>
            <Field label={l('First episode for the checked files', 'Premier épisode pour les fichiers cochés')}>
                <select value={sequenceStart < 0 ? 0 : firstEpisode} disabled={loading}
                    onChange={event => setFirstEpisode(Number(event.target.value))}>
                    <option value={0}>—</option>
                    {orderedEpisodes.map(episode => <option key={episode.id} value={episode.id}>{`S${episode.season}E${episode.number} · ${episode.title}`}</option>)}
                </select>
            </Field>
            <Button disabled={loading || !sequenceFits}
                onClick={() => applySequence(orderedEpisodes.slice(sequenceStart, sequenceStart + sequenceSize))}>
                {l(`Assign ${sequenceSize} consecutive episodes`, `Attribuer ${sequenceSize} épisodes consécutifs`)}
            </Button>
            {sequenceStart >= 0 && !sequenceFits && <p className="muted">{l('Too few episodes after this starting point.', 'Il reste trop peu d’épisodes à partir de cette sélection.')}</p>}
        </>}
        <h2>{l('File details', 'Détails du fichier')}</h2>
        <p className="mono">{row.path}</p><p className="muted">{bytes(row.size)} · {row.label || '—'} · {Math.round(row.confidence * 100)}%</p>
        <p className="caption">{t('scan.column.proposed')}</p>
        <p className="mono">{proposed || '—'}</p>
        {!!tags.length && <p className="muted">{tags.map(tag => tag.raw).join(' · ')}</p>}
        <div className="actions">
            <Button onClick={close}>{l('Close', 'Fermer')}</Button>
            <Button disabled={remote} onClick={() => void api.reveal(row.path).catch(setError)}>{t('scan.context.openFolder')}</Button>
            <Button disabled={remote} onClick={() => void api.openVideo(row.path).catch(setError)}>{t('scan.context.openFile')}</Button>
            <Button onClick={() => void api.copyMediaPath(row.path).catch(setError)}>{t('scan.context.copyPath')}</Button>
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
        {row.warnings.map(warning => <p key={warning} className="muted">{errorMessage(warning, l)}</p>)}
        {error !== null && <p className="error">{errorMessage(error, l)}</p>}
        {picker && <CandidatePicker query={row.title} year={row.year} kind="both" l={l} seeded={mark?.candidates ?? []}
            close={() => setPicker(false)} choose={candidate => void applyCandidate(candidate)} />}
    </aside>
}
