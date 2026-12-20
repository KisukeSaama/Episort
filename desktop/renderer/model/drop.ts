export type DropVerdict = { kind: 'add'; paths: string[] } | { kind: 'refuse' } | { kind: 'busy' } | { kind: 'server' }

/**
 * What a drop on the window does: the folders and files that carry a path are added (main checks each one and says
 * which it refused); a drop without any path (dragged from a web page), during a sort or while a server is connected is
 * refused in one sentence.
 */
export function dropVerdict(input: { busy: boolean; remote?: boolean; items: readonly { folder: boolean; path: string }[] }): DropVerdict {
    if (input.busy) return { kind: 'busy' }
    const paths = [...new Set(input.items.map(item => item.path).filter(Boolean))]
    if (!paths.length) return { kind: 'refuse' }
    if (input.remote) return { kind: 'server' }
    return { kind: 'add', paths }
}
