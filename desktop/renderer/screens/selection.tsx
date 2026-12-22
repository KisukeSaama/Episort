import { memo, useEffect, useMemo, useRef } from 'react'
import type { KeyboardEvent } from 'react'
import { AlertTriangle, ChevronDown, FilePlus, FileVideo, Folder, FolderInput, FolderOpen, FolderPlus, Info, RefreshCw, ScanSearch, Server, X } from 'lucide-react'
import type { AnalysisItem, WorkspaceState } from '../../shared/model.ts'
import type { Locale } from '../i18n/index.ts'
import { lastSegment, separatorFor } from '../model/paths.ts'
import { itemPlaces, replacesSelection, selectionBlock, selectionTitle } from '../model/selection.ts'
import { mixedKinds } from '../model/workbench.ts'
import * as actions from '../store/actions.ts'
import { useApp, useLocale } from '../store/locale.ts'
import { analysedFolder } from '../store/state.ts'
import { Menu } from '../ui/overlays.tsx'
import type { MenuItem } from '../ui/overlays.tsx'
import { Badge, Button, PrimaryAction, StageHead, quietFocus } from '../ui/primitives.tsx'
import { openContextMenu } from '../ui/context-menu.tsx'
import { rovingKeys } from '../ui/shortcuts.ts'
import logo from '../../../assets/branding/episort-logo.png'

/**
 * Nothing selected yet: one question (what to sort), the ways to add items (from the server too while one is connected),
 * and the drop anywhere on the window. The first launch adds the logo; a returning user gets the last folder one click away.
 */
export function Welcome({ busy, first }: { busy: boolean; first: boolean }) {
    const { t } = useLocale()
    const connection = useApp(state => state.workspace.connection ?? null)
    const last = useApp(state => state.workspace.kind === 'sftp' ? null : state.workspace.startingFolder ?? null)
    const button = useRef<HTMLButtonElement>(null)
    useEffect(() => { button.current?.focus(quietFocus) }, [])
    const host = connection ? `${connection.username ? `${connection.username}@` : ''}${connection.host}` : ''
    return <section className={`stage ${first ? 'welcome' : 'start'}`} aria-labelledby="welcome-title">
        {first && <div className="welcome-mark">
            <img src={logo} alt="" width={56} height={56} className="welcome-logo" />
            <span className="brand-line" aria-hidden="true" />
        </div>}
        <StageHead id="welcome-title" title={t('welcome.heading')} lead={connection ? t('welcome.lead.server', { host }) : t('welcome.lead')} />
        <div className="stage-actions">
            {connection
                ? <>
                    <PrimaryAction label={t('welcome.addServer')} icon={Server} keys="Ctrl+Alt+O" onClick={actions.browseServerItems} disabled={busy} ref={button} />
                    <Button icon={FolderPlus} keys="Ctrl+O" disabled={busy} onClick={() => actions.addItems('folders')}>{t('welcome.addFolders.local')}</Button>
                </>
                : <PrimaryAction label={t('welcome.addFolders')} icon={FolderPlus} keys="Ctrl+O" onClick={() => actions.addItems('folders')} disabled={busy} ref={button} />}
            <Button icon={FilePlus} keys="Ctrl+Shift+O" disabled={busy} onClick={() => actions.addItems('files')}>{t(connection ? 'welcome.addFiles.local' : 'welcome.addFiles')}</Button>
            <span className="action-hint">{t('welcome.drop')}</span>
        </div>
        <p className="stage-foot">
            {last && <button type="button" className="link-button" data-testid="start-analysis" disabled={busy} onClick={actions.analyseLastFolder}>
                {t('welcome.analyseLast', { folder: lastSegment(last) || last })}</button>}
            {!connection && <button type="button" className="link-button quiet" onClick={() => actions.navigate('settings')}>{t('welcome.server')}</button>}
        </p>
    </section>
}

/**
 * The selection before an analysis: what will be read (folders and files, in the order added), where the library is
 * sorted, and Analyse. Whatever blocks the analysis is said in one sentence with the action that fixes it.
 */
export function Selection({ busy }: { busy: boolean }) {
    const locale = useLocale()
    const { t } = locale
    const workspace = useApp(state => state.workspace)
    const items = workspace.items ?? []
    const block = selectionBlock(workspace)
    const primary = useRef<HTMLButtonElement>(null)
    useEffect(() => { if (!primary.current?.disabled) primary.current?.focus(quietFocus) }, [])
    // Items to remove carry their own Remove button; a destination to choose gets its link here.
    const fix = block?.action === 'destination' ? <button type="button" className="link-button" disabled={busy} onClick={actions.chooseDestination}>{t('selection.destination.choose')}</button> : null
    return <section className="stage" aria-labelledby="selection-title" data-testid="selection">
        <StageHead id="selection-title" title={selectionTitle(items, t)} lead={t('selection.lead')} />
        <div className="selection">
            <SelectionList items={items} folder={analysedFolder(workspace)} locale={locale} busy={busy} />
            <div className="selection-tools">
                <AddMenu busy={busy} locale={locale} />
                <Button size="sm" variant="ghost" icon={X} disabled={busy} onClick={actions.clearItems}>{t('selection.clear')}</Button>
            </div>
        </div>
        <DestinationLine locale={locale} busy={busy} />
        {block && <p className="notice-line" role="status"><AlertTriangle size={16} strokeWidth={1.5} aria-hidden="true" />
            <span>{t(block.key)}{fix}</span></p>}
        <div className="stage-actions">
            <PrimaryAction label={t('selection.analyse')} icon={ScanSearch} onClick={() => void actions.startScan()} ref={primary} disabled={busy || block !== null} />
        </div>
    </section>
}

/**
 * The ways to add items, for the "Add" button and the sidebar menu: folders or video files of this computer, and the
 * server browser while a server is connected. Items of the other side replace the selection, and the label says so.
 */
export function addEntries(workspace: WorkspaceState, t: Locale['t'], busy = false): MenuItem[] {
    const local = replacesSelection(workspace, 'local')
    const items: MenuItem[] = [
        { id: 'add-folders', label: t(local ? 'selection.replace.folders' : 'selection.add.folders'), icon: FolderPlus, keys: 'Ctrl+O', disabled: busy, run: () => actions.addItems('folders') },
        { id: 'add-files', label: t(local ? 'selection.replace.files' : 'selection.add.files'), icon: FilePlus, keys: 'Ctrl+Shift+O', disabled: busy, run: () => actions.addItems('files') },
    ]
    if (!workspace.connection) return items
    const server: MenuItem = { id: 'add-server', label: t(replacesSelection(workspace, 'sftp') ? 'selection.replace.server' : 'selection.add.server'),
        icon: Server, keys: 'Ctrl+Alt+O', disabled: busy, run: actions.browseServerItems }
    // The side in use comes first.
    return workspace.kind === 'sftp' ? [server, ...items] : [...items, server]
}

/** "Add" as one button. */
export function AddMenu({ busy, locale }: { busy: boolean; locale: Locale }) {
    const { t } = locale
    const workspace = useApp(state => state.workspace)
    return <Menu label={t('selection.add')} items={addEntries(workspace, t)} trigger={({ open, toggle, ref }) => <Button size="sm" icon={FolderPlus} disabled={busy} ref={ref} aria-haspopup="menu" aria-expanded={open} onClick={toggle}>
        {t('selection.add')}<ChevronDown size={14} strokeWidth={1.5} aria-hidden="true" className="button-chevron" /></Button>} />
}

const rowHeight = 52

/** The selected items: icon, name, where it is, its video files once counted, why it cannot be read. Delete removes. */
function SelectionList({ items, folder, locale, busy }: { items: AnalysisItem[]; folder: string | null; locale: Locale; busy: boolean }) {
    const { t } = locale
    const separator = separatorFor(folder ?? items[0]?.path ?? '')
    const keys = (event: KeyboardEvent<HTMLUListElement>) => {
        const row = (event.target as HTMLElement).closest<HTMLElement>('[data-path]')
        if (row && (event.key === 'Delete' || event.key === 'Backspace') && event.target === row) {
            event.preventDefault()
            const next = row.nextElementSibling?.querySelector<HTMLElement>('[data-roving]') ?? row.previousElementSibling?.querySelector<HTMLElement>('[data-roving]')
            next?.focus()
            actions.removeItem(row.dataset.path!)
            return
        }
        rovingKeys(event)
    }
    const places = itemPlaces(items, folder, separator)
    return <ul className="selection-list" aria-label={t('selection.list')} onKeyDown={keys} style={{ maxHeight: rowHeight * 6 }}>
        {items.map((item, index) => <ItemRow key={item.path} item={item} place={places[index] ?? null} locale={locale} busy={busy} first={index === 0} />)}
    </ul>
}

const ItemRow = memo(function ItemRow({ item, place, locale, busy, first }: { item: AnalysisItem; place: string | null; locale: Locale; busy: boolean; first: boolean }) {
    const { t } = locale
    const Icon = item.kind === 'folder' ? Folder : FileVideo
    const remove = () => actions.removeItem(item.path)
    const deleteKey = locale.language === 'fr' ? 'Suppr' : 'Delete'
    return <li className={`selection-item ${item.error ? 'has-error' : ''}`} data-path={item.path}>
        <div className="selection-row" tabIndex={first ? 0 : -1} data-roving title={item.path} aria-label={`${item.name}${item.error ? ` · ${itemErrorLabel(item.error, t)}` : ''}`}
            onContextMenu={event => openContextMenu(event, [{ id: 'remove', label: t('selection.remove'), icon: X, keys: deleteKey, disabled: busy, run: remove }])}>
            <Icon size={18} strokeWidth={1.5} aria-hidden="true" className="selection-icon" />
            <span className="selection-copy">
                <strong className="truncate">{item.name}</strong>
                {place && <span className="meta truncate-start" dir="rtl"><bdi>{place}</bdi></span>}
            </span>
            {/* The video count once a scan has read the item; before that, nothing rather than a column of dashes. */}
            {item.error ? <Badge tone="warning" title={locale.error(item.error)}>{itemErrorLabel(item.error, t)}</Badge>
                : item.files !== null && <span className="meta nums">{t('identities.files', { count: item.files })}</span>}
        </div>
        <span className="reveal">
            <Button size="sm" variant="ghost" icon={X} disabled={busy} onClick={remove} aria-label={t('selection.remove.item', { name: item.name })}
                title={`${t('selection.remove')} (${deleteKey})`} />
        </span>
    </li>
})

function itemErrorLabel(code: string, t: Locale['t']): string {
    return t(code === 'ITEM_UNAVAILABLE' || code === 'ITEM_OTHER_VOLUME' || code === 'ITEMS_CONNECTION_MIXED' || code === 'FILE_UNSUPPORTED' ? `item.${code}` : 'item.generic')
}

/** "Sort into: Videos (default) · Change…": where the library goes, the default being the folder holding every item. */
function DestinationLine({ locale, busy }: { locale: Locale; busy: boolean }) {
    const { t } = locale
    const destination = useApp(state => state.workspace.destination ?? null)
    const required = useApp(state => !!state.workspace.destinationRequired)
    const name = destination ? lastSegment(destination.path) || destination.path : null
    return <div className={`destination-line ${destination?.error ? 'has-error' : ''}`} data-testid="destination">
        <FolderInput size={18} strokeWidth={1.5} aria-hidden="true" className="selection-icon" />
        <span className="destination-copy">
            <span className="meta">{t('selection.destination')}</span>
            <span className="destination-path">
                {name ? <strong className="truncate" title={destination!.path}>{name}</strong> : <span className="dash">-</span>}
                {destination?.isDefault && <span className="meta" title={t('selection.destination.defaultHint')}>{t('selection.destination.default')}</span>}
                {destination?.error && <Badge tone="warning" title={locale.error(destination.error)}>{locale.issue(destination.error)}</Badge>}
            </span>
            {destination && <span className="meta truncate-start" dir="rtl"><bdi>{destination.path}</bdi></span>}
        </span>
        <span className="destination-actions">
            {destination && !destination.isDefault && <button type="button" className="link-button" disabled={busy} onClick={actions.defaultDestination}>{t('selection.destination.reset')}</button>}
            <Button size="sm" icon={FolderOpen} disabled={busy} onClick={actions.chooseDestination} {...(required ? { 'data-autofocus': true } : {})}>
                {required ? t('selection.destination.choose') : t('selection.destination.change')}</Button>
        </span>
    </div>
}

/**
 * Series and films in one analysis: both are sorted, and one sentence says what the media servers expect, with the way
 * to leave one kind out for this time.
 */
export function MixedKindsLine() {
    const { t } = useLocale()
    const rows = useApp(state => state.rows)
    const choices = useApp(state => state.choices)
    const mixed = useMemo(() => mixedKinds(rows, choices), [rows, choices])
    if (!mixed) return null
    const leave = (paths: string[]) => actions.updateRows(new Map(paths.map(path => [path, { ignored: true }])))
    return <p className="calm-line" role="status" data-testid="mixed-kinds">
        <Info size={16} strokeWidth={1.5} aria-hidden="true" />
        <span>{t('mixed.text')}</span>
        <button type="button" className="link-button" onClick={() => leave(mixed.movie)}>{t('mixed.keep.series')}</button>
        <button type="button" className="link-button" onClick={() => leave(mixed.series)}>{t('mixed.keep.movie')}</button>
    </p>
}

/** Analyse again, from a screen that is not the selection (cancelled, failed): the same selection, read again. */
export function AnalyseAgain({ disabled }: { disabled: boolean }) {
    const { t } = useLocale()
    return <Button variant="primary" icon={RefreshCw} onClick={() => void actions.startScan()} disabled={disabled}>{t('files.analyseAgain')}</Button>
}
