import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { GroupChoice, MediaRow, Plan, Preferences, ReviewResult, RunEntry, ScanProgress, ScanResult, WorkspaceState } from '../shared/model.ts'
import { Button, Empty, FolderPicker, Modal, bytes } from './components.tsx'
import { errorMessage, translator } from './i18n.ts'
import type { Localize } from './i18n.ts'
import { ScanTable } from './scan.tsx'
import { ExactPlan, Execution, IdentityReview } from './review.tsx'
import logo from '../../assets/branding/episort-logo.png'
import metadata from '../../package.json'
import './app.css'

const api = window.episort
const SettingsPane = lazy(() => import('./settings.tsx').then(module => ({ default: module.SettingsPane })))
type Page = 'scan' | 'history' | 'settings'
type Phase = 'scan' | 'identities' | 'plan' | 'execution'
const fallback: WorkspaceState = { root: null, selected: '', connected: false, connecting: false, inputs: 0, total: null, available: null }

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
    const [plan, setPlan] = useState<Plan | null>(null)
    const [omitted, setOmitted] = useState<string[]>([])
    const [run, setRun] = useState<RunEntry | null>(null)
    const [history, setHistory] = useState<RunEntry[]>([])
    const [historyQuery, setHistoryQuery] = useState('')
    const [clearHistory, setClearHistory] = useState(false)
    const [undo, setUndo] = useState<Plan | null>(null)
    const [resume, setResume] = useState<Plan | null>(null)
    const [busy, setBusy] = useState(false)
    const [scanning, setScanning] = useState(false)
    const [notice, setNotice] = useState<unknown>(null)
    const [progress, setProgress] = useState<ScanProgress | null>(null)
    const [picker, setPicker] = useState<'folder' | 'files' | 'add-folder' | 'add-files' | null>(null)
    const [about, setAbout] = useState(false)
    const [dismissedSetup, setDismissedSetup] = useState(false)
    const language = preferences?.language ?? 'en'
    const t = useMemo(() => translator(language), [language])
    const l: Localize = useCallback((en, fr) => language === 'fr' ? fr : en, [language])
    const reset = useCallback(() => {
        setScan(null); setRows([]); setSelected(null); setReview(null); setChoices(new Map())
        edits.current.clear()
        setPlan(null); setOmitted([]); setRun(null); setUndo(null); setResume(null); setPhase('scan')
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
    const act = async (action: () => Promise<void>) => {
        setBusy(true); setNotice(null)
        try { await action() } catch (error) { setNotice(error) } finally { setBusy(false) }
    }
    async function startScan() {
        reset(); setScanning(true); setProgress(null)
        await act(async () => {
            const result = JSON.parse(await api.scan()) as ScanResult
            setScan(result); setRows(result.rows)
        })
        setScanning(false)
    }
    const changeSettings = async (next?: Preferences) => {
        const current = await api.workspace()
        if (current.root !== workspace.root || current.connected !== workspace.connected
            || (next && (next.workspace !== preferences?.workspace || JSON.stringify(next.remote) !== JSON.stringify(preferences?.remote)))) reset()
        await refresh(next)
    }
    const confirmInput = async (directory: string) => {
        const current = picker === 'add-folder' ? await api.selectInputs([directory], true) : await api.selectFolder(directory)
        reset(); setWorkspace(current); setPage('scan')
    }
    const confirmFiles = useCallback(async (paths: string[]) => {
        const current = await api.selectInputs(paths, picker === 'add-files')
        reset(); setWorkspace(current); setPage('scan')
    }, [picker, reset])
    const filePicker = useMemo(() => picker === 'files' || picker === 'add-files'
        ? { load: api.mediaFiles, confirm: confirmFiles } : undefined, [picker, confirmFiles])
    function updateRow(path: string, patch: Partial<MediaRow>) {
        const original = rows.find(item => item.path === path)
        if (!original) return
        const update = { ...original, ...patch }
        edits.current.set(path, update)
        setRows(current => current.map(item => item.path === path ? update : item))
        setPlan(null)
    }
    async function approvePattern() {
        if (!scan) return
        await act(async () => {
            const validated = JSON.parse(await api.validatePattern(scan.id, JSON.stringify([...edits.current.values()]))) as ReviewResult
            setReview(validated); setRows(validated.rows); setPhase('identities'); setOmitted([])
            const groups = new Set(validated.rows.map(row => row.group))
            setChoices(current => new Map([...current].filter(([group]) => groups.has(group))))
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
            setPhase('execution'); setRun(null)
            try { setRun(await api.execute(plan.id)) } catch (error) { setPhase('plan'); throw error }
        })
    }
    const steps = t('scan.workflow.steps').split('|')
    const step = phase === 'execution' ? 4 : phase === 'plan' ? 3 : phase === 'identities' ? 2 : scan || scanning ? 1 : 0
    const nav = [
        { id: 'scan', glyph: '⌕', title: t('nav.scan') },
        { id: 'history', glyph: '↻', title: t('nav.history') },
        { id: 'settings', glyph: '⚙', title: t('settings.button') },
    ] as const
    const visibleWorkspace = workspace.inputs > 1 ? `${workspace.inputs} ${l('inputs', 'sources')}` : workspace.selected || workspace.root || t('workspace.chip.empty')
    const historyLabel = (entry: RunEntry) => entry.summary === 'SCAN_COMPLETED' ? t('history.event.scanCompleted')
        : entry.summary === 'SCAN_FAILED' ? t('history.event.scanFailed') : entry.summary ?? runStatus(entry.status, l)
    const visibleHistory = page === 'history' ? history.filter(entry => {
        const query = historyQuery.trim().toLowerCase()
        return !query || (historyLabel(entry) + ' ' + entry.date).toLowerCase().includes(query)
            || entry.operations.some(item => (item.source + ' ' + item.destination).toLowerCase().includes(query))
    }) : []
    return <div className="app-shell">
        <header className="top-bar">
            <Menu title={l('File', 'Fichier')}><Button disabled={busy || !workspace.connected} onClick={() => setPicker('folder')}>{l('Choose input folder', 'Choisir le dossier d’entrée')}</Button>
                <Button disabled={busy || !workspace.connected} onClick={() => setPicker('files')}>{l('Load files', 'Charger des fichiers')}</Button>
                <Button disabled={busy || !workspace.connected} onClick={() => setPicker('add-folder')}>{l('Add folder', 'Ajouter un dossier')}</Button>
                <Button disabled={busy || !workspace.connected} onClick={() => setPicker('add-files')}>{l('Add files', 'Ajouter des fichiers')}</Button>
                <Button disabled={busy} onClick={() => setPage('settings')}>{t('settings.button')}</Button></Menu>
            <Menu title={l('Analysis', 'Analyse')}><Button disabled={busy || !workspace.connected} onClick={() => void startScan()}>{l('Scan', 'Analyser')}</Button>
                <Button disabled={busy || !scan || phase !== 'scan'} onClick={() => void approvePattern()}>{l('Validate pattern', 'Valider le motif')}</Button></Menu>
            <Menu title={l('View', 'Affichage')}>{nav.map(item => <Button key={item.id} disabled={busy} onClick={() => setPage(item.id)}>{item.title}</Button>)}</Menu>
            <Menu title={l('Help', 'Aide')}><Button onClick={() => setAbout(true)}>{l('About Episort', 'À propos d’Episort')}</Button></Menu>
            <Button className="workspace-chip" title={visibleWorkspace} disabled={busy || !preferences} onClick={() => {
                if (workspace.connected) setPicker('folder')
                else setPage('settings')
            }}>{visibleWorkspace}</Button>
            <div className="top-actions">
                <Button disabled={busy || !scan || page !== 'scan'} onClick={() => void startScan()}>{l('Rescan', 'Réanalyser')}</Button>
                <Button disabled={busy || !scan || page !== 'scan'} onClick={reset}>{l('Reset', 'Réinitialiser')}</Button>
                <Button primary disabled={busy || !workspace.connected || page !== 'scan'} onClick={() => void startScan()}>{l('Scan', 'Analyser')}</Button>
                <Button disabled={busy || !plan || page !== 'scan' || phase === 'execution'} onClick={() => setPhase('plan')}>{l('View plan', 'Voir le plan')}</Button>
            </div>
        </header>
        <aside className="sidebar">
            <div className="brand"><img src={logo} alt="" /><span>Episort</span></div>
            <div className="section-heading">Navigation</div>
            <nav aria-label="Navigation">{nav.map(item => <button key={item.id} type="button" className="nav-item"
                aria-current={page === item.id ? 'page' : undefined} disabled={busy} onClick={() => setPage(item.id)}>
                <span aria-hidden="true">{item.glyph}</span><span>{item.title}</span>
            </button>)}</nav>
            <div className="storage">
                <div className="section-heading">{l('Storage', 'Stockage')}</div>
                {workspace.total && workspace.available !== null ? <>
                    <progress aria-label={l('Used storage', 'Stockage utilisé')} value={Math.max(0, workspace.total - workspace.available)} max={workspace.total} />
                    <span className="mono">{bytes(workspace.available)} / {bytes(workspace.total)}</span>
                </> : <span>—</span>}
            </div>
        </aside>
        <main className="content">
            <div className="screen">
                {notice !== null && <p className="banner error" role="alert">{errorMessage(notice, l)}</p>}
                {page === 'settings' && preferences && <Suspense fallback={<progress aria-label={t('settings.button')} />}>
                    <SettingsPane preferences={preferences} workspace={workspace} change={changeSettings} localize={l} t={t} />
                </Suspense>}
                {page === 'history' && <>
                    <h1 className="section-heading">{t('history.heading')}</h1>
                    <p className="banner">{t('history.banner')}</p>
                    <div className="toolbar">
                        <input type="search" aria-label={t('history.searchPlaceholder')} placeholder={t('history.searchPlaceholder')}
                            value={historyQuery} onChange={event => setHistoryQuery(event.target.value)} />
                        <Button disabled={busy || !history.length} onClick={() => setClearHistory(true)}>{t('history.clear.button')}</Button>
                    </div>
                    {!visibleHistory.length && <Empty title={history.length ? l('No matching runs', 'Aucune opération correspondante') : t('history.empty.title')}
                        {...(!history.length ? { hint: t('history.empty.hint') } : {})} />}
                    {visibleHistory.map(entry => <section key={entry.id} className="widget row-list">
                        <h2>{new Date(entry.date).toLocaleString(language)}</h2>
                        <p>{entry.operations.length ? `${entry.completed.length} / ${entry.operations.length} · ` : ''}{historyLabel(entry)}</p>
                        {entry.metrics && Object.entries(entry.metrics).map(([key, value]) => <p className="muted" key={key}>{key} · {value}</p>)}
                        {entry.error && <p className="error">{errorMessage(entry.error, l)}</p>}
                        <Button disabled={busy || !workspace.connected || entry.status === 'undone' || (!entry.completed.length && !entry.pending)
                            || entry.operations.some(item => item.action === 'trash' || item.action === 'delete')}
                            onClick={() => void act(async () => setUndo(await api.rollbackPlan(entry.id)))}>{t('history.rollback.button')}</Button>
                        {entry.operations.length > 0 && ['failed', 'running'].includes(entry.status) && <Button disabled={busy || !workspace.connected}
                            onClick={() => void act(async () => setResume(await api.resumePlan(entry.id)))}>{l('Review and resume', 'Vérifier et reprendre')}</Button>}
                        <details><summary>{t('plan.dialog.title')}</summary>{entry.operations.map(operation =>
                            <p key={operation.source} className="mono">{operation.source} → {operation.destination}</p>)}</details>
                    </section>)}
                    {undo && <ExactPlan plan={undo} root={workspace.root} rollback busy={busy} l={l} t={t} back={() => setUndo(null)}
                        omit={null} omitted={[]} approve={() => act(async () => {
                            const result = await api.rollback(undo.id)
                            setUndo(null); setRun(result); setHistory(await api.history())
                        })} />}
                    {resume && <ExactPlan plan={resume} root={workspace.root} rollback={false} busy={busy} l={l} t={t} back={() => setResume(null)}
                        omit={null} omitted={[]} approve={() => act(async () => {
                            setRun(await api.execute(resume.id)); setResume(null); setHistory(await api.history())
                        })} />}
                    {run && <Execution run={run} l={l} />}
                </>}
                {page === 'scan' && <>
                    <h1 className="section-heading">{t('scan.heading')}</h1>
                    <section className="banner">
                        <div className="steps">{steps.map((label, index) => <span key={label} aria-current={index === step ? 'step' : undefined}><b>{index + 1}</b>{label}</span>)}</div>
                        <p className="muted">{t('scan.safety.banner')}</p>
                    </section>
                    {workspace.connecting && <p className="banner" role="status">{l('Connecting to the saved server…', 'Connexion au serveur enregistré…')}</p>}
                    {scanning && <div className="banner row-list" role="status">
                        <h2>{l('Scanning files', 'Analyse des fichiers')}</h2>
                        <progress aria-label={l('Scanning files', 'Analyse des fichiers')} />
                        <p data-testid="scan-progress">{progress ? `${progress.files} ${l('files', 'fichiers')} · ${progress.directories} ${l('folders', 'dossiers')}` : '—'}</p>
                        <Button onClick={() => void api.cancelScan().catch(setNotice)}>{l('Cancel scan', 'Annuler l’analyse')}</Button>
                    </div>}
                    {phase === 'scan' && <>
                        <ScanTable scan={scan} rows={rows} selected={selected} select={setSelected} update={updateRow}
                            choices={choices} remote={preferences?.workspace === 'sftp'} l={l} t={t} />
                        <div className="actions end">
                            <Button disabled={!workspace.connected || busy} onClick={() => setPicker('folder')}>{steps[0]}</Button>
                            <Button primary disabled={busy || !rows.length || rows.every(row => row.ignored)}
                                onClick={() => void approvePattern()}>{l('Validate pattern', 'Valider le motif')}</Button>
                        </div>
                        {!!rows.length && <p className="muted">{l('Review the groups, seasons, episodes and ignored files before validating.', 'Vérifiez les groupes, saisons, épisodes et fichiers ignorés avant de valider.')}</p>}
                    </>}
                    {phase === 'identities' && review && <IdentityReview review={review} choices={choices} l={l} t={t} setChoices={setChoices}
                        buildPlan={buildPlan} busy={busy} edit={row => { setSelected(row?.path ?? null); setPhase('scan'); setPlan(null) }} />}
                    {phase === 'plan' && plan && <ExactPlan key={plan.id} plan={plan} root={workspace.root} rollback={false} busy={busy} l={l} t={t}
                        approve={execute} back={() => { setPhase('identities'); setPlan(null) }} omitted={[]}
                        resolve={(source, resolution) => void act(async () => setPlan(await api.resolveConflict(plan.id, source, resolution)))}
                        omit={source => void buildPlan([...omitted, source])} />}
                    {phase === 'execution' && (run ? <Execution run={run} l={l} /> : <progress aria-label={l('Applying plan', 'Application du plan')} />)}
                </>}
            </div>
        </main>
        {preferences && page === 'scan' && !workspace.connected && !workspace.connecting && !dismissedSetup && <Modal title={l('Setup required', 'Configuration requise')} close={() => setDismissedSetup(true)}>
            <p>{preferences.workspace === 'sftp' ? l('Connect the saved SFTP workspace.', 'Connectez l’espace de travail SFTP enregistré.') : t('settings.required.status')}</p>
            <div className="actions"><Button primary onClick={() => { setDismissedSetup(true); setPage('settings') }}>{l('Open settings', 'Ouvrir les paramètres')}</Button></div>
        </Modal>}
        {picker && <FolderPicker key={picker} initial={workspace.selected} remote={false} localize={l} load={api.folders}
            confirm={confirmInput} close={() => setPicker(null)} {...(filePicker ? { chooseFiles: filePicker } : {})} />}
        {about && <Modal title={l('About Episort', 'À propos d’Episort')} close={() => setAbout(false)}>
            <div className="brand"><img src={logo} alt="" />Episort {metadata.version}</div>
            <p>{l('Organize series and films using an exact operation plan.', 'Organisez les séries et les films à l’aide d’un plan d’opérations exact.')}</p>
            <div className="actions end"><Button onClick={() => setAbout(false)}>{l('Close', 'Fermer')}</Button></div>
        </Modal>}
        {clearHistory && <Modal title={t('history.clear.button')} close={() => setClearHistory(false)}>
            <p>{t('history.clear.confirmation')}</p>
            <div className="actions end"><Button onClick={() => setClearHistory(false)}>{l('Cancel', 'Annuler')}</Button>
                <Button primary onClick={() => { setClearHistory(false); void act(async () => { await api.clearHistory(); setHistory([]); setRun(null) }) }}>
                    {t('history.clear.confirm.button')}</Button></div>
        </Modal>}
    </div>
}

function Menu({ title, children }: { title: string; children: React.ReactNode }) {
    return <details className="menu" onClick={event => {
        if (event.target instanceof HTMLButtonElement) event.currentTarget.open = false
    }}><summary>{title}</summary><div className="widget">{children}</div></details>
}

function runStatus(status: RunEntry['status'], l: Localize): string {
    switch (status) {
        case 'running': return l('Interrupted', 'Interrompu')
        case 'finished': return l('Completed', 'Terminé')
        case 'failed': return l('Failed', 'Échec')
        case 'undone': return l('Restored', 'Restauré')
    }
}

createRoot(document.getElementById('root')!).render(<App />)
