// Search in tables: case- and accent-insensitive ("shogun" finds "Shōgun"), several words must all match, and the
// matched parts of a visible cell can be highlighted. Pure, so a 12k-row table filters within a frame.

const ascii = /^[\x00-\x7f]*$/u
const wide = /[^\x00-\x7f]/gu
const marks = /\p{M}+/gu
/** Each non-ASCII character folded once: "ō" to "o", "É" to "e", a combining accent to nothing. */
const folded = new Map<string, string>()
const fold = (character: string) => {
    let value = folded.get(character)
    if (value === undefined) { value = character.normalize('NFD').replace(marks, '').toLowerCase(); folded.set(character, value) }
    return value
}

/** Lower case without accents. Only the non-ASCII characters go through Unicode normalisation, once each. */
export function normalizeText(text: string): string {
    const lower = text.toLowerCase()
    return ascii.test(lower) ? lower : lower.replace(wide, fold)
}

/** The words of a query, normalised; an empty query has none. */
export function queryTokens(query: string): string[] {
    const tokens = normalizeText(query).split(/\s+/u).filter(Boolean)
    return [...new Set(tokens)]
}

/** Every token appears somewhere in the normalised text. */
export function matchesTokens(haystack: string, tokens: readonly string[]): boolean {
    for (const token of tokens) if (!haystack.includes(token)) return false
    return true
}

/**
 * Rows whose searchable text holds every word of the query. `text` gives the meaningful columns of a row joined by a
 * separator; the normalised text can be cached per row object while it stays the same.
 */
export function filterByQuery<Row>(rows: readonly Row[], query: string, text: (row: Row) => string): Row[] {
    const tokens = queryTokens(query)
    if (!tokens.length) return rows as Row[]
    const result: Row[] = []
    for (const row of rows) if (matchesTokens(normalizeText(text(row)), tokens)) result.push(row)
    return result
}

/**
 * Ranges of the original text matched by the tokens, merged and in order. Each original character is normalised on
 * its own so the ranges map back to the text as written, accents included.
 */
export function highlightRanges(text: string, tokens: readonly string[]): [number, number][] {
    if (!tokens.length || !text) return []
    let folded = ''
    const origin: number[] = []
    for (let index = 0; index < text.length; index++) {
        const piece = normalizeText(text[index]!)
        for (let step = 0; step < piece.length; step++) { folded += piece[step]; origin.push(index) }
    }
    const ranges: [number, number][] = []
    for (const token of tokens) {
        let from = folded.indexOf(token)
        while (from >= 0) {
            ranges.push([origin[from]!, origin[from + token.length - 1]! + 1])
            from = folded.indexOf(token, from + token.length)
        }
    }
    ranges.sort((a, b) => a[0] - b[0])
    const merged: [number, number][] = []
    for (const range of ranges) {
        const last = merged.at(-1)
        if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1])
        else merged.push([range[0], range[1]])
    }
    return merged
}

/** A quick filter of a table: a label backed by a count from the data. Chips with nothing to show are not offered. */
export interface Chip<Id extends string = string> { id: Id; count: number }

/** Chips to offer: those with rows, and an active one even when it has none left (so it can be turned off). */
export function offeredChips<Id extends string>(chips: readonly Chip<Id>[], active: ReadonlySet<Id>): Chip<Id>[] {
    return chips.filter(chip => chip.count > 0 || active.has(chip.id))
}
