/** What copyPaths needs from a workspace: the bounds check and the absolute form of a relative path. */
export interface PathResolver {
    within(relative: string): boolean
    absolute(relative: string): string
}

/** Most rows one copy takes: a table never shows more, and the clipboard stays reasonable. */
export const copyLimit = 50_000

/** A path relative to the workspace root, as the renderer sends it; null for anything else. */
function relative(value: unknown): string | null {
    if (typeof value !== 'string' || value === '' || value.length > 4096) return null
    if (value.startsWith('/') || value.includes('\\') || /^[a-z]:/iu.test(value) || value.includes('\0')) return null
    return value
}

/** The absolute form of a relative path inside the analysis bounds, or null when it is outside them or unsafe. */
function resolve(workspace: PathResolver, value: unknown): string | null {
    const path = relative(value)
    if (path === null || !workspace.within(path)) return null
    try { return workspace.absolute(path) } catch { return null }
}

/**
 * The lines to copy for table rows sent by the renderer (untrusted): an absolute path per row, or "source → destination"
 * for a step. A row outside the selected items and the destination is left out. FILE_UNAVAILABLE when none is left.
 */
export function pathLines(workspace: PathResolver, entries: unknown): string[] {
    if (!Array.isArray(entries) || !entries.length || entries.length > copyLimit) throw new Error('FILE_UNAVAILABLE')
    const lines: string[] = []
    for (const entry of entries) {
        if (typeof entry === 'string') {
            const absolute = resolve(workspace, entry)
            if (absolute !== null) lines.push(absolute)
            continue
        }
        if (!entry || typeof entry !== 'object') continue
        const { source, destination } = entry as Record<string, unknown>
        const from = resolve(workspace, source)
        if (from === null) continue
        const to = destination === '' || destination === undefined ? null : resolve(workspace, destination)
        // A destination outside the bounds is not shown: the row copies as its source alone.
        lines.push(to === null ? from : `${from} → ${to}`)
    }
    if (!lines.length) throw new Error('FILE_UNAVAILABLE')
    return lines
}
