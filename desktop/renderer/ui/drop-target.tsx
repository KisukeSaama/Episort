import { useEffect, useState } from 'react'
import { FolderPlus } from 'lucide-react'
import { droppedPath } from '../api.ts'
import { dropVerdict } from '../model/drop.ts'
import * as actions from '../store/actions.ts'
import { app } from '../store/state.ts'
import { useLocale } from '../store/locale.ts'

/**
 * Drop folders and video files anywhere on the window to add them to the selection, as in the file tools people know.
 * Main checks every path and says in one toast which it refused. Navigation on drop stays refused (drop-guard.ts).
 */
export function DropTarget() {
    const { t } = useLocale()
    const [over, setOver] = useState(false)
    useEffect(() => {
        let depth = 0
        const carriesFiles = (event: DragEvent) => !!event.dataTransfer?.types.includes('Files')
        const enter = (event: DragEvent) => { if (carriesFiles(event)) { depth++; setOver(true) } }
        const leave = (event: DragEvent) => { if (carriesFiles(event) && --depth <= 0) { depth = 0; setOver(false) } }
        const overEvent = (event: DragEvent) => {
            if (!carriesFiles(event)) return
            event.preventDefault()
            if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
        }
        const drop = (event: DragEvent) => {
            depth = 0
            setOver(false)
            if (!carriesFiles(event) || !event.dataTransfer) return
            event.preventDefault()
            const items = [...event.dataTransfer.items].filter(item => item.kind === 'file')
            const state = app.get()
            const verdict = dropVerdict({
                busy: state.busy || state.running || state.scanStatus === 'scanning' || state.recovery?.status === 'running', remote: !!state.workspace.connection,
                items: items.map(item => ({ folder: !!item.webkitGetAsEntry()?.isDirectory, path: (() => { const file = item.getAsFile(); return file ? droppedPath(file) : '' })() })),
            })
            if (verdict.kind === 'add') actions.addDropped(verdict.paths)
            else actions.toast(t(verdict.kind === 'busy' ? 'drop.busy' : verdict.kind === 'server' ? 'drop.server' : 'drop.one'), 'neutral')
        }
        document.addEventListener('dragenter', enter)
        document.addEventListener('dragleave', leave)
        document.addEventListener('dragover', overEvent)
        document.addEventListener('drop', drop)
        return () => {
            document.removeEventListener('dragenter', enter)
            document.removeEventListener('dragleave', leave)
            document.removeEventListener('dragover', overEvent)
            document.removeEventListener('drop', drop)
        }
    }, [t])
    if (!over) return null
    return <div className="drop-target" aria-hidden="true">
        <div className="drop-card">
            <FolderPlus size={32} strokeWidth={1.5} />
            <p className="drop-title">{t('drop.hint')}</p>
            <p className="meta">{t('drop.text')}</p>
        </div>
    </div>
}
