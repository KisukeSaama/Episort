import { useState } from 'react'
import type { DirectoryEntry, WorkspaceState } from '../shared/model.ts'
import { errorMessage } from './i18n.ts'
import type { Localize, Translate } from './i18n.ts'

export function WorkspaceTree({ workspace, l, t }: { workspace: WorkspaceState; l: Localize; t: Translate }) {
    const root = workspace.root
    const label = root?.replace(/[/\\]+$/u, '').split(/[/\\]/u).at(-1) || root
    return <details className="workspace-explorer" open>
        <summary className="section-heading">{t('sidebar.section.workspace')}</summary>
        {workspace.connected && label ? <ul>
            <WorkspaceBranch entry={{ name: label, path: '' }} selected={workspace.inputSelected ? workspace.selected : null} l={l} />
        </ul> : <p className="muted">{t('workspace.chip.empty')}</p>}
    </details>
}

function WorkspaceBranch({ entry, selected, l }: { entry: DirectoryEntry; selected: string | null; l: Localize }) {
    const [expanded, setExpanded] = useState(false)
    const [children, setChildren] = useState<DirectoryEntry[] | null>(null)
    const [error, setError] = useState<unknown>(null)
    function toggle() {
        setExpanded(!expanded)
        if (expanded || children) return
        setError(null)
        void window.episort.folders(entry.path).then(setChildren).catch(setError)
    }
    return <li>
        <button type="button" className="nav-item" title={entry.name} aria-expanded={expanded}
            aria-current={entry.path === selected ? 'location' : undefined} onClick={toggle}>
            <span aria-hidden="true">{expanded ? '▾' : '▸'}</span><span>{entry.name}</span>
        </button>
        {expanded && (error ? <p className="error">{errorMessage(error, l)}</p>
            : children ? (children.length ? <ul>{children.map(child => <WorkspaceBranch key={child.path}
                entry={child} selected={selected} l={l} />)}</ul> : <p className="muted">{l('No subfolders', 'Aucun sous-dossier')}</p>)
                : <p className="muted">…</p>)}
    </li>
}
