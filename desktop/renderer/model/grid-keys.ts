// Keyboard movement in a table: arrows, Home and End, page by page, and type-ahead on the name column.

import { normalizeText } from './table-filter.ts'

/** The row index a navigation key leads to, or null for other keys. `page` is the number of rows in view. */
export function nextIndex(key: string, index: number, count: number, page: number): number | null {
    if (!count) return null
    const last = count - 1
    const from = index < 0 ? -1 : Math.min(index, last)
    const step = Math.max(1, page - 1)
    switch (key) {
        case 'ArrowDown': return Math.min(last, from + 1)
        case 'ArrowUp': return from < 0 ? 0 : Math.max(0, from - 1)
        case 'Home': return 0
        case 'End': return last
        case 'PageDown': return Math.min(last, Math.max(0, from) + step)
        case 'PageUp': return Math.max(0, from - step)
        default: return null
    }
}

/** Typed letters within this delay add to the same search. */
export const typeAheadDelay = 700

/** The text typed so far: a new letter after the delay starts a new search. */
export function typeAheadBuffer(previous: { text: string; at: number }, character: string, now: number): { text: string; at: number } {
    const text = now - previous.at > typeAheadDelay ? character : previous.text + character
    return { text, at: now }
}

/**
 * The next row whose label starts with the typed text. One letter moves to the next match after the current row
 * (pressing it again cycles); longer text keeps the current row while it still matches.
 */
export function typeAheadMatch(label: (index: number) => string, count: number, current: number, text: string): number | null {
    const wanted = normalizeText(text)
    if (!wanted || !count) return null
    // The same letter repeated cycles through the rows starting with it.
    const repeated = wanted.length > 1 && [...wanted].every(character => character === wanted[0])
    const search = repeated ? wanted[0]! : wanted
    const start = search.length > 1 && current >= 0 ? current : current + 1
    for (let offset = 0; offset < count; offset++) {
        const index = (Math.max(0, start) + offset) % count
        if (normalizeText(label(index)).startsWith(search)) return index
    }
    return null
}
