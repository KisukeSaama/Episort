import path from 'node:path'
import type { AnalysisItemRef } from '../shared/model.ts'
import { absoluteKey, commonFolder, insideFolder } from '../filesystem/folder-path.ts'

/**
 * The items of one analysis: absolute folders and files, all on one connection, in the order the user added them.
 * No item lies inside another: a file or folder inside a selected folder is absorbed by it, and a folder added
 * above selected items absorbs them.
 */
export function mergeItems(existing: readonly AnalysisItemRef[], added: readonly AnalysisItemRef[], remote: boolean): {
    items: AnalysisItemRef[]
    /** Added paths already covered by a selected folder (or selected already). */
    absorbed: string[]
} {
    const key = (value: string) => absoluteKey(value, remote)
    const items = [...existing]
    const absorbed: string[] = []
    for (const item of added) {
        const covered = items.some(other => key(other.path) === key(item.path)
            || (other.kind === 'folder' && insideFolder(other.path, item.path, remote)))
        if (covered) { absorbed.push(item.path); continue }
        const kept = item.kind === 'folder' ? items.filter(other => !insideFolder(item.path, other.path, remote)) : items
        items.splice(0, items.length, ...kept, item)
    }
    return { items, absorbed }
}

/** The folder an item contributes to the default destination: a folder itself, the folder holding a file. */
export function holderOf(item: AnalysisItemRef, remote: boolean): string {
    return item.kind === 'folder' ? item.path : (remote ? path.posix : path).dirname(item.path)
}

/** The default destination: the deepest folder holding every item, or null when they share none (other drives). */
export function defaultDestination(items: readonly AnalysisItemRef[], remote: boolean): string | null {
    return commonFolder(items.map(item => holderOf(item, remote)), remote)
}

/** Display name of an item: its last segment, or the whole path for a drive or `/`. */
export function itemName(value: string, remote: boolean): string {
    return (remote ? path.posix : path).basename(value) || value
}
