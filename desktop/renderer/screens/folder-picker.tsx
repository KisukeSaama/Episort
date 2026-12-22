import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowUp, ChevronRight, FileVideo, Folder } from 'lucide-react'
import type { DirectoryEntry } from '../../shared/model.ts'
import { api } from '../api.ts'
import * as actions from '../store/actions.ts'
import { useApp, useLocale } from '../store/locale.ts'
import { analysedFolder } from '../store/state.ts'
import type { PickerMode } from '../store/state.ts'
import { Dialog } from '../ui/overlays.tsx'
import { Alert, Button, Checkbox, SkeletonRows } from '../ui/primitives.tsx'

/** The in-app server browser: folders and video files to add, or the folder to sort into. Local items use the system dialogs. */
export default function WorkspacePicker({ mode }: { mode: PickerMode }) {
    const { t } = useLocale()
    const workspace = useApp(state => state.workspace)
    const start = useApp(state => state.preferences?.remote?.root ?? '/')
    const initial = workspace.kind === 'sftp' ? workspace.destination?.path ?? analysedFolder(workspace) ?? start : start
    if (mode === 'server-destination') {
        return <FolderBrowser title={t('folders.serverDestination')} initial={initial} root="/" rootLabel="/"
            load={browseServer} close={actions.closePicker} confirmLabel={() => t('folders.sortHere')}
            confirm={directory => actions.setServerDestination(directory || '/')} />
    }
    // Folders and files can be ticked together; with nothing ticked, the folder on screen is added.
    return <FolderBrowser title={t('folders.serverItems')} initial={initial} root="/" rootLabel="/" pick="items"
        load={browseServerItems} close={actions.closePicker}
        confirmLabel={count => count ? t('folders.addItems', { count }) : t('folders.addThisFolder')}
        confirm={(directory, selected) => actions.addServerItems(selected.length ? selected : [directory || '/'])} />
}

export interface Listing { folders: DirectoryEntry[]; files?: DirectoryEntry[] }

/** One server folder's sub-folders, for the server browser (it can go up to `/`). */
export const browseServer = (folder: string): Promise<Listing> => api.browseRemote(folder || '/').then(listing => ({ folders: listing.entries }))
/** One server folder's sub-folders and video files. */
export const browseServerItems = (folder: string): Promise<Listing> => api.browseRemote(folder || '/').then(listing => ({ folders: listing.entries, files: listing.files ?? [] }))

export function FolderBrowser({ title, initial, root, rootLabel, load, pick = 'folder', confirm, confirmLabel, close }: {
    title: string; initial: string; root: string; rootLabel: string
    load: (path: string) => Promise<Listing>
    /** folder: confirm the folder on screen. items: tick folders and files (the folder on screen when none is ticked). */
    pick?: 'folder' | 'items'
    confirm: (directory: string, selected: string[]) => Promise<void>; confirmLabel: (count: number) => string; close: () => void
}) {
    const locale = useLocale()
    const { t } = locale
    const [directory, setDirectory] = useState(initial)
    const [entries, setEntries] = useState<DirectoryEntry[] | null>(null)
    const [files, setFiles] = useState<DirectoryEntry[]>([])
    const [selected, setSelected] = useState(new Set<string>())
    const [error, setError] = useState<unknown>(null)
    const [saving, setSaving] = useState(false)
    useEffect(() => {
        let current = true
        setEntries(null); setError(null)
        void load(directory).then(listing => {
            if (current) { setEntries(listing.folders); setFiles(pick === 'items' ? listing.files ?? [] : []) }
        }).catch(cause => { if (current) { setEntries([]); setFiles([]); setError(cause) } })
        return () => { current = false }
    }, [directory, load, pick])
    const toggle = (path: string, value: boolean) => {
        const next = new Set(selected)
        if (value) next.add(path)
        else next.delete(path)
        setSelected(next)
    }
    const list = useRef<HTMLDivElement>(null)
    // Once a folder is listed, keyboard focus lands on its first entry (not on the close button).
    useEffect(() => {
        if (entries === null) return
        const active = document.activeElement
        if (!active || active === document.body || active.closest('.dialog-header') || !list.current?.contains(active)) {
            list.current?.querySelector<HTMLElement>('.folder-row, input')?.focus()
        }
    }, [entries])
    const remote = root === '/'
    const segments = useMemo(() => directory.split('/').filter(Boolean), [directory])
    const pathOf = (count: number) => remote ? '/' + segments.slice(0, count).join('/') : segments.slice(0, count).join('/')
    const atRoot = remote ? directory === '/' || directory === '' : directory === ''
    const count = selected.size
    const disabled = saving || entries === null || (error !== null && !count)
    const submit = () => {
        if (disabled) return
        setSaving(true)
        void confirm(directory, [...selected]).then(close).catch(cause => { setError(cause); setSaving(false) })
    }
    return <Dialog title={title} close={close} size="md" footer={<>
        <Button onClick={close}>{t('common.cancel')}</Button>
        <Button variant="primary" disabled={disabled} onClick={submit}>{confirmLabel(count)}</Button>
    </>}>
        <div className="breadcrumb">
            <Button size="sm" variant="ghost" icon={ArrowUp} aria-label={t('folders.parent')} title={t('folders.parent')} disabled={atRoot}
                onClick={() => setDirectory(segments.length > 1 ? pathOf(segments.length - 1) : root)} />
            <ol>
                <li><button type="button" onClick={() => setDirectory(root)} aria-current={atRoot ? 'location' : undefined}>{rootLabel}</button></li>
                {segments.map((segment, index) => <li key={index}><ChevronRight size={14} strokeWidth={1.5} aria-hidden="true" />
                    <button type="button" onClick={() => setDirectory(pathOf(index + 1))} aria-current={index === segments.length - 1 ? 'location' : undefined}>{segment}</button></li>)}
            </ol>
        </div>
        {error !== null && <Alert message={locale.error(error)} dismissLabel={t('common.dismiss')} />}
        <div className="folder-list" ref={list} role="list" aria-label={t('folders.list')} aria-busy={entries === null}>
            {entries === null ? <SkeletonRows rows={5} columns={1} />
                : <>
                    {entries.map(entry => <div role="listitem" key={entry.path} className={pick === 'items' ? 'folder-pick' : undefined}>
                        {pick === 'items' && <Checkbox aria-label={t('folders.select', { name: entry.name })} checked={selected.has(entry.path)}
                            onChange={event => toggle(entry.path, event.target.checked)} />}
                        <button type="button" className="folder-row" onClick={() => setDirectory(entry.path)}>
                            <Folder size={16} strokeWidth={1.5} aria-hidden="true" /><span className="truncate">{entry.name}</span>
                            <ChevronRight size={14} strokeWidth={1.5} aria-hidden="true" className="end" />
                        </button>
                    </div>)}
                    {files.map(file => <div role="listitem" key={file.path}>
                        <label className="folder-row file">
                            <Checkbox checked={selected.has(file.path)} onChange={event => toggle(file.path, event.target.checked)} />
                            <FileVideo size={16} strokeWidth={1.5} aria-hidden="true" />
                            <span className="mono truncate">{file.name}</span>
                        </label>
                    </div>)}
                    {!entries.length && !files.length && error === null && <p className="meta state-line">{t(pick === 'items' ? 'folders.empty' : 'folders.emptyFolders')}</p>}
                </>}
        </div>
    </Dialog>
}
