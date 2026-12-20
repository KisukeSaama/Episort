import { ChevronsUpDown, FilePlus, Files, FolderInput, FolderPlus, ListChecks, Server, X } from 'lucide-react'
import * as actions from '../store/actions.ts'
import { useApp, useLocale } from '../store/locale.ts'
import { Menu } from './overlays.tsx'
import type { MenuItem } from './overlays.tsx'

/**
 * The selection as a sidebar landmark: "Selection", what it holds (the one item by name, or "3 chosen items"), where it
 * lives (this computer, or the server and its connection state in a word, with a coloured dot in the rail). The row
 * opens the selection menu: add folders or files, choose where to sort, change or clear the selection. Full paths in
 * the tooltip.
 */
export function FolderLine({ rail = false }: { rail?: boolean }) {
    const { t } = useLocale()
    const workspace = useApp(state => state.workspace)
    const remote = useApp(state => state.preferences?.workspace === 'sftp')
    const account = useApp(state => state.workspace.connection ?? state.preferences?.remote ?? null)
    const host = account ? `${account.username ? `${account.username}@` : ''}${account.host}` : ''
    const busy = useApp(state => state.busy || state.scanStatus === 'scanning' || state.running)
    const analysed = useApp(state => state.scan !== null)
    const connected = workspace.connected
    const items = workspace.items ?? []
    const [only] = items
    const name = items.length > 1 ? t('folder.sources', { count: items.length }) : only ? only.name : t('selection.none')
    const full = [...items.map(item => item.path), ...(workspace.destination ? [t('selection.destination.line', { path: workspace.destination.path })] : [])].join('\n')
    const server = !!workspace.connection
    const menu: MenuItem[] = [
        { id: 'add-folders', label: t(server ? 'selection.add.server' : 'welcome.addFolders'), icon: FolderPlus, keys: 'Ctrl+O', disabled: busy, run: () => actions.addItems('folders') },
        ...(server ? [] : [{ id: 'add-files', label: t('welcome.addFiles'), icon: FilePlus, keys: 'Ctrl+Shift+O', disabled: busy, run: () => actions.addItems('files') }]),
        ...(items.length ? [
            { id: 'destination', label: t('selection.destination.choose'), icon: FolderInput, disabled: busy, run: actions.chooseDestination },
            ...(analysed ? [{ id: 'edit', label: t('selection.edit'), icon: ListChecks, disabled: busy, run: actions.editSelection }] : []),
            { id: 'clear', label: t('selection.clear'), icon: X, disabled: busy, run: actions.clearItems },
        ] : []),
        ...(remote ? [{ id: 'server', label: t('folder.server'), icon: Server, run: () => actions.navigate('settings') }] : []),
    ]
    const status = remote ? workspace.connecting ? { word: t('settings.sftp.connecting'), tone: 'neutral' }
        : connected ? { word: t('settings.sftp.connected'), tone: 'success' } : { word: t('settings.sftp.disconnected'), tone: 'warning' }
        : null
    if (!items.length && !remote) return null
    const Icon = remote ? Server : Files
    const where = remote ? host || '-' : t('folder.kind.local')
    return <div className={`folder-line ${rail ? 'rail' : ''}`} title={`${t('selection.label', { name })}${full ? `\n${full}` : ''}`}>
        {!rail && <span className="landmark-label">{t('selection.caption')}</span>}
        <Menu label={t('folder.menu')} align="start" className="side" items={menu} trigger={({ open, toggle, ref }) => <button type="button" ref={ref}
            className="nav-item folder-item" aria-haspopup="menu" aria-expanded={open} aria-label={`${t('selection.label', { name })} · ${where}${status ? ` · ${status.word}` : ''} · ${t('folder.change')}`} onClick={toggle}>
            <Icon size={18} strokeWidth={1.5} aria-hidden="true" />
            {status && <span className={`rail-dot ${status.tone}`} aria-hidden="true" />}
            <span className="folder-copy nav-label">
                <span className="folder-name" data-testid="folder-name">{name}</span>
                <span className="landmark-meta">{where}{status && <> · <span className={`status ${status.tone}`} role="status">{status.word}</span></>}</span>
            </span>
            <ChevronsUpDown size={14} strokeWidth={1.5} aria-hidden="true" className="folder-chevron" />
        </button>} />
    </div>
}
