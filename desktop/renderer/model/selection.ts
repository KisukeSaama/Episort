import type { AnalysisItem, WorkspaceState } from '../../shared/model.ts'
import type { Locale } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/messages.ts'
import { lastSegment } from './paths.ts'

/** What the analysis is made of: a change of items or destination makes the analysis on screen stale. */
export function selectionKey(workspace: Pick<WorkspaceState, 'items' | 'destination' | 'connection' | 'kind'>): string {
    const items = (workspace.items ?? []).map(item => item.kind + ':' + item.path).join('\n')
    // The session may open or close beside a local analysis without changing it.
    const connection = workspace.kind === 'sftp' && workspace.connection ? `${workspace.connection.username}@${workspace.connection.host}:${workspace.connection.port}` : ''
    return `${connection}\n${workspace.destination?.path ?? ''}\n${items}`
}

/** Items main refused (dialog, drop, server browser) in one sentence: the first one named, with what to do. */
export function refusedMessage(refused: readonly { path: string; error: string }[], locale: Pick<Locale, 't' | 'error'>): string | null {
    const [first] = refused
    if (!first) return null
    const reason = locale.error(first.error)
    if (refused.length === 1) return locale.t('selection.refused.one', { name: lastSegment(first.path) || first.path || '-', reason })
    return locale.t('selection.refused.many', { count: refused.length, reason })
}

/** Where an item sits: its folder relative to the analysed folder when it is inside, else its absolute parent. */
export function itemLocation(item: Pick<AnalysisItem, 'path' | 'relative'>, separator: string): string {
    if (item.relative !== null) {
        const parts = item.relative.split('/').filter(Boolean)
        parts.pop()
        return parts.join(separator)
    }
    const trimmed = item.path.replace(/[/\\]+$/u, '')
    const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
    return cut > 0 ? trimmed.slice(0, cut) : cut === 0 ? trimmed.slice(0, 1) : ''
}

/**
 * The location line of each selected item. Several items sharing one parent say nothing (the same path repeated on
 * every row is noise; the full path stays in the tooltip). Otherwise an item inside the analysed folder starts from that
 * folder's name ("Videos\Downloads"); a lone item, or one outside it, gives its full parent folder.
 */
export function itemPlaces(items: readonly Pick<AnalysisItem, 'path' | 'relative'>[], folder: string | null, separator: string): (string | null)[] {
    const parents = items.map(item => itemLocation({ path: item.path, relative: null }, separator))
    if (items.length === 1) return parents
    if (parents.every(parent => parent === parents[0])) return items.map(() => null)
    const base = lastSegment(folder) || folder
    return items.map((item, index) => {
        if (item.relative === null || !base) return parents[index] ?? null
        const inside = itemLocation(item, separator)
        return inside ? base + separator + inside : base
    })
}

/** Whether adding items of `side` starts a new selection: an analysis never mixes this computer and a server. */
export function replacesSelection(workspace: Pick<WorkspaceState, 'items' | 'kind'>, side: WorkspaceState['kind']): boolean {
    return workspace.kind !== side && !!workspace.items?.length
}

/** "2 folders and 1 file": the selection in words, for the headline of the selection step. */
export function selectionTitle(items: readonly Pick<AnalysisItem, 'kind'>[], t: Locale['t']): string {
    const folders = items.filter(item => item.kind === 'folder').length
    const files = items.length - folders
    if (folders && files) return t('selection.title.both', { folders: t('selection.folders', { count: folders }), files: t('selection.files', { count: files }) })
    return folders ? t('selection.title', { what: t('selection.folders', { count: folders }) }) : t('selection.title', { what: t('selection.files', { count: files }) })
}

export type SelectionBlock = { key: MessageKey; action: 'destination' | 'remove' | 'connect' } | null

/** Why "Analyse" cannot run on this selection, with the action that fixes it; null when it can. */
export function selectionBlock(workspace: Pick<WorkspaceState, 'items' | 'destination' | 'destinationRequired'>): SelectionBlock {
    const items = workspace.items ?? []
    if (!items.length) return null
    if (workspace.destinationRequired || !workspace.destination) return { key: 'selection.block.destination', action: 'destination' }
    if (workspace.destination.error) return { key: 'selection.block.destinationError', action: 'destination' }
    if (items.some(item => item.error === 'ITEMS_CONNECTION_MIXED')) return { key: 'selection.block.mixed', action: 'remove' }
    if (items.some(item => item.error === 'ITEM_OTHER_VOLUME')) return { key: 'selection.block.volume', action: 'destination' }
    if (items.some(item => item.error)) return { key: 'selection.block.item', action: 'remove' }
    return null
}
