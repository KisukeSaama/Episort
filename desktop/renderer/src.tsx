import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { GroupChoice, MediaRow, Plan, Preferences, ReviewResult, RunEntry, ScanProgress, ScanResult, SeriesDetails, WorkspaceState } from '../shared/model.ts'
import { Button, FolderPicker, Modal, ProgressBar, bytes } from './components.tsx'
import { errorMessage, translator } from './i18n.ts'
import type { Localize } from './i18n.ts'
import { ScanTable } from './scan.tsx'
import { WorkspaceTree } from './workspace-tree.tsx'
import { HistoryTable } from './history.tsx'
import { groupFor } from '../domain/filename.ts'
import { choiceForRow, fileChoiceKey } from '../domain/episode-match.ts'
import { remainingScanRows } from '../domain/run-inventory.ts'
import { ExactPlan, Execution, IdentityReview } from './review.tsx'
import logo from '../../assets/branding/episort-logo.png'
import metadata from '../../package.json'
import './app.css'

const api = window.episort
const SettingsPane = lazy(() => import('./settings.tsx').then(module => ({ default: module.SettingsPane })))
type Page = 'scan' | 'history' | 'settings'
type Phase = 'scan' | 'identities' | 'plan' | 'execution'
type SourcePicker = 'folder' | 'files' | 'add-folder' | 'add-files'
const fallback: WorkspaceState = { root: null, selected: '', connected: false, connecting: false, inputs: 0, inputSelected: false, linkRevision: 0, total: null, available: null }

function App() {
    const [preferences, setPreferences] = useState<Preferences | null>(null)
    const [workspace, setWorkspace] = useState<WorkspaceState>(fallback)
    const [page, setPage] = useState<Page>('scan')
    const [phase, setPhase] = useState<Phase>('scan')
    const [scan, setScan] = useState<ScanResult | null>(null)
    const [rows, setRows] = useState<MediaRow[]>([])
    const edits = useRef(new Map<string, MediaRow>())
    const [selected, setSelected] = useState<string | null>(null)
    const [review, setReview] = useState<ReviewResult | null>(null)
    const [choices, setChoices] = useState(new Map<string, GroupChoice>())
    const [matchDetails, setMatchDetails] = useState(new Map<string, SeriesDetails>())
    const [plan, setPlan] = useState<Plan | null>(null)
    const [omitted, setOmitted] = useState<string[]>([])
    const [run, setRun] = useState<RunEntry | null>(null)
    const [lastExecution, setLastExecution] = useState<RunEntry | null>(null)
    const [historySelection, setHistorySelection] = useState<string | null>(null)
    const [history, setHistory] = useState<RunEntry[]>([])
    const [clearHistory, setClearHistory] = useState(false)
    const [undo, setUndo] = useState<Plan | null>(null)
    const [resume, setResume] = useState<Plan | null>(null)
    const [busy, setBusy] = useState(false)
    const [scanning, setScanning] = useState(false)
    const [notice, setNotice] = useState<unknown>(null)
    const [progress, setProgress] = useState<ScanProgress | null>(null)
    const seenLink = useRef(0)
    const [picker, setPicker] = useState<SourcePicker | null>(null)
    const [about, setAbout] = useState(false)
    const [dismissedSetup, setDismissedSetup] = useState(false)
    const executionResult = useRef<HTMLElement>(null)
    const language = preferences?.language ?? 'en'
    const t = useMemo(() => translator(language), [language])
    const l: Localize = useCallback((en, fr) => language === 'fr' ? fr : en, [language])
    const reset = useCallback(() => {
        setScan(null); setRows([]); setSelected(null); setReview(null); setChoices(new Map())
        setMatchDetails(new Map())
        edits.current.clear()
        setPlan(null); setOmitted([]); setRun(null); setLastExecution(null); setUndo(null); setResume(null); setPhase('scan')
    }, [])
    const refresh = useCallback(async (next?: Preferences) => {
        const [settings, state] = await Promise.all([next ?? api.preferences(), api.workspace()])
        setPreferences(settings)
        setWorkspace(state)
    }, [])
    useEffect(() => {
        void refresh().catch(setNotice)
        const stopWorkspace = api.onWorkspace(error => {
            setNotice(error)
            if (!error || error === 'SFTP_DISCONNECTED') reset()
            void refresh().catch(setNotice)
        })
        const stopProgress = api.onScanProgress(setProgress)
        const stopExecution = api.onExecution(setRun)
        return () => { stopWorkspace(); stopProgress(); stopExecution() }
    }, [refresh, reset])
    useEffect(() => {
        const media = matchMedia('(prefers-color-scheme: dark)')
        const apply = () => {
            document.documentElement.dataset.theme = preferences?.theme === 'system' || !preferences ? (media.matches ? 'dark' : 'light') : preferences.theme
        }
        document.documentElement.lang = language
        apply()
        media.addEventListener('change', apply)
        return () => media.removeEventListener('change', apply)
    }, [preferences, language])
    useEffect(() => {
        if (page === 'history') void api.history().then(setHistory).catch(setNotice)
    }, [page])
    useEffect(() => {
        if (page === 'scan' && phase === 'scan' && lastExecution) executionResult.current?.focus()
    }, [lastExecution, page, phase])
    const act = async (action: () => Promise<void>) => {
        setBusy(true); setNotice(null)
        try { await action() } catch (error) { setNotice(error) } finally { setBusy(false) }
    }
    async function startScan() {
        setPage('scan')
        reset(); setScanning(true); setProgress(null)
        await act(async () => {
            const result = JSON.parse(await api.scan()) as ScanResult
            setScan(result); setRows(result.rows)
            setSelected(result.rows.find(row => !row.ignored)?.path ?? null)
            const resolved = (result.matches ?? []).filter(match => match.automatic && match.details)
            setChoices(new Map(resolved.map(match => [match.group,
                { group: match.group, identity: match.details!.identity, order: 'aired', episodeGroup: '' }])))
            setMatchDetails(new Map(resolved.map(match => [match.group, match.details!])))
            const failures = result.matches?.filter(match => match.error)
            const failure = failures?.find(match => match.error?.startsWith('TMDB_HTTP_429'))?.error ?? failures?.[0]?.error
            if (failure) setNotice(failure)
        })
        setScanning(false)
    }
    useEffect(() => {
        if (!workspace.connected || !workspace.inputSelected || busy || workspace.linkRevision <= seenLink.current) return
        seenLink.current = workspace.linkRevision
        void startScan()
    }, [workspace.linkRevision, workspace.connected, workspace.inputSelected, busy])
    async function resetPreview() {
        await act(async () => {
            setWorkspace(await api.clearInputs())
            reset()
        })
    }
    const changeSettings = async (next?: Preferences) => {
        const current = await api.workspace()
        if (current.root !== workspace.root || current.connected !== workspace.connected
            || (next && (next.workspace !== preferences?.workspace || JSON.stringify(next.remote) !== JSON.stringify(preferences?.remote)))) reset()
        await refresh(next)
    }
    const confirmInput = async (directory: string) => {
        const current = picker === 'add-folder' ? await api.selectInputs([directory], true) : await api.selectFolder(directory)
        setWorkspace(current)
        setPicker(null)
        void startScan()
    }
    const confirmFiles = async (paths: string[]) => {
        const current = await api.selectInputs(paths, picker === 'add-files')
        setWorkspace(current)
        setPicker(null)
        void startScan()
    }
    const filePicker = picker === 'files' || picker === 'add-files' ? { load: api.mediaFiles, confirm: confirmFiles } : undefined
    async function openSourcePicker(mode: SourcePicker) {
        if (preferences?.workspace !== 'local') { setPicker(mode); return }
        let selected = false
        await act(async () => {
            const files = mode === 'files' || mode === 'add-files'
            const paths = await api.chooseLocalInputs(files)
            if (!paths.length) return
            const next = mode === 'folder' ? await api.selectFolder(paths[0]!)
                : await api.selectInputs(paths, mode.startsWith('add-'))
            setWorkspace(next)
            selected = true
        })
        if (selected) await startScan()
    }
    function updateRow(path: string, patch: Partial<MediaRow>) {
        updateRows(new Map([[path, patch]]))
    }
    function updateRows(patches: Map<string, Partial<MediaRow>>) {
        const updates = new Map<string, MediaRow>()
        for (const row of rows) {
            const patch = patches.get(row.path)
            if (!patch) continue
            const original = edits.current.get(row.path) ?? row
            const update = { ...original, ...patch }
            update.group = groupFor(update)
            if (update.group !== original.group && patch.manualEpisode === undefined) update.manualEpisode = 0
            updates.set(update.path, update)
            edits.current.set(update.path, update)
        }
        setRows(current => current.map(row => updates.get(row.path) ?? row))
        setPlan(null)
    }
    function selectMatch(choice: GroupChoice, details: SeriesDetails, paths?: string[], assignments?: Map<string, number>) {
        const keys = paths ? paths.map(fileChoiceKey) : [choice.group]
        const targetPaths = paths && new Set(paths)
        const replacedFileKeys: string[] = []
        const patches = new Map<string, Partial<MediaRow>>()
        for (const row of rows) {
            if (targetPaths ? !targetPaths.has(row.path) : row.group !== choice.group) continue
            const previous = choiceForRow(choices, row)
            const manualEpisode = assignments?.get(row.path)
            if (manualEpisode !== undefined) patches.set(row.path, { manualEpisode })
            else if (row.manualEpisode && (previous?.identity.id !== choice.identity.id
                || previous.identity.kind !== choice.identity.kind || previous.episodeGroup !== choice.episodeGroup
                || previous.order !== choice.order)) patches.set(row.path, { manualEpisode: 0 })
            if (!paths) replacedFileKeys.push(fileChoiceKey(row.path))
        }
        if (patches.size) updateRows(patches)
        setChoices(current => {
            const next = new Map(current)
            for (const key of replacedFileKeys) next.delete(key)
            for (const key of keys) next.set(key, { ...choice, group: key })
            return next
        })
        setMatchDetails(current => {
            const next = new Map(current)
            for (const key of replacedFileKeys) next.delete(key)
            for (const key of keys) next.set(key, details)
            return next
        })
        setPlan(null)
    }
    function clearMatch(row: MediaRow) {
        const pathKey = fileChoiceKey(row.path)
        const key = choices.has(pathKey) ? pathKey : row.group
        const patches = new Map<string, Partial<MediaRow>>()
        for (const item of rows) {
            if (item.manualEpisode && choiceForRow(choices, item)?.group === key) patches.set(item.path, { manualEpisode: 0 })
        }
        if (patches.size) updateRows(patches)
        setChoices(current => { const result = new Map(current); result.delete(key); return result })
        setMatchDetails(current => { const result = new Map(current); result.delete(key); return result })
        setPlan(null)
    }
    async function approvePattern() {
        if (!scan) return
        await act(async () => {
            const validated = JSON.parse(await api.validatePattern(scan.id, JSON.stringify([...edits.current.values()]))) as ReviewResult
            setReview(validated); setRows(validated.rows); setOmitted([])
            const groups = new Set(validated.rows.flatMap(row => [row.group, fileChoiceKey(row.path)]))
            const applicable = new Map([...choices].filter(([group]) => groups.has(group)))
            setChoices(applicable)
            if (validated.rows.some(row => !row.ignored && !choiceForRow(applicable, row))) {
                setPhase('identities')
                return
            }
            const operationPlan = await api.plan(validated.id, [...applicable.values()], [])
            setPlan(operationPlan)
            setPhase('plan')
        })
    }
    async function buildPlan(skipped = omitted) {
        if (!review) return
        await act(async () => {
            const operationPlan = await api.plan(review.id, [...choices.values()], skipped)
            setOmitted(skipped); setPlan(operationPlan); setPhase('plan')
        })
    }
    async function execute() {
        if (!plan) return
        await act(async () => {
            setPhase('execution'); setRun(null); setLastExecution(null)
            try {
                const result = await api.execute(plan.id)
                reconcileRows(result)
                setLastExecution(result)
                await api.workspace().then(setWorkspace).catch(setNotice)
            } finally {
                setRun(null)
                setPlan(null)
                setOmitted([])
                setReview(null)
                setPhase('scan')
            }
        })
    }
    function reconcileRows(result: RunEntry) {
        const remaining = remainingScanRows(rows, result)
        if (remaining === rows) return
        const paths = new Set(remaining.map(row => row.path))
        for (const path of edits.current.keys()) {
            if (!paths.has(path)) edits.current.delete(path)
        }
        setScan(current => current && ({ ...current, rows: remainingScanRows(current.rows, result) }))
        setRows(remaining)
        if (selected && !paths.has(selected)) setSelected(remaining.find(row => !row.ignored)?.path ?? null)
    }
    useEffect(() => {
        function shortcuts(event: KeyboardEvent) {
            if (event.defaultPrevented || document.querySelector('dialog[open]') || busy) return
            if (event.ctrlKey && event.code === 'KeyQ') {
                event.preventDefault()
                void api.quit().catch(setNotice)
            } else if (event.ctrlKey && ['Digit1', 'Digit2', 'Digit3'].includes(event.code)) {
                event.preventDefault()
                setPage(event.code === 'Digit1' ? 'scan' : event.code === 'Digit2' ? 'history' : 'settings')
            } else if (event.ctrlKey && event.code === 'KeyO' && workspace.connected) {
                event.preventDefault()
                void openSourcePicker(event.shiftKey ? 'files' : 'folder')
            } else if (event.key === 'F5' && page === 'scan' && workspace.inputSelected) {
                event.preventDefault()
                void startScan()
            } else if (event.ctrlKey && event.key === 'Enter' && page === 'scan' && rows.length && phase === 'scan') {
                event.preventDefault()
                void approvePattern()
            }
        }
        document.addEventListener('keydown', shortcuts)
        return () => document.removeEventListener('keydown', shortcuts)
    })
    const steps = t('scan.workflow.steps').split('|')
    const step = phase === 'execution' || lastExecution?.status === 'finished' && !rows.length ? 4 : phase === 'plan' ? 3
        : phase === 'identities' || progress?.matching && scanning ? 2 : scan ? 3 : scanning ? 1 : 0
    const nav = [
        { id: 'scan', glyph: '⌕', title: t('nav.scan') },
        { id: 'history', glyph: '↻', title: t('nav.history') },
        { id: 'settings', glyph: '⚙', title: t('settings.button') },
    ] as const
    const visibleWorkspace = workspace.inputs > 1 ? `${workspace.inputs} ${l('inputs', 'sources')}` : workspace.selected || workspace.root || t('workspace.chip.empty')
    const workflowBanner = <section className="banner">
        <div className="steps">{steps.map((label, index) => <span key={label} aria-current={index === step ? 'step' : undefined}>
            {index === 0 && step === 0 ? <button type="button" className="workflow-step" disabled={!workspace.connected || busy}
                onClick={() => setPicker('folder')}><b>1</b>{label}</button> : <><b>{index + 1}</b>{label}</>}
        </span>)}</div>
        <p className="muted">{t('scan.safety.banner')}</p>
    </section>
    return <div className="app-shell">
        <header className="top-bar">
            <div className="top-navigation">
            <Menu title={t('menu.file')}>
                <Button disabled={busy || !workspace.connected} onClick={() => void openSourcePicker('folder')}>{t('top.action.loadFolder')}</Button>
                <Button disabled={busy || !workspace.connected} onClick={() => void openSourcePicker('files')}>{t('top.action.loadFiles')}</Button>
                <hr />
                <Button disabled={busy || !workspace.connected || !workspace.inputSelected} onClick={() => void openSourcePicker('add-folder')}>{t('top.action.addFolder')}</Button>
                <Button disabled={busy || !workspace.connected || !workspace.inputSelected} onClick={() => void openSourcePicker('add-files')}>{t('top.action.addFiles')}</Button>
                <hr />
                <Button disabled={busy} onClick={() => void api.quit().catch(setNotice)}>{t('menu.quit')}</Button>
            </Menu>
            <Menu title={t('menu.analysis')}>
                <Button disabled={busy || !workspace.inputSelected} onClick={() => void startScan()}>{t('top.action.reanalyze')}</Button>
                <Button disabled={busy || !workspace.inputSelected} onClick={() => void resetPreview()}>{t('top.action.reset')}</Button>
                <hr />
                <Button disabled={busy || !rows.length || phase !== 'scan'} onClick={() => void approvePattern()}>{t('primary.action.reviewPlan')}</Button>
            </Menu>
            <Menu title={t('menu.view')}>{nav.map(item => <Button key={item.id} disabled={busy} onClick={() => setPage(item.id)}>{item.title}</Button>)}</Menu>
            <Menu title={t('menu.help')}><Button onClick={() => setAbout(true)}>{t('menu.about')}</Button></Menu>
            <Button className="workspace-chip" title={visibleWorkspace} disabled={busy || !preferences} onClick={() => {
                if (workspace.connected) setPicker('folder')
                else setPage('settings')
            }}>{visibleWorkspace}</Button>
            </div>
            <div className="top-actions">
                <Button disabled={busy || !workspace.inputSelected || page !== 'scan'} onClick={() => void startScan()}>{t('top.action.reanalyze')}</Button>
                <Button disabled={busy || !workspace.inputSelected || page !== 'scan'} onClick={() => void resetPreview()}>{t('top.action.reset')}</Button>
                {workspace.connected && page === 'scan' && <Menu title={t('top.action.load') + ' ▾'}>
                    <Button disabled={busy} onClick={() => void openSourcePicker('folder')}>{t('top.action.loadFolder')}</Button>
                    <Button disabled={busy} onClick={() => void openSourcePicker('files')}>{t('top.action.loadFiles')}</Button>
                    <hr />
                    <Button disabled={busy || !workspace.inputSelected} onClick={() => void openSourcePicker('add-folder')}>{t('top.action.addFolder')}</Button>
                    <Button disabled={busy || !workspace.inputSelected} onClick={() => void openSourcePicker('add-files')}>{t('top.action.addFiles')}</Button>
                </Menu>}
                <Button primary disabled={busy || !rows.length || page !== 'scan' || phase !== 'scan'} onClick={() => void approvePattern()}>{t('primary.action.reviewPlan')}</Button>
            </div>
        </header>
        <aside className="sidebar">
            <div className="brand"><img src={logo} alt="" /><span>Episort</span></div>
            <div className="section-heading">Navigation</div>
            <nav aria-label="Navigation">{nav.map(item => <button key={item.id} type="button" className="nav-item" aria-label={item.title} title={item.title}
                aria-current={page === item.id ? 'page' : undefined} disabled={busy} onClick={() => setPage(item.id)}>
                <span aria-hidden="true">{item.glyph}</span><span>{item.title}</span>
            </button>)}</nav>
            <WorkspaceTree key={JSON.stringify([workspace.root, preferences?.workspace, preferences?.remote?.host])} workspace={workspace} l={l} t={t} />
            <div className="storage">
                <div className="section-heading">{l('Storage', 'Stockage')}</div>
                {workspace.total && workspace.available !== null ? <>
                    <progress aria-label={l('Used storage', 'Stockage utilisé')} value={Math.max(0, workspace.total - workspace.available)} max={workspace.total} />
                    <span className="mono">{bytes(workspace.available)} / {bytes(workspace.total)}</span>
                </> : <span>—</span>}
            </div>
        </aside>
        <main className="content">
            <div className="screen screen-entry" key={page === 'scan' ? phase : page}>
                {notice !== null && <p className="banner error" role="alert">{errorMessage(notice, l)}</p>}
                {page === 'settings' && preferences && <Suspense fallback={<progress aria-label={t('settings.button')} />}>
                    <SettingsPane preferences={preferences} workspace={workspace} change={changeSettings} localize={l} t={t}
                        loadInput={() => void openSourcePicker('folder')} />
                </Suspense>}
                {page === 'history' && <>
                    {!undo && !resume && <HistoryTable entries={history} initialSelected={historySelection} connected={workspace.connected} busy={busy} language={language} l={l} t={t}
                        clear={() => setClearHistory(true)} restore={id => void act(async () => setUndo(await api.rollbackPlan(id)))}
                        resume={id => void act(async () => setResume(await api.resumePlan(id)))} />}
                    {undo && <ExactPlan plan={undo} root={workspace.root} rollback busy={busy} l={l} t={t} back={() => setUndo(null)}
                        omit={null} omitted={[]} approve={() => act(async () => {
                            const result = await api.rollback(undo.id)
                            setUndo(null); setRun(result); setHistory(await api.history())
                        })} />}
                    {resume && <ExactPlan plan={resume} root={workspace.root} rollback={false} busy={busy} l={l} t={t} back={() => setResume(null)}
                        omit={null} omitted={[]} approve={() => act(async () => {
                            const result = await api.execute(resume.id)
                            reconcileRows(result)
                            setRun(result); setResume(null); setHistory(await api.history())
                            await api.workspace().then(setWorkspace).catch(setNotice)
                        })} />}
                    {run && <Execution run={run} l={l} />}
                </>}
                {page === 'scan' && <>
                    {phase !== 'scan' && <><h1 className="section-heading">{t('scan.heading')}</h1>{workflowBanner}</>}
                    {workspace.connecting && <p className="banner" role="status">{l('Connecting to the saved server…', 'Connexion au serveur enregistré…')}</p>}
                    {phase === 'scan' && <>
                        {lastExecution && <section ref={executionResult} tabIndex={-1}
                            className={`banner execution-result ${lastExecution.status === 'finished' ? 'success' : 'error'}`}
                            role={lastExecution.status === 'finished' ? 'status' : 'alert'}>
                            <div>
                                <h2>{lastExecution.status === 'finished' ? l('Plan applied', 'Plan appliqué') : l('Execution stopped', 'Exécution arrêtée')}</h2>
                                <p>{l(`Operations completed: ${lastExecution.completed.length} / ${lastExecution.operations.length}.`,
                                    `Opérations effectuées : ${lastExecution.completed.length} / ${lastExecution.operations.length}.`)}</p>
                                {lastExecution.error && <p>{errorMessage(lastExecution.error, l)}</p>}
                            </div>
                            <div className="actions">
                                <Button onClick={() => {
                                    setHistorySelection(lastExecution.id)
                                    setRun(null)
                                    setPage('history')
                                }}>{l('View in history', 'Voir dans l’historique')}</Button>
                                <Button onClick={() => setLastExecution(null)}>{l('Dismiss', 'Fermer')}</Button>
                            </div>
                        </section>}
                        <ScanTable key={scan?.id} scan={scan} rows={rows} selected={selected} select={setSelected} update={updateRow}
                            choices={choices} details={matchDetails} selectMatch={selectMatch} clearMatch={clearMatch}
                            workflow={workflowBanner} remote={preferences?.workspace === 'sftp'} l={l} t={t} />
                        {!!rows.length && <p className="muted">{l('Review the groups, seasons, episodes and ignored files before validating.', 'Vérifiez les groupes, saisons, épisodes et fichiers ignorés avant de valider.')}</p>}
                    </>}
                    {phase === 'identities' && review && <IdentityReview review={review} choices={choices} l={l} t={t} setChoices={setChoices} knownDetails={matchDetails} onDetails={setMatchDetails}
                        buildPlan={buildPlan} busy={busy} edit={row => { setSelected(row?.path ?? null); setPhase('scan'); setPlan(null) }} />}
                    {phase === 'plan' && plan && <ExactPlan key={plan.id} plan={plan} root={workspace.root} rollback={false} busy={busy} l={l} t={t}
                        approve={execute} back={() => { setPhase('scan'); setPlan(null) }} omitted={[]}
                        resolve={(source, resolution) => void act(async () => setPlan(await api.resolveConflict(plan.id, source, resolution)))}
                        omit={source => void buildPlan([...omitted, source])} />}
                    {phase === 'execution' && (run ? <Execution run={run} l={l} /> : <ProgressBar label={l('Applying plan', 'Application du plan')} />)}
                </>}
            </div>
        </main>
        <Modal open={scanning} title={t('loading.eyebrow')} className="loading-dialog" close={() => void api.cancelScan().catch(setNotice)}>
            <p role="status">{t(progress?.matching ? 'loading.scan.tmdb' : 'loading.scan')}</p>
            {!!progress?.matching?.retryAt && progress.matching.retryAt > Date.now() && <p className="muted" role="status">
                {l('TMDB has reached its request limit. Matching will resume when the gateway allows it.',
                    'TMDB a atteint sa limite de requêtes. Les correspondances reprendront dès que la passerelle le permettra.')}
            </p>}
            <ProgressBar label={t(progress?.matching ? 'loading.scan.tmdb' : 'loading.scan')}
                {...(progress?.matching ? { value: progress.matching.done, max: progress.matching.total } : {})} />
            <p data-testid="scan-progress" className="caption mono">{progress?.matching ? `${progress.matching.done} / ${progress.matching.total}`
                : progress ? `${progress.files} ${l('files', 'fichiers')} · ${progress.directories} ${l('folders', 'dossiers')}` : '—'}</p>
            <div className="actions"><Button onClick={() => void api.cancelScan().catch(setNotice)}>{t('loading.cancel')}</Button>
                <span className="muted">{t('loading.cancel.hint')}</span></div>
        </Modal>
        {preferences && page === 'scan' && !workspace.connected && !workspace.connecting && !dismissedSetup && <Modal title={l('Setup required', 'Configuration requise')} close={() => setDismissedSetup(true)}>
            <p>{preferences.workspace === 'sftp' ? l('Connect the saved SFTP workspace.', 'Connectez l’espace de travail SFTP enregistré.') : t('settings.required.status')}</p>
            <div className="actions"><Button primary onClick={() => { setDismissedSetup(true); setPage('settings') }}>{l('Open settings', 'Ouvrir les paramètres')}</Button></div>
        </Modal>}
        {picker && <FolderPicker key={picker} initial={workspace.selected} remote={false} localize={l} load={api.folders}
            confirm={confirmInput} close={() => setPicker(null)} {...(filePicker ? { chooseFiles: filePicker } : {})} />}
        <Modal open={about} title={l('About Episort', 'À propos d’Episort')} close={() => setAbout(false)}>
            <div className="brand"><img src={logo} alt="" />Episort {metadata.version}</div>
            <p>{l('Organize series and films using an exact operation plan.', 'Organisez les séries et les films à l’aide d’un plan d’opérations exact.')}</p>
            <div className="actions end"><Button onClick={() => setAbout(false)}>{l('Close', 'Fermer')}</Button></div>
        </Modal>
        <Modal open={clearHistory} title={t('history.clear.button')} close={() => setClearHistory(false)}>
            <p>{t('history.clear.confirmation')}</p>
            <div className="actions end"><Button onClick={() => setClearHistory(false)}>{l('Cancel', 'Annuler')}</Button>
                <Button primary onClick={() => { setClearHistory(false); void act(async () => { await api.clearHistory(); setHistory([]); setRun(null) }) }}>
                    {t('history.clear.confirm.button')}</Button></div>
        </Modal>
    </div>
}

function Menu({ title, children }: { title: string; children: React.ReactNode }) {
    const ref = useRef<HTMLDetailsElement>(null)
    useEffect(() => {
        const close = (event: PointerEvent) => {
            if (ref.current?.open && !ref.current.contains(event.target as Node)) ref.current.open = false
        }
        document.addEventListener('pointerdown', close)
        return () => document.removeEventListener('pointerdown', close)
    }, [])
    return <details name="episort-top-menu" ref={ref} className="menu" onClick={event => {
        if ((event.target as HTMLElement).closest('button')) event.currentTarget.open = false
    }} onKeyDown={event => {
        if (event.key === 'Escape' && event.currentTarget.open) {
            event.currentTarget.open = false
            event.currentTarget.querySelector('summary')?.focus()
            event.stopPropagation()
        }
    }}><summary>{title}</summary><div className="widget">{children}</div></details>
}

createRoot(document.getElementById('root')!).render(<App />)
