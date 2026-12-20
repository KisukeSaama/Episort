import { lazy, memo, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, ChevronRight, CheckCircle2, Clapperboard, EyeOff, FolderPlus, RotateCw, Search, Server, Tv } from 'lucide-react'
import type { Candidate } from '../../shared/model.ts'
import type { Locale } from '../i18n/index.ts'
import { groupCards, leftOutGroups, mergeSameTitle, needsAction, questionQueue, seasonRanges } from '../model/groups.ts'
import type { GroupCard, LeftOut } from '../model/groups.ts'
import { frameSize } from '../model/layout.ts'
import { computeMetrics, needsReview } from '../model/rows.ts'
import * as actions from '../store/actions.ts'
import { useSlice } from '../store/hooks.ts'
import { useApp, useLocale } from '../store/locale.ts'
import { app, progress } from '../store/state.ts'
import { Alert, Button, EmptyState, ErrorState, PrimaryAction, ProgressBar, SkeletonRows, StageHead, quietFocus } from '../ui/primitives.tsx'
import { Poster, usePreviewFocus } from '../ui/poster.tsx'
import { overviewIn, seriesCountKey, useCandidateFacts } from '../store/candidate-facts.ts'
import { rovingKeys, useShortcut } from '../ui/shortcuts.ts'
import { VirtualList } from '../ui/virtual.tsx'
import { useCommandHandler } from '../ui/commands.ts'
import { openContextMenu } from '../ui/context-menu.tsx'
import { SortTop } from '../ui/trail.tsx'
import { FilesDetail, Unreadable, usePreviews } from './files.tsx'
import { AnalyseAgain, OtherKindLine, Selection, Welcome } from './selection.tsx'

const CandidatePicker = lazy(() => import('./candidate-picker.tsx'))

/**
 * Step 1 as an assistant: read the folder, look the titles up, then ask one question at a time and end on the
 * groups to confirm (first validation). The files table is one level down.
 */
export function FoundScreen() {
    const locale = useLocale()
    const { t } = locale
    const status = useApp(state => state.scanStatus)
    const scanError = useApp(state => state.scanError)
    const notice = useApp(state => state.notice)
    const workspace = useApp(state => state.workspace)
    const preferences = useApp(state => state.preferences)
    const busy = useApp(state => state.busy)
    const rows = useApp(state => state.rows)
    const choices = useApp(state => state.choices)
    const view = useApp(state => state.view)
    const matching = useApp(state => state.matching)
    const handled = useApp(state => state.scan !== null && state.scan.rows.length === 0 && state.result !== null)
    // Groups renamed or created by an edit are looked up on TMDB once the typing stops.
    useEffect(() => {
        if (status !== 'done' || matching) return
        const timer = setTimeout(() => void actions.lookupMissing(), 700)
        return () => clearTimeout(timer)
    }, [rows, choices, status, matching])
    if (view === 'files' && status === 'done' && rows.length) return <FilesDetail />
    const remote = preferences?.workspace === 'sftp'
    const host = preferences?.remote?.host ?? ''

    const items = workspace.items?.length ?? 0
    const otherOnly = status === 'done' && rows.length > 0 && rows.every(row => row.ignored) && rows.some(row => row.ignoredReason === 'OTHER_KIND')
    let body: React.ReactNode
    if (!workspace.connected) {
        body = workspace.connecting ? <section className="stage"><p className="headline" role="status">{t('files.connecting', { host })}</p><SkeletonRows rows={4} /></section>
            : remote && preferences?.remote ? <EmptyState title={t('files.disconnected.title')} text={t('files.disconnected.text', { host })}>
                <Button variant="primary" icon={Server} onClick={() => void actions.reconnectSaved()} disabled={busy}>{t('files.reconnect')}</Button>
                <Button onClick={() => actions.navigate('settings')}>{t('nav.settings')}</Button>
            </EmptyState>
                // Locally nothing is ever required: a lost folder is said by the notice above the welcome.
                : <Welcome busy={busy} first={!workspace.unavailable} />
    } else if (status === 'scanning') {
        body = <Reading locale={locale} />
    } else if (status === 'error') {
        body = <ErrorState title={t('files.error.title')} message={locale.error(scanError)} retry={() => void actions.startScan()} retryLabel={t('common.retry')}>
            {items > 0 && <Button onClick={actions.editSelection}>{t('selection.edit')}</Button>}
        </ErrorState>
    } else if (status === 'cancelled') {
        body = <EmptyState title={t('files.cancelled.title')} text={t('files.cancelled.text')}>
            <AnalyseAgain disabled={!workspace.inputSelected} />
            {items > 0 && <Button onClick={actions.editSelection}>{t('selection.edit')}</Button>}
        </EmptyState>
    } else if (status === 'idle' || (!workspace.inputSelected && !rows.length && !handled)) {
        body = items ? <Selection busy={busy} /> : <Welcome busy={busy} first={false} />
    } else if (otherOnly) {
        const mode = workspace.mode ?? 'series'
        body = <EmptyState title={t(`mode.none.${mode}`)} text={t(`mode.otherKind.${mode}`, { count: rows.length })}>
            <Button variant="primary" icon={mode === 'series' ? Clapperboard : Tv} disabled={busy} onClick={() => actions.setMode(mode === 'series' ? 'movies' : 'series')}>{t(`mode.otherKind.action.${mode}`)}</Button>
            <Button onClick={actions.editSelection}>{t('selection.edit')}</Button>
        </EmptyState>
    } else if (!rows.length) {
        body = <EmptyState title={t(handled ? 'files.noneLeft.title' : 'files.empty.title')} text={t(handled ? 'files.noneLeft.text' : 'files.empty.text')}>
            <Button variant="primary" icon={FolderPlus} onClick={handled ? () => actions.addItems('folders') : actions.editSelection}>{t(handled ? 'welcome.addFolders' : 'selection.edit')}</Button>
        </EmptyState>
    } else body = <Found locale={locale} busy={busy} />
    const list = workspace.connected && status === 'done' && rows.length > 0 && !otherOnly
    return <div className={`page assistant ${list ? 'page-fit' : ''}`}>
        <SortTop trail={workspace.connected} />
        {notice !== null && notice !== undefined && <Alert message={locale.error(notice)} dismiss={actions.dismissNotice} dismissLabel={t('common.dismiss')}
            tone={String(notice).includes('429') ? 'warning' : 'danger'} />}
        {body}
    </div>
}

function useEscape(handler: () => void) {
    useEffect(() => {
        const cancel = (event: globalThis.KeyboardEvent) => {
            if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open]') || app.get().sheet) return
            event.preventDefault()
            handler()
        }
        document.addEventListener('keydown', cancel)
        return () => document.removeEventListener('keydown', cancel)
    }, [handler])
}

function Reading({ locale }: { locale: Locale }) {
    const { t } = locale
    const value = useSlice(progress, state => state.scan)
    useEscape(actions.cancelScan)
    const label = t('files.reading')
    return <section className="stage" aria-labelledby="reading-title">
        <StageHead id="reading-title" title={label} status
            lead={<span className="nums" data-testid="scan-progress">{value ? t('files.reading.count', { files: t('identities.files', { count: value.files }), folders: t('files.folders', { count: value.directories }) }) : '-'}</span>} />
        <ProgressBar label={label} />
        <div className="stage-actions"><Button variant="ghost" onClick={actions.cancelScan} keys="Esc">{t('common.cancel')}</Button></div>
    </section>
}

function useCountdown(until: number | undefined) {
    const [now, setNow] = useState(Date.now())
    useEffect(() => {
        if (!until) return
        setNow(Date.now())
        const timer = setInterval(() => setNow(Date.now()), 1000)
        return () => clearInterval(timer)
    }, [until])
    return until && until > now ? Math.ceil((until - now) / 1000) : 0
}

/** "11 titles found in 59 files. 5 need you." */
function Summary({ groups, files, needs, locale }: { groups: number; files: number; needs: number; locale: Locale }) {
    const { t } = locale
    return <span data-testid="found-summary">
        {t('found.summary', { count: groups })} <strong data-testid="files-total">{t('identities.files', { count: files })}</strong>.
        {needs > 0 && <> {t('found.needs', { count: needs })}</>}
    </span>
}

function Found({ locale, busy }: { locale: Locale; busy: boolean }) {
    const { t } = locale
    const rows = useApp(state => state.rows)
    const choices = useApp(state => state.choices)
    const matches = useApp(state => state.matches)
    const matching = useApp(state => state.matching)
    const asked = useApp(state => state.asked)
    const passed = useApp(state => state.passed)
    const previews = usePreviews()
    const metrics = useMemo(() => computeMetrics(rows, previews), [rows, previews])
    const groups = useMemo(() => groupCards(rows, previews, choices, matches, matching), [rows, previews, choices, matches, matching])
    const queue = useMemo(() => questionQueue(groups.cards, asked, passed), [groups, asked, passed])
    // Questions start once TMDB answered every group, so the count does not move under the user.
    useEffect(() => { if (!matching && queue.order.length > asked.length) actions.noteAsked(queue.order) }, [matching, queue, asked])
    useEffect(() => {
        actions.noteOpenQuestions(matching ? 0 : queue.open, !matching && queue.current ? { index: queue.index, total: queue.total } : null)
        return () => actions.noteOpenQuestions(0)
    }, [matching, queue.open, queue.current, queue.index, queue.total])
    const [picking, setPicking] = useState<GroupCard | null>(null)
    const detail = <button type="button" className="link-button" onClick={() => actions.openFiles()}>{t('found.detail')}</button>
    let stage: React.ReactNode
    if (matching) stage = <Matching cards={groups.cards} files={metrics.files} locale={locale} />
    else if (queue.current) stage = <>
        <Question key={queue.current.id} card={queue.current} index={queue.index} total={queue.total} locale={locale} busy={busy} pick={setPicking}
            found={<Summary groups={groups.cards.length} files={metrics.files} needs={0} locale={locale} />} />
        <p className="stage-foot">{detail}</p>
    </>
    else stage = <Groups cards={groups.cards} passed={queue.passed} locale={locale} busy={busy} pick={setPicking} detail={detail} />
    return <>
        {stage}
        <Unreadable />
        {picking && <Suspense fallback={null}><CandidatePicker query={picking.identity?.title ?? picking.title} year={picking.year}
            kind={picking.kind === 'series' || picking.kind === 'movie' ? picking.kind : 'both'} seeded={picking.identity ? [] : picking.candidates}
            close={() => setPicking(null)} choose={candidate => { const card = picking; setPicking(null); void (async () => { for (const id of card.members ?? [card.id]) await actions.chooseIdentity(id, candidate) })() }} /></Suspense>}
    </>
}

/** TMDB is looking the titles up: the posters arrive as they are found. */
function Matching({ cards, files, locale }: { cards: GroupCard[]; files: number; locale: Locale }) {
    const { t } = locale
    const value = useSlice(progress, state => state.match)
    const seconds = useCountdown(value?.retryAt)
    useEscape(actions.cancelMatching)
    const label = t('files.matching')
    const found = cards.filter(card => card.poster).slice(0, 12)
    return <section className="stage" aria-labelledby="matching-title">
        <StageHead id="matching-title" title={label} status lead={<Summary groups={cards.length} files={files} needs={0} locale={locale} />} />
        <div className="progress-group">
            <div className="matching-line">
                <span className="meta nums">{value ? t('files.matching.count', { done: value.done, total: value.total }) : '-'}</span>
                {seconds > 0 && <span className="meta">{t('files.matching.wait', { seconds })}</span>}
            </div>
            <ProgressBar label={label} {...(value ? { value: value.done, max: Math.max(1, value.total) } : {})} />
        </div>
        {found.length > 0 && <ul className="poster-strip" aria-hidden="true">{found.map(card => <li key={card.id}><Poster src={card.poster} kind={card.kind} size="fill" /></li>)}</ul>}
        <div className="stage-actions"><Button variant="ghost" onClick={actions.cancelMatching} keys="Esc">{t('files.matching.stop')}</Button></div>
    </section>
}

function cardMeta(card: Pick<GroupCard, 'files' | 'kind' | 'seasons'>, locale: Locale): string {
    const { t } = locale
    const parts = [t('identities.files', { count: card.files })]
    if (card.kind === 'series' && card.seasons.length) parts.push(t(card.seasons.length > 1 ? 'found.seasons' : 'found.season', { seasons: seasonRanges(card.seasons) }))
    else if (card.kind === 'movie') parts.push(t('kind.movie').toLowerCase())
    return parts.join(' · ')
}

/** One question, big: the question as the headline, two or three plain answers, then the ways to pass. */
const Question = memo(function Question({ card, index, total, locale, busy, pick, found }: {
    card: GroupCard; index: number; total: number; locale: Locale; busy: boolean; pick: (card: GroupCard) => void; found: React.ReactNode
}) {
    const { t } = locale
    const frame = useRef<HTMLElement>(null)
    const rows = useApp(state => state.rows)
    const previews = usePreviews()
    // Files of a matched group that still have no episode: only those are left out by "Leave these files out".
    const unsure = useMemo(() => card.state !== 'review' ? new Set<string>()
        : new Set(rows.filter(row => row.group === card.id && !row.ignored && needsReview(previews.get(row.path)?.status ?? 'tmdb')).map(row => row.path)), [card, rows, previews])
    useEffect(() => { frame.current?.querySelector<HTMLElement>('[data-autofocus]')?.focus({ preventScroll: true }) }, [card.id, card.state])
    const name = card.title + (card.year ? ` (${card.year})` : '')
    const title = card.state === 'error' ? t('question.title.error', { title: name }) : card.state === 'choice' ? t('question.title.choice', { title: name })
        : card.state === 'none' ? t('question.title.none', { title: name }) : t('question.title.review', { title: name, count: unsure.size || card.review })
    const lead = card.state === 'error' ? locale.error(card.error) : card.state === 'none' ? t('question.none') : card.state === 'review' ? t('question.review') : null
    const choose = (candidate: Candidate) => void actions.chooseIdentity(card.id, candidate)
    return <article className="question stage" ref={frame} aria-labelledby="question-title" data-testid="question">
        <div className="question-head">
            {card.poster && <Poster src={card.poster} kind={card.kind} size="lg" />}
            <StageHead id="question-title" eyebrow={found} title={title}
                lead={<>{cardMeta(card, locale)}{lead ? <><br />{lead}</> : null}</>} />
        </div>
        {card.state === 'choice' && <Choices candidates={card.candidates.slice(0, 3)} locale={locale} busy={busy} choose={choose} />}
        <div className="stage-actions">
            {card.state === 'choice' && <Button icon={Search} disabled={busy} onClick={() => pick(card)}>{t('question.other')}</Button>}
            {card.state === 'none' && <Button variant="primary" size="lg" icon={Search} disabled={busy} data-autofocus onClick={() => pick(card)}>{t('found.search')}</Button>}
            {card.state === 'error' && <Button variant="primary" size="lg" icon={RotateCw} disabled={busy} data-autofocus
                onClick={() => actions.retryLookup({ id: card.id, title: card.title, kind: card.kind, year: card.year, files: card.files, sample: card.sample })}>{t('common.retry')}</Button>}
            {card.state === 'review' && <>
                <Button variant="primary" size="lg" data-autofocus onClick={() => actions.openFiles(card.id, 'review')}>{t('question.review.open')}</Button>
                <Button variant="ghost" disabled={busy} onClick={() => actions.leaveOutGroup(card.id, unsure)}>{t('question.review.leaveOut', { count: unsure.size })}</Button>
            </>}
            <span className="spacer" />
            {card.state !== 'review' && <Button variant="ghost" disabled={busy} onClick={() => actions.leaveOutGroup(card.id)}>{t('found.leaveOut')}</Button>}
            <Button variant="ghost" onClick={() => actions.passQuestion(card.id)}>{t('question.pass')}</Button>
        </div>
    </article>
})

/** Arrows move between answers side by side as well as up and down. */
function choiceKeys(event: React.KeyboardEvent<HTMLElement>) {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return rovingKeys(event)
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-roving]')]
    const next = items[items.indexOf(event.target as HTMLElement) + (event.key === 'ArrowRight' ? 1 : -1)]
    if (!next) return
    event.preventDefault()
    next.focus()
}

/**
 * The TMDB answers side by side, each with its poster large enough to recognise and the facts that tell two titles
 * apart: year, kind, original title, and for a series its seasons and episodes when TMDB counts them.
 */
function Choices({ candidates, locale, busy, choose }: { candidates: Candidate[]; locale: Locale; busy: boolean; choose: (candidate: Candidate) => void }) {
    const { t } = locale
    const facts = useCandidateFacts(candidates, locale.language)
    return <ul className="choices" aria-label={t('question.choices')} onKeyDown={choiceKeys}>
        {candidates.map((candidate, position) => {
            const known = facts.get(seriesCountKey(candidate))
            const count = known?.counts
            const overview = overviewIn(candidate, locale.language, known)
            const line = [count ? t('tmdb.seasons', { count: count.seasons }) : '', count?.episodes ? t('plan.line.episodes', { count: count.episodes }) : ''].filter(Boolean).join(' · ')
            return <li key={candidate.kind + candidate.id}>
                <button type="button" className="choice" data-roving {...(position === 0 ? { 'data-autofocus': true } : {})} disabled={busy} onClick={() => choose(candidate)}>
                    <Poster src={candidate.poster} kind={candidate.kind} size="xl" />
                    <span className="choice-copy">
                        <strong>{candidate.title}{candidate.year ? <span className="year"> ({candidate.year})</span> : null}</strong>
                        {candidate.original && candidate.original !== candidate.title && <span className="meta">{candidate.original}</span>}
                        <span className="meta">{t(`kind.${candidate.kind}`)}</span>
                        {/* The counts arrive after the answer is shown: their line is kept, so nothing moves. */}
                        {candidate.kind === 'series' && <span className="meta nums choice-counts" data-testid="choice-facts">{line}</span>}
                        {overview && <span className="clamp three">{overview}</span>}
                    </span>
                </button>
            </li>
        })}
    </ul>
}

/** First validation: the series and films that will be sorted, then the plan. */
function Groups({ cards, passed, locale, busy, pick, detail }: {
    cards: GroupCard[]; passed: GroupCard[]; locale: Locale; busy: boolean; pick: (card: GroupCard) => void; detail: React.ReactNode
}) {
    const { t } = locale
    const rows = useApp(state => state.rows)
    const mode = useApp(state => state.workspace.mode ?? 'series')
    const planning = useApp(state => state.planStatus === 'building')
    const waiting = new Set(passed.map(card => card.id))
    const ready = useMemo(() => mergeSameTitle(cards.filter(card => !waiting.has(card.id))), [cards, passed])
    const leftOut = useMemo(() => leftOutGroups(rows), [rows])
    const files = ready.reduce((sum, card) => sum + (needsAction(card.state) ? 0 : card.files), 0)
    const canValidate = files > 0 && !busy && !planning
    useShortcut({ key: 'Enter', ctrl: true }, () => void actions.validatePattern(), canValidate)
    useCommandHandler('sort.validate', () => void actions.validatePattern(), canValidate)
    const primary = useRef<HTMLButtonElement>(null)
    useEffect(() => { if (!primary.current?.disabled) primary.current?.focus(quietFocus) }, [])
    return <section className="stage stage-fill" aria-labelledby="groups-title">
        <StageHead id="groups-title" title={t(`groups.title.${mode}`, { count: ready.length })}
            lead={<><strong data-testid="files-total">{t('identities.files', { count: files })}</strong>. {t('groups.text')}</>} />
        <OtherKindLine />
        {passed.length > 0 && <p className="notice-line" role="status"><AlertTriangle size={16} strokeWidth={1.5} aria-hidden="true" />
            <span>{t('groups.passed', { count: passed.length })}<button type="button" className="link-button" onClick={actions.revisitPassed}>{t('groups.passed.answer')}</button></span></p>}
        <GroupList cards={ready} locale={locale} busy={busy} pick={pick} />
        <div className="stage-actions">
            <PrimaryAction label={t('files.validate')} keys={t('keys.primary')} onClick={() => void actions.validatePattern()} ref={primary}
                disabled={!canValidate} reason={files ? null : t('files.validate.allIgnored')} icon={CheckCircle2} busy={busy || planning} />
            {detail}
        </div>
        {leftOut.length > 0 && <LeftOutList groups={leftOut} locale={locale} busy={busy} />}
    </section>
}

const lineHeight = 88

function GroupList({ cards, locale, busy, pick }: { cards: GroupCard[]; locale: Locale; busy: boolean; pick: (card: GroupCard) => void }) {
    const { t } = locale
    // Every title shows when there is room; a long list keeps at least three lines in view and scrolls inside its frame.
    const size = frameSize(cards.map(() => lineHeight), 3 * lineHeight)
    return <div className="group-list" data-preview-frame style={size} onKeyDown={rovingKeys}>
        <VirtualList rows={cards} rowHeight={lineHeight} label={t('found.groupsLabel')}
            render={(card, index, top) => <GroupLine key={card.id} card={card} top={top} index={index} locale={locale} busy={busy} pick={pick} />} />
    </div>
}

/** One series or film: poster, title, counts. "Change" and "Leave out" show on hover or keyboard focus only. */
const GroupLine = memo(function GroupLine({ card, top, index, locale, busy, pick }: {
    card: GroupCard; top: number; index: number; locale: Locale; busy: boolean; pick: (card: GroupCard) => void
}) {
    const { t } = locale
    const leave = () => { for (const id of card.members ?? [card.id]) actions.leaveOutGroup(id) }
    const focus = usePreviewFocus(card.poster)
    return <div className="group-line" data-preview-line data-index={index} style={{ transform: `translateY(${top}px)` }} onContextMenu={event => openContextMenu(event, [
        { id: 'change', label: t('groups.change'), icon: Search, disabled: busy, run: () => pick(card) },
        { id: 'leave', label: t('found.leaveOut'), icon: EyeOff, disabled: busy, run: leave },
    ])}>
        <Poster src={card.poster} kind={card.kind} size="sm" preview />
        <div className="group-copy">
            <strong className="truncate">{card.title}{card.year ? <span className="year"> ({card.year})</span> : null}</strong>
            <span className="meta truncate">{card.state === 'searching' ? t('found.state.searching') : cardMeta(card, locale)}</span>
        </div>
        <span className="reveal">
            <Button size="sm" variant="ghost" data-roving disabled={busy} onClick={() => pick(card)} aria-label={`${t('groups.change')} · ${card.title}`} {...focus}>{t('groups.change')}</Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={leave} aria-label={`${t('found.leaveOut')} · ${card.title}`}>{t('found.leaveOut')}</Button>
        </span>
    </div>
})

function LeftOutList({ groups, locale, busy }: { groups: LeftOut[]; locale: Locale; busy: boolean }) {
    const { t } = locale
    const [open, setOpen] = useState(false)
    const files = groups.reduce((sum, group) => sum + group.files, 0)
    return <details className="disclosure quiet" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
        <summary><ChevronRight size={16} strokeWidth={1.5} aria-hidden="true" className="disclosure-chevron" />{t('found.ignoredLink', { count: files })}</summary>
        {open && <ul className="left-out" onKeyDown={rovingKeys}>{groups.slice(0, 300).map(group => <li key={group.id}>
            <span className="truncate">{group.title}</span>
            <span className="meta">{t('identities.files', { count: group.files })}</span>
            <span className="reveal"><Button size="sm" variant="ghost" data-roving disabled={busy} onClick={() => actions.putBackGroup(group.id)}
                aria-label={`${t('plan.putBack')} · ${group.title}`}>{t('plan.putBack')}</Button></span>
        </li>)}</ul>}
    </details>
}
