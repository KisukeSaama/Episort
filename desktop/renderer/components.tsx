import { useEffect, useRef, useState } from 'react'
import type { ButtonHTMLAttributes, ReactNode, UIEvent } from 'react'
import type { DirectoryEntry } from '../shared/model.ts'
import { errorMessage } from './i18n.ts'
import type { Localize } from './i18n.ts'

export function Button({ primary, className = '', ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { primary?: boolean }) {
    return <button type="button" className={`button ${primary ? 'primary' : ''} ${className}`} {...props} />
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
    return <label className="field"><span className="caption">{label}</span>{children}</label>
}

export function Modal({ title, children, close, className = '', open = true }: {
    title: string; children: ReactNode; close: () => void; className?: string; open?: boolean
}) {
    const ref = useRef<HTMLDialogElement>(null)
    useEffect(() => {
        const dialog = ref.current
        return () => { if (dialog?.open) dialog.close() }
    }, [])
    useEffect(() => {
        const dialog = ref.current
        if (!dialog || dialog.open === open) return
        if (open) dialog.showModal()
        else dialog.close()
    }, [open])
    return <dialog ref={ref} className={`dialog ${className}`} aria-label={title} onCancel={event => { event.preventDefault(); close() }}>
        <div className="dialog-body"><h1>{title}</h1>{children}</div>
    </dialog>
}

export function ProgressBar({ label, value, max }: { label: string; value?: number; max?: number }) {
    const fraction = value !== undefined && max && max > 0 ? Math.max(0, Math.min(1, value / max)) : undefined
    return <div className={`episort-progress ${fraction === undefined ? 'indeterminate' : 'determinate'}`}
        role="progressbar" aria-label={label} aria-valuenow={fraction === undefined ? undefined : Math.round(100 * fraction)}>
        <span className="progress-sweep" aria-hidden="true" />
        <span className="progress-fill" aria-hidden="true" style={{ transform: `scaleX(${fraction ?? 0})` }} />
    </div>
}

export function Empty({ title, hint }: { title: string; hint?: string }) {
    return <div className="empty"><h2>{title}</h2>{hint && <p>{hint}</p>}</div>
}

export function bytes(size: number | null): string {
    if (size === null || !Number.isFinite(size) || size < 0) return '—'
    if (size < 1024) return `${size} B`
    const units = ['KiB', 'MiB', 'GiB', 'TiB', 'PiB']
    const exponent = Math.min(units.length, Math.floor(Math.log(size) / Math.log(1024)))
    return `${(size / 1024 ** exponent).toFixed(1)} ${units[exponent - 1]}`
}

export function FolderPicker({ initial, remote, localize, load, confirm, close, chooseFiles }: {
    initial: string
    remote: boolean
    localize: Localize
    load: (path: string) => Promise<DirectoryEntry[]>
    confirm: (path: string) => Promise<void>
    close: () => void
    chooseFiles?: {
        load: (path: string) => Promise<DirectoryEntry[]>
        confirm: (paths: string[]) => Promise<void>
    }
}) {
    const [directory, setDirectory] = useState(initial)
    const [entries, setEntries] = useState<DirectoryEntry[]>([])
    const [error, setError] = useState<unknown>(null)
    const [loading, setLoading] = useState(true)
    const [files, setFiles] = useState<DirectoryEntry[]>([])
    const [selected, setSelected] = useState(new Set<string>())
    useEffect(() => {
        let current = true
        setLoading(true)
        setError(null)
        void Promise.all([load(directory), chooseFiles ? chooseFiles.load(directory) : []]).then(([result, available]) => {
            if (current) { setEntries(result); setFiles(available) }
        }).catch(cause => {
            if (current) { setEntries([]); setFiles([]); setError(cause) }
        }).finally(() => { if (current) setLoading(false) })
        return () => { current = false }
    }, [directory, load, chooseFiles])
    const root = remote ? '/' : ''
    const parent = directory.split('/').slice(0, -1).join('/') || root
    return <Modal title={chooseFiles ? localize('Choose media files', 'Choisir les fichiers vidéo') : localize('Choose a folder', 'Choisir un dossier')} close={close}>
        <div className="actions"><Button disabled={directory === root} onClick={() => setDirectory(parent)}>↑ {localize('Parent', 'Parent')}</Button>
            <span className="mono">{directory || '/'}</span></div>
        <div className="folder-list row-list" aria-busy={loading}>
            {entries.map(entry => <Button key={entry.path} onClick={() => setDirectory(entry.path)}>{entry.name} ›</Button>)}
            {files.map(file => <label key={file.path} className="nav-item">
                <input type="checkbox" checked={selected.has(file.path)} onChange={event => {
                    const checked = event.target.checked
                    setSelected(current => {
                        const next = new Set(current)
                        if (checked) next.add(file.path)
                        else next.delete(file.path)
                        return next
                    })
                }} />
                <span className="mono">{file.name}</span>
            </label>)}
            {!loading && !entries.length && !files.length && !error && <p className="muted">{localize('No matching entries', 'Aucune entrée correspondante')}</p>}
        </div>
        {error !== null && <p role="alert" className="error">{errorMessage(error, localize)}</p>}
        <div className="actions end"><Button onClick={close}>{localize('Cancel', 'Annuler')}</Button>
            <Button primary disabled={loading || error !== null || (!!chooseFiles && !selected.size)} onClick={() => {
                setLoading(true)
                void (chooseFiles ? chooseFiles.confirm([...selected]) : confirm(directory)).then(close)
                    .catch(cause => { setError(cause); setLoading(false) })
            }}>{chooseFiles ? `${localize('Select files', 'Sélectionner les fichiers')} (${selected.size})`
                : localize('Select folder', 'Sélectionner le dossier')}</Button></div>
    </Modal>
}

const rowHeight = 34

export function VirtualRows<Row>({ rows, itemKey, render, label }: {
    rows: readonly Row[]
    itemKey: (row: Row) => string
    render: (row: Row, offset: number, index: number) => ReactNode
    label: string
}) {
    const container = useRef<HTMLDivElement>(null)
    const [range, setRange] = useState({ top: 0, height: 360 })
    const frame = useRef(0)
    useEffect(() => {
        const node = container.current
        if (!node) return
        const observer = new ResizeObserver(() => setRange({ top: node.scrollTop, height: node.clientHeight }))
        observer.observe(node)
        return () => { observer.disconnect(); cancelAnimationFrame(frame.current) }
    }, [])
    const start = Math.max(0, Math.min(Math.floor(range.top / rowHeight) - 6, Math.max(0, rows.length - 1)))
    const end = Math.min(rows.length, start + Math.ceil(range.height / rowHeight) + 13)
    function scroll(event: UIEvent<HTMLDivElement>) {
        const node = event.currentTarget
        cancelAnimationFrame(frame.current)
        frame.current = requestAnimationFrame(() => setRange({ top: node.scrollTop, height: node.clientHeight }))
    }
    return <div className="table-scroll" ref={container} onScroll={scroll} tabIndex={0} role="region" aria-label={label}>
        <div className="table-body" style={{ height: rows.length * rowHeight }}>
            {rows.slice(start, end).map((row, index) => <RowSlot key={itemKey(row)}>{render(row, (index + start) * rowHeight, index + start)}</RowSlot>)}
        </div>
    </div>
}

function RowSlot({ children }: { children: ReactNode }) { return children }
