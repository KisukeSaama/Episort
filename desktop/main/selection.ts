import path from 'node:path'
import type { AnalysisItemRef } from '../shared/model.ts'
import { filenameContext, holdsTitles, keyFor, parseInFolder, videoExtension } from '../domain/filename.ts'
import { absoluteKey, commonFolder, insideFolder } from '../filesystem/folder-path.ts'
import type { FileSystem } from '../filesystem/workspace.ts'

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

/** The deepest folder holding every item, or null when they share none (other drives). */
export function commonHolder(items: readonly AnalysisItemRef[], remote: boolean): string | null {
    return commonFolder(items.map(item => holderOf(item, remote)), remote)
}

/** More sub-folders than a release has: the folder is a collection, not read further. */
const releaseFolders = 40

/** Titles of the selected videos (keyFor keys): the selected files, and those of selected folders and their direct sub-folders. */
async function selectedTitles(items: readonly AnalysisItemRef[], remote: boolean, fs: Pick<FileSystem, 'entries'>): Promise<Set<string>> {
    const paths = remote ? path.posix : path
    const titles = new Set<string>()
    const add = (folder: string, name: string) => {
        if (!videoExtension.test(name)) return
        const pattern = parseInFolder(name, filenameContext(paths.basename(folder), paths.basename(paths.dirname(folder))))
        const key = pattern.kind === 'extra' || pattern.kind === 'unknown' ? '' : keyFor(pattern.title)
        if (key) titles.add(key)
    }
    for (const item of items) {
        if (item.kind === 'file') { add(paths.dirname(item.path), paths.basename(item.path)); continue }
        const entries = await fs.entries(item.path)
        for (const entry of entries) if (entry.type === 'file') add(item.path, entry.name)
        const folders = entries.filter(entry => entry.type === 'folder')
        if (folders.length > releaseFolders) return new Set()
        for (let offset = 0; offset < folders.length; offset += 8) {
            await Promise.all(folders.slice(offset, offset + 8).map(async folder => {
                const inside = paths.join(item.path, folder.name)
                for (const entry of await fs.entries(inside).catch(() => [])) if (entry.type === 'file') add(inside, entry.name)
            }))
        }
    }
    return titles
}

/**
 * The default destination: the deepest folder holding every item, or null when they share none. When that folder is
 * the one of the selected series or film ("[Group] Show (Season 1) [1080p]", "Show/Season 1"), the library goes beside
 * it, never inside; a folder above that cannot be read or written keeps the library in the deepest folder.
 */
export async function defaultDestination(
    items: readonly AnalysisItemRef[], remote: boolean, fs: Pick<FileSystem, 'entries' | 'info' | 'writable'>,
): Promise<string | null> {
    const holder = commonHolder(items, remote)
    if (holder === null) return null
    const paths = remote ? path.posix : path
    if (paths.dirname(holder) === holder) return holder
    const titles = await selectedTitles(items, remote, fs).catch(() => new Set<string>())
    let folder = holder
    while (paths.dirname(folder) !== folder && holdsTitles(paths.basename(folder), titles)) folder = paths.dirname(folder)
    if (folder === holder) return holder
    const usable = await fs.info(folder).then(async info => info?.type === 'folder' && (!fs.writable || await fs.writable(folder))).catch(() => false)
    return usable ? folder : holder
}

/** Display name of an item: its last segment, or the whole path for a drive or `/`. */
export function itemName(value: string, remote: boolean): string {
    return (remote ? path.posix : path).basename(value) || value
}
