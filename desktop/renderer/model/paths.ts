// Display helpers for workspace-relative paths. The renderer never builds absolute paths.

export interface PathParts {
    folder: string
    name: string
}

export function splitPath(relative: string, separator = '/'): PathParts {
    const parts = relative.split('/').filter(Boolean)
    const name = parts.pop() ?? ''
    return { folder: parts.length ? parts.join(separator) + separator : '', name }
}

export function lastSegment(path: string | null | undefined): string {
    if (!path) return ''
    const trimmed = path.replace(/[/\\]+$/u, '')
    return trimmed.split(/[/\\]/u).at(-1) || trimmed
}

export interface Segment {
    text: string
    changed: boolean
}

/** Destination segments, each flagged when it differs from the source segment at the same depth. */
export function changedSegments(source: string, destination: string): Segment[] {
    const before = source.split('/').filter(Boolean)
    const after = destination.split('/').filter(Boolean)
    return after.map((text, index) => ({ text, changed: before[index] !== text }))
}

/** The separator the workspace root uses, so paths read like the system's own. */
export function separatorFor(root: string | null | undefined): string {
    return root && /^[a-z]:\\|^\\\\/iu.test(root) ? '\\' : '/'
}

export function displayPath(relative: string, separator: string): string {
    return separator === '/' ? relative : relative.replaceAll('/', separator)
}

export function fileName(path: string): string {
    return path.split('/').at(-1) ?? path
}
