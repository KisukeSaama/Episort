import assert from 'node:assert/strict'
import { test } from 'node:test'
import { filterByQuery, highlightRanges, matchesTokens, normalizeText, offeredChips, queryTokens } from '../renderer/model/table-filter.ts'
import { naturalKey, nextSort, readSort, sortRows } from '../renderer/model/table-sort.ts'
import { autoFitWidth, clampWidth, gridTemplate, keyboardWidth, readView, tableWidth, visibleColumns } from '../renderer/model/table-columns.ts'
import type { ColumnLayout } from '../renderer/model/table-columns.ts'
import { emptyRange, extendRange, hiddenCount, selectAll, setRow, toggleRow } from '../renderer/model/selection-range.ts'
import { nextIndex, typeAheadBuffer, typeAheadMatch } from '../renderer/model/grid-keys.ts'

const synthetic = Array.from({ length: 12_000 }, (_, index) => ({
    path: `Group ${index % 60}/Shōgun.${index % 7}.S0${index % 9 + 1}E${index % 120 + 1}.1080p.mkv`,
    title: index % 3 ? `Série ${index % 40}` : 'Example Show',
    size: (index * 7919) % 100_000,
}))

test('search ignores case and accents and needs every word', () => {
    assert.equal(normalizeText('Shōgun ÉTÉ'), 'shogun ete')
    assert.deepEqual(queryTokens('  Shogun  s01 shogun '), ['shogun', 's01'])
    assert.equal(matchesTokens('shogun - s01e02', ['shogun', 's01']), true)
    assert.equal(matchesTokens('shogun - s02e02', ['shogun', 's01']), false)
    const rows = [{ name: 'Shōgun S01E01' }, { name: 'Severance S01E01' }]
    assert.deepEqual(filterByQuery(rows, 'shogun', row => row.name).map(row => row.name), ['Shōgun S01E01'])
    assert.equal(filterByQuery(rows, '   ', row => row.name), rows)
})

test('highlights map back to the written text, accents included', () => {
    assert.deepEqual(highlightRanges('Shōgun - Shogun', ['shogun']), [[0, 6], [9, 15]])
    assert.deepEqual(highlightRanges('Example Show', ['ex', 'show', 'xam']), [[0, 4], [8, 12]])
    assert.deepEqual(highlightRanges('abc', []), [])
})

test('chips are offered only with rows, or while active', () => {
    const chips = [{ id: 'review', count: 2 }, { id: 'ignored', count: 0 }, { id: 'checked', count: 0 }]
    assert.deepEqual(offeredChips(chips, new Set(['checked'])).map(chip => chip.id), ['review', 'checked'])
})

/** Best of five runs: the time of the work itself, not of other test files running beside it. */
function best(work: () => unknown): number {
    let fastest = Infinity
    for (let run = 0; run < 5; run++) { const start = performance.now(); work(); fastest = Math.min(fastest, performance.now() - start) }
    return fastest
}

/**
 * Timing on a shared machine is noisy (test files run in parallel, CI runners are slow and loaded): the budget says what
 * the work aims for, the assertion only catches a change of scale (twice the budget locally, ten times on CI).
 */
function withinBudget(elapsed: number, budget: number, what: string): void {
    const ceiling = budget * (process.env.CI ? 10 : 2)
    assert(elapsed < ceiling, `${what} in ${elapsed.toFixed(1)} ms (aim ${budget} ms, ceiling ${ceiling} ms)`)
}

test('filtering 12k rows stays within a frame', () => {
    const result = filterByQuery(synthetic, 'shogun s03', row => `${row.path}\u0000${row.title}`)
    const elapsed = best(() => filterByQuery(synthetic, 'shogun s03', row => `${row.path}\u0000${row.title}`))
    assert(result.length > 0)
    withinBudget(elapsed, 15, 'filtered')
})

test('header clicks cycle ascending, descending, then the table order; Shift adds keys', () => {
    assert.deepEqual(nextSort([], 'name', false), [{ column: 'name', direction: 'asc' }])
    assert.deepEqual(nextSort([{ column: 'name', direction: 'asc' }], 'name', false), [{ column: 'name', direction: 'desc' }])
    assert.deepEqual(nextSort([{ column: 'name', direction: 'desc' }], 'name', false), [])
    assert.deepEqual(nextSort([{ column: 'name', direction: 'desc' }], 'size', false), [{ column: 'size', direction: 'asc' }])
    const two = nextSort([{ column: 'name', direction: 'asc' }], 'size', true)
    assert.deepEqual(two, [{ column: 'name', direction: 'asc' }, { column: 'size', direction: 'asc' }])
    assert.deepEqual(nextSort(two, 'size', true), [{ column: 'name', direction: 'asc' }, { column: 'size', direction: 'desc' }])
    assert.deepEqual(nextSort(nextSort(two, 'size', true), 'size', true), [{ column: 'name', direction: 'asc' }])
})

test('text sorts naturally, empty values last in both directions, ties keep their order', () => {
    assert(naturalKey('S01E2') < naturalKey('S01E10'))
    assert(naturalKey('Episode 9') < naturalKey('Episode 10'))
    assert(naturalKey('école') < naturalKey('Eden 2'))
    const rows = [{ name: 'S01E10', size: 3 }, { name: '-', size: null }, { name: 'S01E2', size: 1 }, { name: 's01e2', size: 2 }]
    const values = { name: (row: typeof rows[number]) => row.name, size: (row: typeof rows[number]) => row.size }
    assert.deepEqual(sortRows(rows, [{ column: 'name', direction: 'asc' }], values).map(row => row.size), [1, 2, 3, null])
    assert.deepEqual(sortRows(rows, [{ column: 'name', direction: 'desc' }], values).map(row => row.size), [3, 1, 2, null])
    assert.deepEqual(sortRows(rows, [{ column: 'size', direction: 'desc' }], values).map(row => row.size), [3, 2, 1, null])
    assert.equal(sortRows(rows, [], values), rows)
    assert.deepEqual(readSort([{ column: 'name', direction: 'desc' }, { column: 'name', direction: 'asc' }, { column: 'x', direction: 'asc' }, 'bad'], new Set(['name'])),
        [{ column: 'name', direction: 'desc' }])
})

test('sorting 12k rows on two keys stays fast', () => {
    const keys = [{ column: 'title', direction: 'asc' as const }, { column: 'path', direction: 'desc' as const }]
    const sorted = sortRows(synthetic, keys, { title: row => row.title, path: row => row.path })
    // A fresh copy of the rows each run, so no run reuses the previous order.
    const elapsed = best(() => sortRows([...synthetic].reverse(), keys, { title: row => row.title, path: row => row.path }))
    assert.equal(sorted.length, synthetic.length)
    withinBudget(elapsed, 20, 'sorted')
})

const layout: ColumnLayout[] = [
    { id: 'check', width: 40, fixed: true },
    { id: 'name', width: 280, flex: true },
    { id: 'status', width: 140 },
    { id: 'size', width: 96, priority: 1 },
    { id: 'path', width: 240, visible: false, priority: 0 },
]

test('column views keep only sane remembered values', () => {
    const view = readView({ widths: { name: 300, status: 5, size: 'wide', check: 99 }, shown: { path: true, size: 'no' } }, layout)
    assert.deepEqual(view, { widths: { name: 300 }, shown: { path: true } })
    assert.deepEqual(readView(null, layout), { widths: {}, shown: {} })
    assert.equal(gridTemplate(layout.slice(0, 3), view), '40px minmax(300px, 1fr) 140px')
    assert.equal(tableWidth(layout.slice(0, 3), view), 480)
})

test('hidden, empty and least useful columns give way', () => {
    const view = { widths: {}, shown: {} }
    assert.deepEqual(visibleColumns(layout, view, 0).map(column => column.id), ['check', 'name', 'status', 'size'])
    assert.deepEqual(visibleColumns(layout, view, 0, new Set(['size'])).map(column => column.id), ['check', 'name', 'status'])
    assert.deepEqual(visibleColumns(layout, { widths: {}, shown: { path: true } }, 600).map(column => column.id), ['check', 'name', 'status', 'path'])
    assert.deepEqual(visibleColumns(layout, { widths: {}, shown: { path: true } }, 500).map(column => column.id), ['check', 'name', 'status', 'path'])
    // Widths the user dragged never push another column out.
    assert.deepEqual(visibleColumns(layout, { widths: { name: 900 }, shown: {} }, 600).map(column => column.id), ['check', 'name', 'status', 'size'])
    assert.deepEqual(visibleColumns(layout, view, 2000).map(column => column.id), ['check', 'name', 'status', 'size'])
})

test('widths stay within limits; auto-fit takes the widest content', () => {
    assert.equal(clampWidth(10), 48)
    assert.equal(clampWidth(5000), 1000)
    assert.equal(autoFitWidth([120.2, 80, Number.NaN], 60, 24), 145)
    assert.equal(autoFitWidth([], 30, 24, 80), 80)
    assert.equal(keyboardWidth('ArrowRight', 100, false), 116)
    assert.equal(keyboardWidth('ArrowLeft', 100, true), 36)
    assert.equal(keyboardWidth('Enter', 100, false), null)
})

const order = ['a', 'b', 'c', 'd', 'e']
const all = () => true

test('Space toggles, Shift extends from the anchor over the earlier selection', () => {
    let state = toggleRow(emptyRange, 'a', all)
    assert.deepEqual([...state.selected], ['a'])
    state = toggleRow(state, 'c', all)
    state = extendRange(state, order, 'e', all)
    assert.deepEqual([...state.selected].sort(), ['a', 'c', 'd', 'e'])
    // The range shrinks back without losing what preceded it.
    state = extendRange(state, order, 'd', all)
    assert.deepEqual([...state.selected].sort(), ['a', 'c', 'd'])
    state = extendRange(state, order, 'b', all)
    assert.deepEqual([...state.selected].sort(), ['a', 'b', 'c'])
    assert.deepEqual([...toggleRow(state, 'a', all).selected].sort(), ['b', 'c'])
})

test('rows that cannot be selected are skipped; Ctrl+A takes the visible ones only', () => {
    const selectable = (key: string) => key !== 'c'
    const state = extendRange({ ...emptyRange, anchor: 'a' }, order, 'e', selectable)
    assert.deepEqual([...state.selected].sort(), ['a', 'b', 'd', 'e'])
    assert.deepEqual([...setRow(emptyRange, 'c', true, selectable).selected], [])
    assert.deepEqual([...selectAll(['b', 'c'], selectable).selected], ['b'])
    assert.equal(hiddenCount(new Set(['a', 'b', 'z']), new Set(['a'])), 2)
    // Without an anchor the range starts at the row reached.
    assert.deepEqual([...extendRange(emptyRange, order, 'b', all).selected], ['b'])
})

test('navigation keys and type-ahead', () => {
    assert.equal(nextIndex('ArrowDown', -1, 5, 3), 0)
    assert.equal(nextIndex('ArrowDown', 4, 5, 3), 4)
    assert.equal(nextIndex('ArrowUp', 0, 5, 3), 0)
    assert.equal(nextIndex('PageDown', 0, 50, 10), 9)
    assert.equal(nextIndex('PageUp', 30, 50, 10), 21)
    assert.equal(nextIndex('End', 0, 50, 10), 49)
    assert.equal(nextIndex('Enter', 0, 50, 10), null)
    assert.equal(nextIndex('ArrowDown', 0, 0, 10), null)
    const labels = ['Alpha', 'Beta', 'Bravo', 'Élan', 'beta 2']
    const label = (index: number) => labels[index]!
    assert.equal(typeAheadMatch(label, labels.length, 0, 'b'), 1)
    assert.equal(typeAheadMatch(label, labels.length, 1, 'b'), 2)
    assert.equal(typeAheadMatch(label, labels.length, 2, 'bb'), 4)
    assert.equal(typeAheadMatch(label, labels.length, 1, 'bet'), 1)
    assert.equal(typeAheadMatch(label, labels.length, 0, 'el'), 3)
    assert.equal(typeAheadMatch(label, labels.length, 0, 'z'), null)
    assert.deepEqual(typeAheadBuffer({ text: 'b', at: 0 }, 'e', 300), { text: 'be', at: 300 })
    assert.deepEqual(typeAheadBuffer({ text: 'be', at: 0 }, 'a', 900), { text: 'a', at: 900 })
})
