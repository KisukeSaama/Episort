import { useEffect, useMemo, useState } from 'react'
import type { FormEvent } from 'react'
import type { Candidate, EpisodeGroup, GroupChoice, MediaRow, Plan, ReviewResult, RunEntry, SeriesDetails } from '../shared/model.ts'
import { Button, Empty, Field, Modal, bytes } from './components.tsx'
import { errorMessage } from './i18n.ts'
import type { Localize, Translate } from './i18n.ts'

const api = window.episort

interface Group {
    id: string
    title: string
    kind: MediaRow['kind']
    year: number | null
    rows: MediaRow[]
}

export function CandidatePicker({ query: initial, kind, year, l, close, choose }: {
    query: string; kind: 'movie' | 'series' | 'both'; year: number | null; l: Localize; close: () => void; choose: (candidate: Candidate) => void
}) {
    const [query, setQuery] = useState(initial)
    const [candidates, setCandidates] = useState<Candidate[]>([])
    const [error, setError] = useState<unknown>(null)
    const [busy, setBusy] = useState(false)
    const [searched, setSearched] = useState(false)
    async function search(value: string) {
        setBusy(true); setSearched(true); setError(null)
        try { setCandidates(await api.search(value, kind, value === initial ? year : null)) } catch (cause) { setError(cause) }
        finally { setBusy(false) }
    }
    useEffect(() => { if (initial) void search(initial) }, [initial])
    return <Modal title={l('Choose a TMDB identity', 'Choisir une identité TMDB')} close={close}>
        <form onSubmit={(event: FormEvent) => { event.preventDefault(); void search(query) }}>
            <input aria-label={l('Title or TMDB ID', 'Titre ou identifiant TMDB')} value={query} onChange={event => setQuery(event.target.value)} />
            <Button type="submit" disabled={busy || !query.trim()}>{l('Search', 'Chercher')}</Button>
        </form>
        {error !== null && <p className="error" role="alert">{errorMessage(error, l)}</p>}
        {busy && <progress aria-label={l('Searching', 'Recherche')} />}
        {!busy && searched && !candidates.length && !error && <Empty title={l('No TMDB result', 'Aucun résultat TMDB')} />}
        <div className="row-list">{candidates.map(candidate => <div key={candidate.kind + candidate.id} className="widget candidate">
            {candidate.poster && <img src={candidate.poster} alt="" loading="lazy" />}
            <div><h2>{candidate.title}{candidate.year ? ` (${candidate.year})` : ''}</h2>
                <p className="caption">TMDB {candidate.id} · {candidate.kind === 'series' ? l('Series', 'Série') : l('Movie', 'Film')}</p>
                {candidate.overview && <p className="muted">{candidate.overview}</p>}
            </div>
            <div className="actions"><Button onClick={() => void api.openTmdb(candidate.kind, candidate.id)} aria-label={l('Open TMDB page', 'Ouvrir la page TMDB')}>↗</Button>
                <Button primary onClick={() => choose(candidate)}>{l('Select', 'Choisir')}</Button></div>
        </div>)}</div>
        <div className="actions end"><Button onClick={close}>{l('Cancel', 'Annuler')}</Button></div>
    </Modal>
}

function episodeOrder(details: SeriesDetails | undefined, t: Translate): EpisodeGroup[] {
    if (details) return details.groups
    return [{ id: '', name: t('scan.batch.tmdb.order.aired'), order: 'aired' }]
}

export function IdentityReview({ review, choices, l, t, setChoices, buildPlan, edit, busy }: {
    review: ReviewResult; choices: Map<string, GroupChoice>; l: Localize; t: Translate
    setChoices: (next: Map<string, GroupChoice>) => void
    buildPlan: () => Promise<void>; edit: (row?: MediaRow) => void; busy: boolean
}) {
    const [picker, setPicker] = useState<Group | null>(null)
    const [details, setDetails] = useState(new Map<string, SeriesDetails>())
    const [notice, setNotice] = useState<unknown>(null)
    const [running, setRunning] = useState(false)
    const [progress, setProgress] = useState(0)
    const groups = useMemo(() => {
        const byId = new Map<string, Group>()
        for (const row of review.rows) {
            if (row.ignored) continue
            const existing = byId.get(row.group)
            if (existing) existing.rows.push(row)
            else byId.set(row.group, { id: row.group, title: row.title, kind: row.kind, year: row.year, rows: [row] })
        }
        return [...byId.values()]
    }, [review])
    async function pick(group: Group, identity: Candidate) {
        setPicker(null)
        setNotice(null)
        setRunning(true)
        try {
            const detail = await api.details(identity, 'aired', '')
            const next = new Map(choices).set(group.id, { group: group.id, identity: detail.identity, order: 'aired', episodeGroup: '' })
            setChoices(next)
            setDetails(current => new Map(current).set(group.id, detail))
        } catch (error) { setNotice(error) } finally { setRunning(false) }
    }
    async function batch() {
        setRunning(true); setNotice(null); setProgress(0)
        const next = new Map(choices)
        const metadata = new Map(details)
        try {
            for (const [index, group] of groups.entries()) {
                if (group.title && !next.has(group.id)) {
                    const kind = group.kind === 'series' || group.kind === 'movie' ? group.kind : 'both'
                    const candidates = await api.search(group.title, kind, group.year)
                    const normalized = (name: string) => name.normalize('NFD').replace(/\p{M}|[^\p{L}\p{N}]+/gu, '').toLowerCase()
                    const exact = candidates.filter(item => (kind === 'both' || item.kind === kind)
                        && [item.title, item.original].some(name => normalized(name) === normalized(group.title))
                        && (!group.year || item.year === group.year))
                    const match = exact[0]
                    if (exact.length === 1 && match) {
                        const detail = await api.details(match, 'aired', '')
                        next.set(group.id, { group: group.id, identity: detail.identity, order: 'aired', episodeGroup: '' })
                        metadata.set(group.id, detail)
                    }
                }
                setProgress(index + 1)
            }
        } catch (error) { setNotice(error) }
        finally { setChoices(next); setDetails(metadata); setRunning(false) }
    }
    async function changeOrder(group: Group, choice: GroupChoice, id: string) {
        const order = episodeOrder(details.get(group.id), t).find(item => item.id === id)?.order
        if (!order) return
        setRunning(true); setNotice(null)
        try {
            const detail = await api.details(choice.identity, order, id)
            setChoices(new Map(choices).set(group.id, { ...choice, order, episodeGroup: id }))
            setDetails(current => new Map(current).set(group.id, detail))
        } catch (error) { setNotice(error) } finally { setRunning(false) }
    }
    return <>
        <section className="banner">
            <h2>{l('Review TMDB identities and episode order', 'Vérifier les identités TMDB et l’ordre des épisodes')}</h2>
            <p className="muted">{l('Choose the identity for each group. Unmatched and ignored files are listed as exclusions in the exact plan.', 'Choisissez l’identité de chaque groupe. Le plan exact indiquera les fichiers ignorés ou sans correspondance.')}</p>
        </section>
        <div className="actions">
            <Button disabled={busy || running} onClick={() => edit()}>{l('Back to pattern', 'Revenir au motif')}</Button>
            <Button disabled={busy || running || !groups.length} onClick={() => void batch()}>{l('Find TMDB matches', 'Rechercher les correspondances TMDB')}</Button>
            <Button primary disabled={busy || running || !choices.size} onClick={() => void buildPlan()}>{l('Generate exact plan', 'Générer le plan exact')}</Button>
        </div>
        {running && <progress aria-label={l('TMDB matching', 'Correspondances TMDB')} {...(progress > 0 ? { max: groups.length, value: progress } : {})} />}
        {notice !== null && <p className="error" role="alert">{errorMessage(notice, l)}</p>}
        {groups.map(group => {
            const choice = choices.get(group.id)
            const orderOptions = episodeOrder(details.get(group.id), t)
            return <section key={group.id} className="widget group-row">
                <div><h2>{group.title || '—'}</h2>
                    <p className="muted">{group.rows.length} {l('files', 'fichiers')} · {group.kind === 'series' ? t('scan.media.type.series') : group.kind === 'movie' ? t('scan.media.type.movie') : t('scan.media.type.unknown')}</p>
                    <details><summary>{l('Files', 'Fichiers')}</summary>
                        <div className="row-list">{group.rows.map(row => <Button key={row.path} onClick={() => edit(row)}>{row.path}</Button>)}</div>
                    </details>
                </div>
                <div className="row-list"><span>{choice?.identity.title ?? '—'}</span>
                    <div className="actions"><Button disabled={busy || running} onClick={() => setPicker(group)}>{l('Choose TMDB identity', 'Choisir une identité TMDB')}</Button>
                        <Button disabled={busy || running || !choice} onClick={() => {
                            const next = new Map(choices); next.delete(group.id); setChoices(next)
                        }}>{l('Clear', 'Effacer')}</Button></div>
                </div>
                {choice?.identity.kind === 'series' && <Field label={t('scan.column.order')}>
                    <select value={choice.episodeGroup} disabled={busy || running} onChange={event => void changeOrder(group, choice, event.target.value)}>
                        {orderOptions.map(order => <option key={order.id} value={order.id}>{order.id ? order.name : t('scan.batch.tmdb.order.aired')}</option>)}
                        {!orderOptions.some(item => item.id === choice.episodeGroup) && <option value={choice.episodeGroup}>{t(`scan.batch.tmdb.order.${choice.order}`)}</option>}
                    </select>
                </Field>}
            </section>
        })}
        {picker && <CandidatePicker query={picker.title} year={picker.year}
            kind={picker.kind === 'series' || picker.kind === 'movie' ? picker.kind : 'both'} l={l} close={() => setPicker(null)}
            choose={candidate => void pick(picker, candidate)} />}
    </>
}

export function ExactPlan({ plan, root, rollback, busy, l, t, approve, back, omit, resolve, omitted }: {
    plan: Plan; root: string | null; rollback: boolean; busy: boolean; l: Localize; t: Translate
    approve: () => Promise<void>; back: () => void; omit: ((source: string) => void) | null
    resolve?: (source: string, resolution: 'replace' | 'delete') => void; omitted: string[]
}) {
    const [filter, setFilter] = useState('')
    const [page, setPage] = useState(0)
    const [confirm, setConfirm] = useState(false)
    const matching = useMemo(() => {
        const query = filter.toLowerCase().trim()
        return plan.operations.filter(item => !query || (item.source + ' ' + item.destination).toLowerCase().includes(query))
    }, [plan, filter])
    const pageSize = 100
    const lastPage = Math.max(0, Math.ceil(matching.length / pageSize) - 1)
    const currentPage = Math.min(page, lastPage)
    const blocked = plan.operations.filter(item => item.issue)
    const destructive = plan.operations.filter(item => item.action === 'trash' || item.action === 'delete')
    const full = (relative: string) => root ? root.replace(/[/\\]$/u, '') + (root.includes('\\') ? '\\' + relative.replaceAll('/', '\\') : '/' + relative) : relative
    return <>
        <section className="banner">
            <h2>{t(rollback ? 'history.rollback.title' : 'plan.dialog.title')}</h2>
            <p className="muted">{t(rollback ? 'history.rollback.confirmation' : 'plan.dialog.subtitle')}</p>
        </section>
        <div className="metrics">
            <div className="card"><small>{t('plan.summary.toMove')}</small><strong>{plan.operations.length - blocked.length}</strong></div>
            <div className="card"><small>{t('plan.summary.conflicts')}</small><strong>{blocked.length}</strong></div>
            <div className="card"><small>{t('plan.summary.excluded')}</small><strong>{plan.excluded.length + omitted.length}</strong></div>
        </div>
        <div className="toolbar">
            <input type="search" aria-label={t('scan.searchPlaceholder')} placeholder={t('scan.searchPlaceholder')} value={filter}
                onChange={event => { setFilter(event.target.value); setPage(0) }} />
            <Button disabled={busy} onClick={back}>{l('Back', 'Retour')}</Button>
            <Button primary disabled={busy || !!blocked.length || !plan.operations.length} onClick={() => {
                if (destructive.length) setConfirm(true)
                else void approve()
            }}>
                {t(rollback ? 'history.rollback.confirm.button' : 'plan.validate')}
            </Button>
        </div>
        {!!blocked.length && <p className="error" role="status">{t('scan.blocker.conflicts')}</p>}
        <div className="widget table-frame">
            <div className="plan-row caption"><span>{t('plan.column.source')}</span><span>{t('plan.column.destination')}</span><span>{t('plan.column.status')}</span></div>
            {matching.slice(currentPage * pageSize, (currentPage + 1) * pageSize).map(item => <div key={item.source} className="plan-row">
                <div className="mono">{full(item.source)}<div className="caption">{item.action === 'remove-folder' || item.action === 'rename-folder' ? l('Folder', 'Dossier') : bytes(item.size)}</div>
                    {!!item.children?.length && <details><summary>{l('Reviewed contents', 'Contenu vérifié')} ({item.children.length})</summary>
                        {item.children.map(child => <p key={child}>{full(item.source + '/' + child)} → {full(item.destination + '/' + child)}</p>)}</details>}</div>
                <div className="mono">{item.action === 'trash' ? l('System trash', 'Corbeille système')
                    : item.action === 'delete' ? l('Permanent deletion', 'Suppression définitive')
                    : item.action === 'remove-folder' ? l('Remove empty folder', 'Retirer le dossier vide') : full(item.destination)}
                    {item.issue && item.competingPath && <p className="caption">{t('plan.column.comparedCopy')} · {full(item.competingPath)}</p>}</div>
                <div className="row-list"><span className={item.issue ? 'error' : 'success'}>{item.issue ? errorMessage(item.issue, l)
                    : item.action === 'trash' || item.action === 'delete' ? t('plan.status.delete')
                    : item.action === 'backup' ? l('Back up', 'Sauvegarder') : item.action === 'rename-folder' ? l('Rename folder', 'Renommer le dossier')
                    : item.action === 'remove-folder' ? l('Remove empty folder', 'Retirer le dossier vide') : t('plan.status.executable')}</span>
                    {omit && <Button disabled={busy || item.action === 'backup' || item.action === 'remove-folder' || item.action === 'rename-folder'} onClick={() => omit(item.source)}>{l('Skip', 'Ignorer')}</Button>}
                    {resolve && (item.issue === 'DUPLICATE_DESTINATION' || item.issue === 'DESTINATION_FILE_EXISTS') &&
                        <Button disabled={busy} onClick={() => resolve(item.source, 'replace')}>{l('Replace', 'Remplacer')}</Button>}
                    {resolve && item.issue && item.competingPath && <Button disabled={busy} onClick={() => resolve(item.source, 'delete')}>{l('Delete source', 'Supprimer la source')}</Button>}</div>
            </div>)}
        </div>
        {matching.length > pageSize && <div className="actions">
            <Button disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>{l('Previous page', 'Page précédente')}</Button>
            <span>{currentPage + 1} / {lastPage + 1}</span>
            <Button disabled={currentPage === lastPage} onClick={() => setPage(currentPage + 1)}>{l('Next page', 'Page suivante')}</Button>
        </div>}
        <details className="widget">
            <summary>{t('plan.summary.excluded')} ({plan.excluded.length + omitted.length})</summary>
            {plan.excluded.slice(0, 100).map(item => <p key={item.path} className="mono">{full(item.path)} · {errorMessage(item.reason, l)}</p>)}
            {omitted.map(source => <p key={source} className="mono">{full(source)} · {errorMessage('SKIPPED', l)}</p>)}
            {plan.excluded.length > 100 && <div className="row-list">
                {plan.excluded.slice(100).map(item => <p key={item.path} className="mono">{full(item.path)} · {errorMessage(item.reason, l)}</p>)}
            </div>}
        </details>
        {confirm && <Modal title={l('Confirm deletion', 'Confirmer la suppression')} close={() => setConfirm(false)}>
            <p>{t('plan.notice.delete', String(destructive.length))}</p>
            <div className="row-list">{destructive.map(item => <p className="mono" key={item.source}>{full(item.source)}</p>)}</div>
            <div className="actions end"><Button onClick={() => setConfirm(false)}>{l('Cancel', 'Annuler')}</Button>
                <Button primary onClick={() => { setConfirm(false); void approve() }}>{t('plan.validate')}</Button></div>
        </Modal>}
    </>
}

export function Execution({ run, l }: { run: RunEntry; l: Localize }) {
    const label = run.status === 'running' ? l('Applying plan', 'Application du plan')
        : run.status === 'failed' ? l('Execution stopped', 'Exécution arrêtée') : l('Execution complete', 'Exécution terminée')
    return <section className="widget settings-section" aria-live="polite">
        <h2>{label}</h2>
        <progress aria-label={label} value={run.completed.length} max={Math.max(1, run.operations.length)} />
        <p>{run.completed.length} / {run.operations.length}</p>
        {run.pending && <p className="mono">{run.pending}</p>}
        {run.error && <p className="error">{errorMessage(run.error, l)}</p>}
    </section>
}
