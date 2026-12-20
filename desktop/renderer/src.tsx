import { lazy, memo, Suspense, useEffect, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import * as actions from './store/actions.ts'
import { useApp, useLocale } from './store/locale.ts'
import { Toaster } from './ui/overlays.tsx'
import { SkeletonRows } from './ui/primitives.tsx'
import { installCommandKeys } from './ui/commands.ts'
import { Menubar } from './ui/menubar.tsx'
import { ModeSwitch } from './ui/trail.tsx'
import { Sidebar } from './ui/sidebar.tsx'
import { ContextMenuHost, installContextKeys } from './ui/context-menu.tsx'
import { DropTarget } from './ui/drop-target.tsx'
import { Workflow } from './screens/workflow.tsx'
import logo from '../../assets/branding/episort-logo.png'
import interLatin from '@fontsource-variable/inter/files/inter-latin-wght-normal.woff2?url'
import './app.css'
import './drop-guard.ts'

const History = lazy(() => import('./screens/history.tsx'))
const Settings = lazy(() => import('./screens/settings.tsx'))
const FolderPicker = lazy(() => import('./screens/folder-picker.tsx'))

// Preload the regular weight of Inter so the first paint uses it.
const preload = document.createElement('link')
preload.rel = 'preload'; preload.as = 'font'; preload.type = 'font/woff2'; preload.href = interLatin; preload.crossOrigin = 'anonymous'
document.head.append(preload)

// The theme always follows the OS: set before the first render, then follow live changes.
const scheme = matchMedia('(prefers-color-scheme: dark)')
const applyTheme = () => { document.documentElement.dataset.theme = scheme.matches ? 'dark' : 'light' }
applyTheme()
scheme.addEventListener('change', applyTheme)

function App() {
    const { language } = useLocale()
    const ready = useApp(state => state.ready)
    const page = useApp(state => state.page)
    const picker = useApp(state => state.picker)
    const connected = useApp(state => state.workspace.connected)
    const inputSelected = useApp(state => state.workspace.inputSelected)
    const linkRevision = useApp(state => state.workspace.linkRevision)
    const seenLink = useRef(0)
    useEffect(() => { actions.start() }, [])
    useEffect(() => { document.documentElement.lang = language }, [language])
    useEffect(() => {
        if (!connected || !inputSelected || linkRevision <= seenLink.current) return
        seenLink.current = linkRevision
        void actions.startScan()
    }, [connected, inputSelected, linkRevision])
    // Every command shortcut goes through the command registry (desktop/shared/commands.ts).
    useEffect(() => installCommandKeys(), [])
    useEffect(() => installContextKeys(), [])
    return <div className="shell">
        <TitleBar />
        <Sidebar />
        <main className="content" id="content">
            {!ready ? <div className="page"><SkeletonRows rows={6} /></div>
                : page === 'workflow' ? <Workflow />
                    : <Suspense fallback={<div className="page"><SkeletonRows rows={6} /></div>}>
                        {page === 'history' ? <History /> : <Settings />}
                    </Suspense>}
        </main>
        {picker && <Suspense fallback={null}><FolderPicker mode={picker} /></Suspense>}
        <ContextMenuHost />
        <DropTarget />
        <Toaster />
    </div>
}

/**
 * Logo and the conventional menubar on the left, the Series / Films switch centred (one scope for the whole app, on every
 * screen), and drag regions around it up to the native window buttons.
 */
const TitleBar = memo(function TitleBar() {
    const { t } = useLocale()
    return <header className="titlebar">
        <div className="titlebar-start">
            <button type="button" className="titlebar-brand" onClick={() => actions.navigate('workflow')} title={t('nav.workflow')} tabIndex={-1}>
                <img src={logo} alt="" width={20} height={20} /><span>Episort</span>
            </button>
            <Menubar />
            <div className="titlebar-drag" />
        </div>
        <ModeSwitch />
        <div className="titlebar-drag" />
    </header>
})

createRoot(document.getElementById('root')!).render(<App />)
