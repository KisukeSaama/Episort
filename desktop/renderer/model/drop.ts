export type DropVerdict = { kind: 'add'; paths: string[] } | { kind: 'refuse' } | { kind: 'busy' }

/**
 * What a drop on the window does: the folders and files that carry a path are added (main checks each one and says
 * which it refused); a drop without any path (dragged from a web page) or during a sort is refused in one sentence.
 */
export function dropVerdict(input: { busy: boolean; items: readonly { folder: boolean; path: string }[] }): DropVerdict {
    if (input.busy) return { kind: 'busy' }
    const paths = [...new Set(input.items.map(item => item.path).filter(Boolean))]
    if (!paths.length) return { kind: 'refuse' }
    return { kind: 'add', paths }
}
