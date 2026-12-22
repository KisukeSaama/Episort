import { memo, useEffect, useState } from 'react'
import { AlertTriangle, Download, History as HistoryIcon, ListVideo, PanelLeftClose, PanelLeftOpen, Settings as SettingsIcon } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { api } from '../api.ts'
import type { UpdateStatus } from '../../shared/model.ts'
import { command } from '../../shared/commands.ts'
import type { CommandId, Language } from '../../shared/commands.ts'
import { canResume } from '../model/history.ts'
import * as actions from '../store/actions.ts'
import { useSlice } from '../store/hooks.ts'
import { useApp, useLocale } from '../store/locale.ts'
import { analysedFolder, progress } from '../store/state.ts'
import { diskState } from '../model/disk.ts'
import type { Page } from '../store/state.ts'
import { runCommand, useView } from './commands.ts'
import { FolderLine } from './folder-line.tsx'

/**
 * Persistent navigation, as in the media organisers people know: Sort, History, Settings, plus the landmarks that
 * must stay in view (the folder, a server's connection, a sort in progress, an update, free space). Collapses to an
 * icon rail by choice (Ctrl+B, remembered) or below 900 px. No tree and no counters beyond what asks for attention.
 */
export const Sidebar = memo(function Sidebar() {
    const locale = useLocale()
    const { t } = locale
    const language: Language = useApp(state => state.preferences?.language ?? 'en')
    const collapsed = useView(state => state.collapsed || state.narrow)
    const narrow = useView(state => state.narrow)
    const page = useApp(state => state.page)
    const questions = useApp(state => state.step === 'files' && state.scanStatus === 'done' ? state.openQuestions : 0)
    const resumable = useApp(state => !!state.interrupted || !!state.history?.some(entry => canResume(entry) && !entry.dismissed))
    const item = (target: Page, id: CommandId, Icon: LucideIcon, extra?: { badge?: number; dot?: boolean; hint?: string }) => {
        const definition = command(id)
        const label = definition.label[language]
        const keys = definition.keys?.[0]
        const hint = extra?.hint ? ` · ${extra.hint}` : ''
        return <button type="button" className="nav-item" aria-current={page === target ? 'page' : undefined} onClick={() => runCommand(id)}
            title={`${label}${keys ? ` (${keys})` : ''}${hint}`} aria-label={collapsed || hint ? `${label}${hint}` : undefined}>
            <Icon size={18} strokeWidth={1.5} aria-hidden="true" />
            <span className="nav-label">{label}</span>
            {extra?.badge ? <span className="nav-badge nums" aria-hidden="true">{extra.badge}</span> : null}
            {extra?.dot ? <span className="nav-dot" aria-hidden="true" /> : null}
        </button>
    }
    const Toggle = collapsed ? PanelLeftOpen : PanelLeftClose
    return <aside className={`sidebar ${collapsed ? 'collapsed' : ''}`} aria-label={t('nav.label')}>
        <nav className="sidebar-nav" aria-label={t('nav.label')}>
            {item('workflow', 'view.sort', ListVideo, questions ? { badge: questions, hint: t('nav.questions', { count: questions }) } : undefined)}
            {item('history', 'view.history', HistoryIcon, resumable ? { dot: true, hint: t('nav.resumable') } : undefined)}
        </nav>
        <div className="sidebar-landmarks">
            <FolderLine rail={collapsed} />
            {!collapsed && <FreeSpace />}
            <RunningSort collapsed={collapsed} />
        </div>
        <div className="sidebar-foot">
            <UpdateButton collapsed={collapsed} />
            {/* Settings is the last item, as the gear of the desktop tools people know; the collapse toggle shares its row. */}
            <div className="foot-line">
                {item('settings', 'view.settings', SettingsIcon)}
                {!narrow && <button type="button" className="collapse-button" onClick={() => runCommand('view.sidebar')}
                    title={`${t(collapsed ? 'sidebar.expand' : 'sidebar.collapse')} (Ctrl+B)`} aria-label={t(collapsed ? 'sidebar.expand' : 'sidebar.collapse')}>
                    <Toggle size={18} strokeWidth={1.5} aria-hidden="true" />
                </button>}
            </div>
        </div>
    </aside>
})

/** A sort in progress stays visible from every page: "Sorting 12 of 53"; a click returns to it. */
function RunningSort({ collapsed }: { collapsed: boolean }) {
    const { t } = useLocale()
    const running = useApp(state => state.running || state.recovery?.status === 'running')
    const origin = useApp(state => state.recovery?.status === 'running' ? state.recovery.origin : 'workflow')
    const restoring = useApp(state => state.recovery?.status === 'running' && state.recovery.mode === 'restore')
    const value = useSlice(progress, state => state.execution)
    if (!running) return null
    const fraction = value && value.total ? Math.min(1, value.completed / value.total) : 0
    const title = t(restoring ? 'result.restoring' : 'result.running')
    const count = value ? t('result.progress', { done: value.completed, count: value.total }) : '-'
    return <button type="button" className="running-sort" onClick={() => actions.navigate(origin === 'history' ? 'history' : 'workflow')}
        title={`${t('nav.running')} · ${title} ${count}`} aria-label={`${t('nav.running')}: ${title} ${count}`}>
        {!collapsed && <span className="running-copy"><span>{title}</span><span className="nums">{count}</span></span>}
        <span className="running-meter" role="progressbar" aria-label={title} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(fraction * 100)}>
            <span style={{ transform: `scaleX(${fraction})` }} />
        </span>
    </button>
}

/** Shown only once an update is downloaded; installing relaunches into the new version. */
function UpdateButton({ collapsed }: { collapsed: boolean }) {
    const { t } = useLocale()
    const [state, setState] = useState<UpdateStatus | null>(null)
    const running = useApp(state => state.running || state.recovery?.status === 'running')
    useEffect(() => {
        let current = true
        void api.updateStatus().then(value => { if (current) setState(value) }).catch(() => {})
        const stop = api.onUpdate(setState)
        return () => { current = false; stop() }
    }, [])
    if (state?.status === 'manual') {
        // macOS, when Episort cannot replace itself: the release page has the new version.
        const label = t('update.download')
        return <button type="button" className="nav-item update-item" aria-label={collapsed ? label : undefined}
            title={t(state.action === 'move' ? 'update.move' : 'update.manual', { version: state.version ?? '' })} onClick={() => runCommand('help.notes')}>
            <Download size={18} strokeWidth={1.5} aria-hidden="true" /><span className="nav-label">{label}</span>
        </button>
    }
    if (state?.status !== 'ready') return null
    const label = t('update.install')
    return <button type="button" className="nav-item update-item" disabled={running} aria-label={collapsed ? label : undefined}
        title={running ? t('update.busy') : t('update.hint', { version: state.version ?? '' })} onClick={() => void api.installUpdate().catch(() => {})}>
        <Download size={18} strokeWidth={1.5} aria-hidden="true" /><span className="nav-label">{label}</span>
    </button>
}

/**
 * Free space of the volume holding the analysed folder: a thin used/total meter in neutral greys and "386 GB free of
 * 999 GB"; low space adds a warning icon and word. Shown only when main knows the figures (a server that does not report
 * them shows nothing). Not in the rail.
 */
function FreeSpace() {
    const { t, bytes } = useLocale()
    const available = useApp(state => state.workspace.available)
    const total = useApp(state => state.workspace.total)
    const folder = useApp(state => analysedFolder(state.workspace))
    const disk = diskState(available, total)
    if (!disk || available === null || !total) return null
    const text = t('storage.free', { free: bytes(available), total: bytes(total) })
    return <div className={`free-space ${disk.low ? 'low' : ''}`} title={folder ? `${text}\n${folder}` : text}>
        <span className="disk-meter" role="meter" aria-label={t('storage.used')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(disk.used * 100)} aria-valuetext={text}>
            <span style={{ transform: `scaleX(${disk.used})` }} />
        </span>
        <span className="landmark-meta nums">{disk.low && <><AlertTriangle size={12} strokeWidth={1.5} aria-hidden="true" /> {t('storage.low')} · </>}{text}</span>
    </div>
}
