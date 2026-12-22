// Column sorting of tables. A click sorts ascending, a second descending, a third returns to the table's own order;
// Shift adds a secondary key. Text sorts naturally ("S01E2" before "S01E10") without regard to case or accents,
// numbers by value, and empty values always come last whatever the direction. Stable: equal rows keep their order.

import { normalizeText } from './table-filter.ts'

export type Direction = 'asc' | 'desc'
export interface SortKey { column: string; direction: Direction }
/** A value to sort by: text, a number (size, date, severity rank), or nothing (always last). */
export type SortValue = string | number | null | undefined

/** The keys after a click on a column header. */
export function nextSort(keys: readonly SortKey[], column: string, additive: boolean): SortKey[] {
    const index = keys.findIndex(key => key.column === column)
    const current = index >= 0 ? keys[index]! : null
    if (!additive) {
        if (current && keys.length === 1) return current.direction === 'asc' ? [{ column, direction: 'desc' }] : []
        return [{ column, direction: 'asc' }]
    }
    if (!current) return [...keys, { column, direction: 'asc' }]
    if (current.direction === 'asc') return keys.map(key => key.column === column ? { column, direction: 'desc' } : key)
    return keys.filter(key => key.column !== column)
}

/** Keys already computed: titles and statuses repeat across thousands of rows. Bounded so it never grows unchecked. */
const keys = new Map<string, string>()

/** Text as a key compared with < : no case, no accents, every run of digits prefixed by its length so 2 sorts before 10. */
export function naturalKey(text: string): string {
    let key = keys.get(text)
    if (key !== undefined) return key
    const folded = normalizeText(text.trim())
    key = ''
    let index = 0
    while (index < folded.length) {
        const start = index
        const digit = isDigit(folded.charCodeAt(index))
        while (index < folded.length && isDigit(folded.charCodeAt(index)) === digit) index++
        if (!digit) { key += folded.slice(start, index); continue }
        let first = start
        while (first < index - 1 && folded.charCodeAt(first) === 48) first++
        key += String.fromCharCode(48 + Math.min(index - first, 40)) + folded.slice(first, index)
    }
    if (keys.size > 50_000) keys.clear()
    keys.set(text, key)
    return key
}

function isDigit(code: number): boolean { return code >= 48 && code <= 57 }

type Prepared = string | number | null

function prepare(value: SortValue): Prepared {
    if (value === null || value === undefined) return null
    if (typeof value === 'number') return Number.isFinite(value) ? value : null
    const text = value.trim()
    return text && text !== '-' ? naturalKey(text) : null
}

function compare(a: Prepared, b: Prepared): number {
    if (typeof a === 'number' && typeof b === 'number') return a - b
    const left = String(a)
    const right = String(b)
    return left < right ? -1 : left > right ? 1 : 0
}

/**
 * Rows in the order of the keys. Values are read and prepared once per row, then compared; with no key the rows come
 * back as given (the table's own order).
 */
export function sortRows<Row>(rows: readonly Row[], keys: readonly SortKey[], values: Readonly<Record<string, ((row: Row) => SortValue) | undefined>>): Row[] {
    const active = keys.filter(key => values[key.column])
    if (!active.length) return rows as Row[]
    const readers = active.map(key => values[key.column]!)
    const signs = active.map(key => key.direction === 'asc' ? 1 : -1)
    const prepared = rows.map((row, index) => ({ row, index, keys: readers.map(read => prepare(read(row))) }))
    prepared.sort((a, b) => {
        for (let position = 0; position < readers.length; position++) {
            const left = a.keys[position]!
            const right = b.keys[position]!
            if (left === right) continue
            // Empty values last, in both directions.
            if (left === null) return 1
            if (right === null) return -1
            const order = compare(left, right)
            if (order) return order * signs[position]!
        }
        return a.index - b.index
    })
    return prepared.map(item => item.row)
}

/** Keys read back from storage: only known columns, each once, with a valid direction. */
export function readSort(saved: unknown, columns: ReadonlySet<string>): SortKey[] {
    if (!Array.isArray(saved)) return []
    const seen = new Set<string>()
    const keys: SortKey[] = []
    for (const item of saved) {
        if (!item || typeof item !== 'object') continue
        const { column, direction } = item as Record<string, unknown>
        if (typeof column !== 'string' || !columns.has(column) || seen.has(column) || (direction !== 'asc' && direction !== 'desc')) continue
        seen.add(column)
        keys.push({ column, direction })
    }
    return keys.slice(0, 3)
}
