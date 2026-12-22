// Multi-selection of table rows, as in a file manager: Space or Ctrl+click toggles a row and sets the anchor, Shift
// extends from the anchor to the focused row (on top of what was selected before the range started), Ctrl+A takes
// every visible selectable row, Escape clears. Rows are named by their key; the order is the displayed order.

export interface RangeState {
    selected: ReadonlySet<string>
    /** Where a Shift range starts. */
    anchor: string | null
    /** The selection before the current range, kept when the range grows or shrinks. */
    base: ReadonlySet<string>
}

export type Selectable = (key: string) => boolean

export const emptyRange: RangeState = { selected: new Set(), anchor: null, base: new Set() }

/** Toggles one row; it becomes the anchor of the next range. */
export function toggleRow(state: RangeState, key: string, selectable: Selectable): RangeState {
    const selected = new Set(state.selected)
    if (selected.has(key)) selected.delete(key)
    else if (selectable(key)) selected.add(key)
    return { selected, anchor: key, base: selected }
}

/** Sets one row on or off (a checkbox); it becomes the anchor. */
export function setRow(state: RangeState, key: string, value: boolean, selectable: Selectable): RangeState {
    const selected = new Set(state.selected)
    if (value && selectable(key)) selected.add(key)
    else if (!value) selected.delete(key)
    return { selected, anchor: key, base: selected }
}

/**
 * Selects from the anchor to `key` in the displayed order, on top of the selection that preceded the range. Rows
 * that cannot be selected inside the range are skipped. Without an anchor (or when it is no longer shown) the range
 * starts at `key`.
 */
export function extendRange(state: RangeState, order: readonly string[], key: string, selectable: Selectable): RangeState {
    const to = order.indexOf(key)
    if (to < 0) return state
    const anchorIndex = state.anchor === null ? -1 : order.indexOf(state.anchor)
    const from = anchorIndex < 0 ? to : anchorIndex
    const selected = new Set(state.base)
    for (let index = Math.min(from, to); index <= Math.max(from, to); index++) {
        const item = order[index]!
        if (selectable(item)) selected.add(item)
    }
    return { selected, anchor: anchorIndex < 0 ? key : state.anchor, base: state.base }
}

/** Every displayed row that can be selected, and only those: a filter limits what Ctrl+A takes. */
export function selectAll(order: readonly string[], selectable: Selectable): RangeState {
    const selected = new Set(order.filter(selectable))
    return { selected, anchor: null, base: selected }
}

/** The selection as given from outside (a checkbox column, a store), keeping the anchor when it still makes sense. */
export function fromSelection(selected: ReadonlySet<string>, previous: RangeState): RangeState {
    if (selected === previous.selected) return previous
    return { selected, anchor: previous.anchor, base: selected }
}

/** How many selected rows the current filter hides: bulk actions say so rather than act on them silently. */
export function hiddenCount(selected: ReadonlySet<string>, shown: ReadonlySet<string>): number {
    let count = 0
    for (const key of selected) if (!shown.has(key)) count++
    return count
}
