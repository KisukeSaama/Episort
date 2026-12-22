import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import { Copy, ExternalLink, FolderOpen, Play, Search, X } from 'lucide-react'
import type { Candidate, Episode, GroupChoice, MediaRow, SeriesDetails } from '../../shared/model.ts'
import type { ReleaseTag } from '../../domain/release-tags.ts'
import { choiceForRow, indexEpisodes, matchEpisodes } from '../../domain/episode-match.ts'
import { api } from '../api.ts'
import { episodeCode, isIgnored, parseEpisodes } from '../model/rows.ts'
import type { Preview } from '../model/rows.ts'
import * as actions from '../store/actions.ts'
import { overviewIn } from '../store/candidate-facts.ts'
import { useApp, useLocale } from '../store/locale.ts'
import { Sheet } from '../ui/overlays.tsx'
import { Alert, Badge, Button, Checkbox, EmptyState, Field } from '../ui/primitives.tsx'
import { Poster, Still } from '../ui/poster.tsx'
import { statusTone } from './files.tsx'

const CandidatePicker = lazy(() => import('./candidate-picker.tsx'))

/** The file in focus, always beside the table when there is room (docked), over it in a narrow window. */
export default function RowSheet({ previews, docked }: { previews: Map<string, Preview>; docked: boolean }) {
    const locale = useLocale()
    const { t } = locale
    const focused = useApp(state => state.focused)
    const rows = useApp(state => state.rows)
    const row = useMemo(() => rows.find(item => item.path === focused), [rows, focused])
    if (!row) return docked ? <aside className="sheet" aria-label={t('sheet.label')}><EmptyState title={t('sheet.empty.title')} text={t('sheet.empty.text')} /></aside> : null
    return <RowDetail key={row.path} row={row} preview={previews.get(row.path)} closeLabel={t('sheet.close')} docked={docked} />
}

function RowDetail({ row, preview, closeLabel, docked }: { row: MediaRow; preview: Preview | undefined; closeLabel: string; docked: boolean }) {
    const locale = useLocale()
    const { t } = locale
    const rows = useApp(state => state.rows)
    const choices = useApp(state => state.choices)
    const details = useApp(state => state.details)
    const checked = useApp(state => state.checked)
    const match = useApp(state => state.matches.get(row.group))
    const remote = useApp(state => state.workspace.kind === 'sftp')
    const choice = choiceForRow(choices, row)
    const detail = choice ? details.get(choice.group) : undefined
    const [error, setError] = useState<unknown>(null)
    const [picker, setPicker] = useState(false)
    const [loading, setLoading] = useState(false)
    const [pendingOrder, setPendingOrder] = useState<string | null>(null)
    const [firstEpisode, setFirstEpisode] = useState(0)
    const [episodeText, setEpisodeText] = useState(row.episodes.join(', '))
    const [tags, setTags] = useState<ReleaseTag[]>([])
    useEffect(() => {
        let current = true
        void api.fileTags(row.path).then(result => { if (current) setTags(result) }).catch(() => {})
        return () => { current = false }
    }, [row.path])
    const candidate = choice?.identity ?? match?.candidate ?? null
    const name = row.path.split('/').at(-1) ?? row.path
    const targets = useMemo(() => rows.filter(item => checked.has(item.path) && !isIgnored(item)), [rows, checked])
    const groupTargets = targets.filter(item => item.group === row.group)
    const groupSize = useMemo(() => rows.filter(item => item.group === row.group && !isIgnored(item)).length, [rows, row.group])
    const ordered = useMemo(() => detail?.episodes.toSorted((a, b) => a.season - b.season || a.number - b.number) ?? [], [detail])
    const start = ordered.findIndex(episode => episode.id === firstEpisode)
    const minimum = groupTargets.length || targets.length
    const fits = start >= 0 && start + minimum <= ordered.length

    async function apply(identity: Candidate, episodeGroup = '') {
        setPicker(false); setLoading(true); setError(null)
        try {
            const order = detail?.groups.find(item => item.id === episodeGroup)?.order ?? 'aired'
            const fresh = await api.details(identity, order, episodeGroup)
            const next: GroupChoice = { group: row.group, identity: fresh.identity, order, episodeGroup }
            if (groupTargets.length < targets.length) void askScope({ kind: 'match', choice: next, details: fresh })
            else actions.selectMatch(next, fresh, targets.length ? targets.map(item => item.path) : undefined)
            setPendingOrder(null)
        } catch (cause) { setError(cause) } finally { setLoading(false) }
    }
    function sequence(episodes: Episode[]) {
        if (!choice || !detail) return
        if (groupTargets.length < targets.length) void askScope({ kind: 'sequence', episodes })
        else actions.assignSequence(choice, detail, targets, episodes)
    }
    /** The selection spans several groups: a native question asks whether the change covers them all or this group only. */
    async function askScope(mixed: { kind: 'sequence'; episodes: Episode[] } | { kind: 'match'; choice: GroupChoice; details: SeriesDetails }) {
        const answer = await actions.confirm('apply-scope', {
            count: targets.length, all: mixed.kind === 'match' || mixed.episodes.length >= targets.length, group: groupTargets.length > 0,
            sequence: mixed.kind === 'sequence', name: row.title,
        })
        const list = answer === 'all' ? targets : answer === 'group' ? groupTargets : null
        if (!list) return
        if (mixed.kind === 'sequence' && choice && detail) actions.assignSequence(choice, detail, list, mixed.episodes)
        else if (mixed.kind === 'match') actions.selectMatch(mixed.choice, mixed.details, list.map(item => item.path))
    }
    const fileAction = async (run: () => Promise<void>, done?: string) => {
        setError(null)
        try { await run(); if (done) actions.toast(done) } catch (cause) { setError(cause) }
    }
    const status = preview?.status ?? 'review'
    return <Sheet label={t('sheet.label')} closeLabel={closeLabel} {...(docked ? {} : { close: () => actions.openSheet(false) })}
        title={<><span className="mono sheet-file" title={row.path}>{name}</span><Badge tone={statusTone[status]}>{t(`files.status.${status}`)}</Badge></>}>
        {error !== null && <Alert message={locale.error(error)} dismiss={() => setError(null)} dismissLabel={t('common.dismiss')} />}
        <section className="sheet-section">
            <h3>{t('sheet.tmdb')}</h3>
            {candidate ? <div className="identity-card">
                <Poster src={candidate.poster} kind={candidate.kind} size="md" />
                <div className="identity-copy">
                    <strong>{candidate.title}</strong>
                    <span className="meta">{[candidate.year ?? '-', t(`kind.${candidate.kind}`), `TMDB ${candidate.id}`].join(' · ')}</span>
                    <p className="clamp">{overviewIn(candidate, locale.language) || t('sheet.tmdb.noOverview')}</p>
                </div>
            </div> : <p className="meta">{t('sheet.tmdb.none')}</p>}
            {!choice && match?.error && <p className="field-error">{locale.error(match.error)}</p>}
            <div className="button-row">
                <Button size="sm" icon={Search} disabled={loading} onClick={() => setPicker(true)}>{t('sheet.tmdb.search')}</Button>
                {candidate && <Button size="sm" variant="ghost" icon={ExternalLink} onClick={() => void fileAction(() => api.openTmdb(candidate.kind, candidate.id))}>{t('sheet.tmdb.open')}</Button>}
                {choice && <Button size="sm" variant="ghost" icon={X} disabled={loading} onClick={() => actions.clearMatch(row)}>{t('sheet.tmdb.clear')}</Button>}
            </div>
            {choice?.identity.kind === 'series' && !!detail?.groups.length && <Field label={t('sheet.order')}
                error={detail.orderUnavailable ? t('sheet.order.unavailable') : null}>
                <select value={pendingOrder ?? choice.episodeGroup} disabled={loading} onChange={event => setPendingOrder(event.target.value)}>
                    {detail.groups.map(group => <option value={group.id} key={group.id}>{group.id ? group.name : t('sheet.order.default')}</option>)}
                </select>
            </Field>}
            {choice?.identity.kind === 'series' && detail && (!!preview?.episodes.length || (pendingOrder !== null && pendingOrder !== choice.episodeGroup))
                && <EpisodeCompare row={row} choice={choice} detail={detail} current={preview?.episodes ?? []} pending={pendingOrder} />}
            {candidate && !isIgnored(row) && <Button size="sm" variant="secondary" disabled={loading}
                onClick={() => void apply(candidate, pendingOrder ?? choice?.episodeGroup ?? '')}>
                {targets.length ? t('sheet.applyChecked', { count: targets.length }) : t('sheet.applyGroup', { count: groupSize })}
            </Button>}
            {!!detail?.episodes.length && <Field label={t('sheet.episode')}>
                <select value={row.manualEpisode ?? 0} onChange={event => actions.updateRow(row.path, { manualEpisode: Number(event.target.value) })}>
                    <option value={0}>{t('sheet.episode.detected')}</option>
                    {ordered.map(episode => <option key={episode.id} value={episode.id}>{`S${episode.season}E${episode.number} · ${episode.title}`}</option>)}
                </select>
            </Field>}
            {ordered.length > 0 && targets.length > 1 && <div className="sequence">
                <Field label={t('sheet.sequence')} error={start >= 0 && !fits ? t('sheet.sequence.short') : null}>
                    <select value={start < 0 ? 0 : firstEpisode} disabled={loading} onChange={event => setFirstEpisode(Number(event.target.value))}>
                        <option value={0}>-</option>
                        {ordered.map(episode => <option key={episode.id} value={episode.id}>{`S${episode.season}E${episode.number} · ${episode.title}`}</option>)}
                    </select>
                </Field>
                <Button size="sm" disabled={loading || !fits} onClick={() => sequence(ordered.slice(start, start + targets.length))}>
                    {t('sheet.sequence.apply', { count: targets.length })}
                </Button>
            </div>}
        </section>
        <section className="sheet-section">
            <h3>{t('sheet.pattern')}</h3>
            <Field label={t('sheet.title')}><input value={row.title} onChange={event => actions.updateRow(row.path, { title: event.target.value })} /></Field>
            <Field label={t('sheet.kind')}><select value={row.kind} onChange={event => actions.updateRow(row.path, { kind: event.target.value as MediaRow['kind'] })}>
                {(['series', 'movie', 'unknown', 'extra'] as const).map(kind => <option key={kind} value={kind}>{t(`kind.${kind}`)}</option>)}
            </select></Field>
            <div className="field-pair">
                <Field label={t('sheet.season')}><input inputMode="numeric" value={row.season ?? ''} onChange={event => {
                    const value = event.target.value.trim()
                    if (/^\d{0,4}$/u.test(value)) actions.updateRow(row.path, { season: value ? Number(value) : null, airDate: null, manualEpisode: 0 })
                }} /></Field>
                <Field label={t('sheet.episodes')} error={parseEpisodes(episodeText) === null ? t('sheet.episodes.invalid') : null}>
                    <input value={episodeText} aria-invalid={parseEpisodes(episodeText) === null} onChange={event => {
                        setEpisodeText(event.target.value)
                        const episodes = parseEpisodes(event.target.value)
                        if (episodes) actions.updateRow(row.path, { episodes, absolute: null, airDate: null, manualEpisode: 0 })
                    }} />
                </Field>
            </div>
            <Field label={t('sheet.episodeTitle')}><input value={row.episodeTitle} onChange={event => actions.updateRow(row.path, { episodeTitle: event.target.value })} /></Field>
            <Field label={t('sheet.year')}><input inputMode="numeric" value={row.year ?? ''} onChange={event => {
                const value = event.target.value.trim()
                if (/^\d{0,4}$/u.test(value)) actions.updateRow(row.path, { year: value ? Number(value) : null })
            }} /></Field>
            <label className="check-line"><Checkbox checked={row.ignored} onChange={event => actions.updateRow(row.path, { ignored: event.target.checked })} />{t('sheet.ignore')}</label>
            {!!preview?.alerts.length && <ul className="warning-list">{preview.alerts.map(code => <li key={code}><Badge tone="warning">{locale.warning(code)}</Badge></li>)}</ul>}
        </section>
        <section className="sheet-section">
            <h3>{t('sheet.file')}</h3>
            <dl className="facts">
                <dt>{t('sheet.file')}</dt><dd className="mono">{row.path}</dd>
                <dt>{t('sheet.size')}</dt><dd>{locale.bytes(row.size)}</dd>
                <dt>{t('files.column.proposed')}</dt><dd className="mono">{preview?.proposed || '-'}</dd>
                {!!tags.length && <><dt>{t('sheet.tags')}</dt><dd>{tags.map(tag => tag.raw).join(' · ')}</dd></>}
            </dl>
            <div className="button-row">
                <Button size="sm" icon={FolderOpen} disabled={remote} title={remote ? t('sheet.localOnly') : undefined} onClick={() => void fileAction(() => api.reveal(row.path))}>{t('sheet.reveal')}</Button>
                <Button size="sm" icon={Play} onClick={() => void fileAction(() => api.openVideo(row.path))}>{t('sheet.play')}</Button>
                <Button size="sm" icon={Copy} onClick={() => void fileAction(() => api.copyMediaPath(row.path), t('sheet.copied'))}>{t('sheet.copy')}</Button>
            </div>
        </section>
        {picker && <Suspense fallback={null}><CandidatePicker query={row.title} year={row.year} seeded={match?.candidates ?? []}
            close={() => setPicker(false)} choose={identity => void apply(identity)} /></Suspense>}
    </Sheet>
}

/**
 * The episode this file is, as TMDB shows it: still, code and title. While another order is chosen and not applied
 * yet, the episode the file would become in that order sits beside it, so the user compares before applying.
 */
function EpisodeCompare({ row, choice, detail, current, pending }: {
    row: MediaRow; choice: GroupChoice; detail: SeriesDetails; current: Episode[]; pending: string | null
}) {
    const { t } = useLocale()
    const name = (group: string) => group ? detail.groups.find(item => item.id === group)?.name ?? group : t('sheet.order.default')
    const changed = pending !== null && pending !== choice.episodeGroup
    const [other, setOther] = useState<{ group: string; episodes: Episode[] } | null>(null)
    useEffect(() => {
        if (!changed) return
        let live = true
        const order = detail.groups.find(item => item.id === pending)?.order ?? 'aired'
        void api.details(choice.identity, order, pending).then(found => {
            if (live) setOther({ group: pending, episodes: found.orderUnavailable ? [] : matchEpisodes(row, { ...choice, order, episodeGroup: pending }, indexEpisodes(found.episodes)) })
        }, () => { if (live) setOther({ group: pending, episodes: [] }) })
        return () => { live = false }
    }, [changed, pending, row, choice, detail])
    return <div className="episode-compare">
        <EpisodeCard label={name(choice.episodeGroup)} episodes={current} />
        {changed && <EpisodeCard label={name(pending)} episodes={other?.group === pending ? other.episodes : null} />}
    </div>
}

function EpisodeCard({ label, episodes }: { label: string; episodes: Episode[] | null }) {
    const { t } = useLocale()
    return <div className="episode-card">
        <span className="label">{label}</span>
        <Still src={episodes?.[0]?.still} className="lg" />
        {episodes === null ? <span className="meta">-</span> : episodes.length
            ? <span className="episode-name"><strong className="nums">{episodeCode(episodes)}</strong> {episodes[0]!.title}</span>
            : <span className="meta">{t('sheet.episode.none')}</span>}
    </div>
}
