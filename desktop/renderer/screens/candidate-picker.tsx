import { useEffect, useRef, useState } from 'react'
import { ExternalLink, Search } from 'lucide-react'
import type { Candidate } from '../../shared/model.ts'
import { api } from '../api.ts'
import { overviewIn, seriesCountKey, useCandidateFacts } from '../store/candidate-facts.ts'
import { useLocale } from '../store/locale.ts'
import { Dialog } from '../ui/overlays.tsx'
import { Poster } from '../ui/poster.tsx'
import { Alert, Button, Field, SkeletonRows } from '../ui/primitives.tsx'

export default function CandidatePicker({ query: initial, year, close, choose, seeded = [] }: {
    query: string; year: number | null; close: () => void; choose: (candidate: Candidate) => void; seeded?: Candidate[]
}) {
    const locale = useLocale()
    const { t } = locale
    const [query, setQuery] = useState(initial)
    const [searchYear, setSearchYear] = useState(year?.toString() ?? '')
    const [id, setId] = useState('')
    const [candidates, setCandidates] = useState<Candidate[]>(seeded)
    const [error, setError] = useState<unknown>(null)
    const [busy, setBusy] = useState(false)
    const [searched, setSearched] = useState(seeded.length > 0)
    // Only the first results get their TMDB page (French overview, counts): enough to choose, modest on requests.
    const facts = useCandidateFacts(candidates.slice(0, 6), locale.language)
    const request = useRef(0)
    async function search(value: string, selectedYear: number | null) {
        const current = ++request.current
        setBusy(true); setSearched(true); setError(null)
        try {
            const result = await api.search(value, 'both', selectedYear)
            if (current === request.current) setCandidates(result)
        } catch (cause) { if (current === request.current) setError(cause) } finally { if (current === request.current) setBusy(false) }
    }
    useEffect(() => { if (initial && !seeded.length) void search(initial, null) }, [])
    // Digits alone are searched as a title, so a TMDB number says what it is.
    const wanted = () => /^\d+$/u.test(id.trim()) ? `tmdb:${id.trim()}` : id.trim() || query
    const yearValid = !searchYear || /^\d{4}$/u.test(searchYear)
    return <Dialog title={t('picker.title')} close={close} size="lg">
        <form className="picker-form" onSubmit={event => {
            event.preventDefault()
            void search(wanted(), !id.trim() && /^\d{4}$/u.test(searchYear) ? Number(searchYear) : null)
        }}>
            <Field label={t('picker.query')}><input data-autofocus value={query} onChange={event => setQuery(event.target.value)} /></Field>
            <Field label={t('picker.year')}><input inputMode="numeric" maxLength={4} className="narrow" value={searchYear} aria-invalid={!yearValid}
                onChange={event => setSearchYear(event.target.value)} /></Field>
            <Field label={t('picker.id')}><input inputMode="numeric" className="narrow" value={id} onChange={event => setId(event.target.value)} /></Field>
            <Button type="submit" variant="primary" icon={Search} disabled={busy || (!query.trim() && !id.trim()) || (!yearValid && !id.trim())}>{t('picker.search')}</Button>
        </form>
        {error !== null && <Alert message={locale.error(error)} dismissLabel={t('common.dismiss')} dismiss={() => setError(null)}
            action={<Button size="sm" onClick={() => void search(wanted(), null)}>{t('common.retry')}</Button>} />}
        {busy && <div aria-label={t('picker.searching')} role="status"><SkeletonRows rows={3} columns={2} /></div>}
        {!busy && searched && !candidates.length && error === null && <p className="meta state-line">{t('picker.none')}</p>}
        {!busy && candidates.length > 0 && <ul className="candidates" aria-label={t('picker.results')}>
            {candidates.map(candidate => <li key={candidate.kind + candidate.id} className="candidate">
                <Poster src={candidate.poster} kind={candidate.kind} size="md" />
                <div className="candidate-copy">
                    <h3>{candidate.title}{candidate.year ? ` (${candidate.year})` : ''}</h3>
                    <span className="meta">{t(`kind.${candidate.kind}`)} · TMDB {candidate.id}</span>
                    {overviewIn(candidate, locale.language, facts.get(seriesCountKey(candidate))) && <p className="clamp">{overviewIn(candidate, locale.language, facts.get(seriesCountKey(candidate)))}</p>}
                </div>
                <div className="candidate-actions">
                    <Button size="sm" variant="ghost" icon={ExternalLink} aria-label={t('picker.open', { title: candidate.title })}
                        title={t('picker.open', { title: candidate.title })} onClick={() => void api.openTmdb(candidate.kind, candidate.id).catch(setError)} />
                    <Button size="sm" onClick={() => choose(candidate)}>{t('picker.select')}</Button>
                </div>
            </li>)}
        </ul>}
    </Dialog>
}
