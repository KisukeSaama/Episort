import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode } from 'react'
import { ArrowDown, ArrowUp, Check, Copy, RotateCcw, Search, X } from 'lucide-react'
import { nextIndex, typeAheadBuffer, typeAheadMatch } from '../model/grid-keys.ts'
import { emptyRange, extendRange, fromSelection, selectAll, toggleRow } from '../model/selection-range.ts'
import type { RangeState } from '../model/selection-range.ts'
import { autoFitWidth, clampWidth, gridTemplate, keyboardWidth, readView, tableWidth, visibleColumns, widthOf, chosen } from '../model/table-columns.ts'
import type { ColumnLayout, TableView } from '../model/table-columns.ts'
import { highlightRanges, queryTokens } from '../model/table-filter.ts'
import { nextSort, readSort, sortRows } from '../model/table-sort.ts'
import type { SortKey, SortValue } from '../model/table-sort.ts'
import type { CopyEntry } from '../../shared/model.ts'
import { api } from '../api.ts'
import * as actions from '../store/actions.ts'
import { useLocale } from '../store/locale.ts'
import { openContextMenu } from './context-menu.tsx'
import type { ContextItem } from './context-menu.tsx'
import { VirtualList } from './virtual.tsx'
import type { VirtualHandle } from './virtual.tsx'

/**
 * One table component for every list of rows: resizable, sortable and hideable columns remembered per table, a
 * keyboard model like a file manager (arrows, pages, type-ahead, Space, Shift and Ctrl ranges, Ctrl+A, Ctrl+C, the
 * Menu key), virtualised rows, and the words searched highlighted in the cells. See docs/design-system.md, "Data grid".
 */

export interface GridColumn<Row> extends ColumnLayout {
    label: string
    /** Header content in place of the label (the select-all checkbox). */
    header?: ReactNode
    /** The header label is read by screen readers only (a column of row actions). */
    quiet?: boolean
    numeric?: boolean
    /** Sortable when present: the value the column sorts by. */
    sort?: (row: Row) => SortValue
    /** Whether a row has a value here; a column empty for every row stays hidden (it remains in the chooser). */
    has?: (row: Row) => boolean
    /** `first`: the row opens its block (see DataGridProps.blockOf). */
    cell: (row: Row, first: boolean) => ReactNode
    /** Extra class of the cells. */
    className?: string
}

interface Stored { widths?: unknown; shown?: unknown; sort?: unknown }
const storageKey = (id: string) => `episort.table.${id}`
function load(id: string): Stored {
    try { const value: unknown = JSON.parse(localStorage.getItem(storageKey(id)) ?? 'null'); return value && typeof value === 'object' ? value as Stored : {} } catch { return {} }
}
function save(id: string, view: TableView, sort: readonly SortKey[]) {
    try { localStorage.setItem(storageKey(id), JSON.stringify({ widths: view.widths, shown: view.shown, sort })) } catch { /* The table keeps its view in memory. */ }
}

/** The words of the current search, for the cells to highlight. */
const Tokens = createContext<readonly string[]>([])

/** Text with the searched words marked. */
export function Highlight({ text }: { text: string }) {
    const tokens = useContext(Tokens)
    const ranges = tokens.length ? highlightRanges(text, tokens) : []
    if (!ranges.length) return <>{text}</>
    const parts: ReactNode[] = []
    let at = 0
    for (const [from, to] of ranges) {
        if (from > at) parts.push(text.slice(at, from))
        parts.push(<mark key={from} className="match">{text.slice(from, to)}</mark>)
        at = to
    }
    if (at < text.length) parts.push(text.slice(at))
    return <>{parts}</>
}

export interface DataGridProps<Row> {
    /** Names the remembered widths, columns and sort. */
    id: string
    label: string
    rows: readonly Row[]
    rowKey: (row: Row) => string
    columns: readonly GridColumn<Row>[]
    rowHeight: number
    /** The searched text, for highlighting; filtering is the caller's (it also feeds counts and chips). */
    query?: string
    /** Order used when no column sorts (the table's own order is the order of `rows` otherwise). */
    defaultOrder?: (rows: readonly Row[]) => Row[]
    selected?: ReadonlySet<string>
    onSelect?: (selected: Set<string>) => void
    selectable?: (row: Row) => boolean
    focused?: string | null
    onFocusRow?: (key: string | null) => void
    /** A plain click on a row, after it takes the focus (the files table opens its sheet). */
    onRowClick?: (row: Row) => void
    /** Enter or a double click. */
    onActivate?: (row: Row) => void
    /** Delete: the rows selected, or the focused one. */
    onDelete?: (rows: Row[]) => void
    /**
     * Ctrl+C and "Copy": the path of each row relative to the analysed folder, or a step from source to destination.
     * Main writes them as absolute paths, kept to the analysis (api.copyPaths): the page never holds absolute paths.
     */
    copyPath?: (row: Row) => CopyEntry
    /** The run the rows belong to (a history entry), when it is not the analysis on screen. */
    copyRun?: string | null
    contextItems?: (rows: Row[]) => ContextItem[]
    /** The label type-ahead searches (the name). */
    typeAhead?: (row: Row) => string
    /** What rows shown one after the other share (a series): a rule separates two blocks and cells know the first row. */
    blockOf?: (row: Row) => string
    rowClass?: (row: Row) => string
    rowTitle?: (row: Row) => string | undefined
    /** Said when sorting by a column: the plan says its execution order does not change. */
    sortNote?: string
    empty?: ReactNode
    className?: string
    style?: CSSProperties
    /** Style of the scrolling list itself (a fixed height inside a details panel). */
    listStyle?: CSSProperties
    minHeight?: number
}

export function DataGrid<Row>(props: DataGridProps<Row>) {
    const { id, label, rows, rowKey, columns, rowHeight, query = '', defaultOrder, selected: given, onSelect, selectable, onFocusRow, onRowClick, onActivate,
        onDelete, copyPath, copyRun = null, contextItems, typeAhead, blockOf, rowClass, rowTitle, sortNote, empty, className = '', style, listStyle, minHeight } = props
    const locale = useLocale()
    const { t } = locale
    const frame = useRef<HTMLDivElement>(null)
    const list = useRef<VirtualHandle>(null)
    const known = useMemo(() => new Set(columns.filter(column => column.sort).map(column => column.id)), [columns])
    const [view, setView] = useState<TableView>(() => readView(load(id), columns))
    const [sort, setSort] = useState<SortKey[]>(() => readSort(load(id).sort, known))
    const [width, setWidth] = useState(0)
    useEffect(() => { save(id, view, sort) }, [id, view, sort])
    // Rows in the order shown: a column sort, else the table's default order.
    const ordered = useMemo(() => sort.length ? sortRows(rows, sort, Object.fromEntries(columns.map(column => [column.id, column.sort])))
        : defaultOrder ? defaultOrder(rows) : rows as Row[], [rows, sort, columns, defaultOrder])
    const keys = useMemo(() => ordered.map(rowKey), [ordered, rowKey])
    const index = useMemo(() => new Map(keys.map((key, position) => [key, position])), [keys])
    const emptyColumns = useMemo(() => new Set(columns.filter(column => column.has && !rows.some(column.has)).map(column => column.id)), [columns, rows])
    const shown = useMemo(() => visibleColumns(columns, view, width, emptyColumns), [columns, view, width, emptyColumns])
    const template = gridTemplate(shown, view)
    const total = tableWidth(shown, view)
    const tokens = useMemo(() => queryTokens(query), [query])

    // Focus: controlled by the caller when it gives one, otherwise kept here.
    const [ownFocus, setOwnFocus] = useState<string | null>(null)
    const focused = props.focused !== undefined ? props.focused : ownFocus
    const focusRow = useCallback((key: string | null) => { if (onFocusRow) onFocusRow(key); else setOwnFocus(key) }, [onFocusRow])
    const selected = given ?? emptySet
    const range = useRef<RangeState>(emptyRange)
    range.current = fromSelection(selected, range.current)
    const canSelect = useCallback((key: string) => {
        if (!onSelect) return false
        const position = index.get(key)
        return position !== undefined && (!selectable || selectable(ordered[position]!))
    }, [onSelect, index, selectable, ordered])
    const apply = (next: RangeState) => { range.current = next; onSelect?.(new Set(next.selected)) }

    // The live drag writes the template directly, once a frame; the width is committed on release.
    const drag = useRef(0)
    const preview = (column: string, value: number) => {
        cancelAnimationFrame(drag.current)
        drag.current = requestAnimationFrame(() => {
            const next = { ...view, widths: { ...view.widths, [column]: value } }
            frame.current?.style.setProperty('--table-columns', gridTemplate(shown, next))
            frame.current?.style.setProperty('--table-width', `${tableWidth(shown, next)}px`)
        })
    }
    const resize = (column: string, value: number) => {
        cancelAnimationFrame(drag.current)
        const layout = columns.find(item => item.id === column)
        setView(current => ({ ...current, widths: { ...current.widths, [column]: clampWidth(value, layout?.min) } }))
    }
    const autofit = (column: string) => {
        const node = frame.current
        const position = shown.findIndex(item => item.id === column)
        if (!node || position < 0) return
        const cells = [...node.querySelectorAll<HTMLElement>(`.virtual-body > .grid-row > :nth-child(${position + 1})`)]
        const measure = (element: Element) => { const box = document.createRange(); box.selectNodeContents(element); return box.getBoundingClientRect().width }
        const head = node.querySelector<HTMLElement>(`.grid-head > :nth-child(${position + 1}) .column-label`)
        resize(column, autoFitWidth(cells.map(measure), head ? measure(head) + 24 : 0, 24 + 4, columns.find(item => item.id === column)?.min))
    }
    const reset = () => { setView({ widths: {}, shown: {} }); setSort([]) }
    const toggleColumn = (column: string) => setView(current => {
        const layout = columns.find(item => item.id === column)!
        return { ...current, shown: { ...current.shown, [column]: !chosen(layout, current) } }
    })
    const sortBy = (column: string, additive: boolean) => setSort(current => nextSort(current, column, additive))

    // Width of the table, so the least useful columns give way when it is narrow.
    useLayoutEffect(() => {
        const node = frame.current
        if (!node) return
        const observer = new ResizeObserver(() => setWidth(node.clientWidth))
        observer.observe(node)
        setWidth(node.clientWidth)
        return () => observer.disconnect()
    }, [])

    // The focused row stays on screen, and the keyboard focus is only drawn after a key.
    const [keyboard, setKeyboard] = useState(false)
    const scrollTo = (key: string) => { const position = index.get(key); if (position !== undefined) list.current?.scrollToIndex(position) }
    const typed = useRef({ text: '', at: 0 })
    const rowsOf = (targets: readonly string[]) => targets.map(key => ordered[index.get(key)!]).filter((row): row is Row => row !== undefined)
    /** What an action applies to: the selection in display order, or the focused row. */
    const targets = (): Row[] => {
        if (selected.size) return rowsOf(keys.filter(key => selected.has(key)))
        return focused && index.has(focused) ? rowsOf([focused]) : []
    }
    const copy = (rowsToCopy: Row[]): boolean => {
        if (!copyPath || !rowsToCopy.length) return false
        void api.copyPaths(rowsToCopy.map(copyPath), copyRun).then(count => actions.toast(t('table.copied', { count }), 'neutral'))
            .catch(error => actions.toast(locale.error(error), 'neutral'))
        return true
    }
    const announce = useAnnouncer(selected.size, t)

    useEffect(() => {
        const listener = (event: ClipboardEvent) => {
            const node = frame.current?.querySelector('.virtual')
            if (!node || document.activeElement !== node || !copyPath) return
            if (!document.getSelection()?.isCollapsed) return
            if (copy(targets())) event.preventDefault()
        }
        document.addEventListener('copy', listener)
        return () => document.removeEventListener('copy', listener)
    })

    const onKeys = (event: ReactKeyboardEvent<HTMLDivElement>) => {
        if (event.target !== event.currentTarget) return
        const current = focused === null ? -1 : index.get(focused) ?? -1
        const page = Math.max(1, Math.floor((event.currentTarget.clientHeight - 36) / rowHeight))
        const ctrl = event.ctrlKey || event.metaKey
        if (event.key === 'ArrowUp' && current === 0 && !event.shiftKey && !ctrl) {
            const header = frame.current?.querySelector<HTMLElement>('.grid-head [data-header]')
            if (header) { event.preventDefault(); header.focus(); return }
        }
        const target = nextIndex(event.key, current, keys.length, page)
        if (target !== null && !event.altKey) {
            event.preventDefault()
            setKeyboard(true)
            const key = keys[target]!
            focusRow(key)
            scrollTo(key)
            if (event.shiftKey && onSelect) apply(extendRange(range.current.anchor === null && focused ? { ...range.current, anchor: focused } : range.current, keys, key, canSelect))
            return
        }
        if (event.key === ' ' && focused && onSelect) {
            event.preventDefault()
            apply(event.shiftKey ? extendRange(range.current, keys, focused, canSelect) : toggleRow(range.current, focused, canSelect))
        } else if (event.key === 'Enter' && !ctrl && focused && index.has(focused)) {
            if (!onActivate) return
            event.preventDefault()
            onActivate(ordered[index.get(focused)!]!)
        } else if (ctrl && event.key.toLowerCase() === 'a' && onSelect) {
            event.preventDefault()
            apply(selectAll(keys, canSelect))
        } else if (event.key === 'Escape' && selected.size && onSelect) {
            event.preventDefault()
            event.stopPropagation()
            apply(emptyRange)
        } else if (event.key === 'Delete' && onDelete) {
            const list = targets()
            if (!list.length) return
            event.preventDefault()
            onDelete(list)
        } else if (typeAhead && event.key.length === 1 && !ctrl && !event.altKey && event.key !== ' ') {
            typed.current = typeAheadBuffer(typed.current, event.key, performance.now())
            const found = typeAheadMatch(position => typeAhead(ordered[position]!), keys.length, current, typed.current.text)
            if (found === null) return
            event.preventDefault()
            setKeyboard(true)
            focusRow(keys[found]!)
            scrollTo(keys[found]!)
        }
    }

    const container = () => frame.current?.querySelector<HTMLElement>('.virtual') ?? null
    const onClick = (event: ReactMouseEvent<HTMLDivElement>) => {
        // The whole check cell is the hit area of its box.
        const cell = (event.target as HTMLElement)
        if (cell.matches('.cell.check, .header-cell.fixed')) { cell.querySelector<HTMLInputElement>('input[type="checkbox"]:not(:disabled)')?.click(); return }
        const element = (event.target as HTMLElement).closest<HTMLElement>('[data-row]')
        if (!element) return
        const key = element.dataset.row!
        setKeyboard(false)
        const ctrl = event.ctrlKey || event.metaKey
        const control = (event.target as HTMLElement).closest('input, button, select, textarea, a, .cell-input')
        // The name of a row opens it like the row itself; a check box clicked with Shift or Ctrl extends the selection.
        const interactive = !!control && !control.matches('.row-open') && !((event.shiftKey || ctrl) && control.matches('input[type="checkbox"]'))
        // A control in a row (its check box, a field) acts alone: the focused row, and the sheet that follows it, stay.
        if (interactive) return
        // Rows are reached by the keyboard from the grid itself.
        container()?.focus({ preventScroll: true })
        if (onSelect && event.shiftKey) apply(extendRange(range.current.anchor === null && focused ? { ...range.current, anchor: focused } : range.current, keys, key, canSelect))
        else if (onSelect && ctrl) apply(toggleRow(range.current, key, canSelect))
        focusRow(key)
        if (!event.shiftKey && !ctrl) { range.current = { ...range.current, anchor: key, base: range.current.selected }; onRowClick?.(ordered[index.get(key)!]!) }
    }
    const onContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
        const keyboardMenu = event.clientX === 0 && event.clientY === 0
        if ((event.target as HTMLElement).closest('.grid-head')) { headerMenu(event); return }
        let key = keyboardMenu ? focused : (event.target as HTMLElement).closest<HTMLElement>('[data-row]')?.dataset.row ?? null
        if (!key || !index.has(key)) { event.preventDefault(); return }
        if (!keyboardMenu && !selected.has(key)) focusRow(key)
        const list = selected.has(key) ? targets() : rowsOf([key])
        const items = [...(contextItems?.(list) ?? [])]
        if (copyPath) items.push({ id: 'copy-rows', label: t('table.copy', { count: list.length }), icon: Copy, keys: 'Ctrl+C', run: () => { copy(list) } })
        const anchor = keyboardMenu ? frame.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(key)}"]`) ?? undefined : undefined
        openContextMenu(event, items, anchor)
    }
    const headerMenu = (event: ReactMouseEvent<HTMLElement>) => {
        const items: ContextItem[] = columns.filter(column => !column.fixed).map(column => ({
            id: 'column:' + column.id, label: column.label, icon: Check, checked: chosen(column, view),
            disabled: !!column.flex, reason: t('table.columns.required'), run: () => toggleColumn(column.id),
        }))
        items.push({ id: 'reset', label: t('table.reset'), icon: RotateCcw, run: reset, separator: true })
        openContextMenu(event, items)
    }

    const focusedId = focused !== null && index.has(focused) ? rowId(id, index.get(focused)!) : undefined
    const multiselect = !!onSelect
    return <div className={`grid-table ${className}`} ref={frame} style={{ ...style, '--table-columns': template, '--table-width': `${total}px` } as CSSProperties}>
        <Tokens.Provider value={tokens}>
            <VirtualList rows={ordered} rowHeight={rowHeight} label={label} ref={list} className={`data-grid ${keyboard ? 'keyboard' : ''}`} {...(minHeight ? { minHeight } : {})} {...(listStyle ? { style: listStyle } : {})}
                attributes={{ role: 'grid', 'aria-rowcount': ordered.length + 1, 'aria-colcount': shown.length, 'aria-multiselectable': multiselect || undefined,
                    'aria-activedescendant': focusedId, onClick, onContextMenu, onPointerDown: event => { if (event.shiftKey) event.preventDefault() },
                    onDoubleClick: event => {
                        const element = (event.target as HTMLElement).closest<HTMLElement>('[data-row]')
                        if (!element || !onActivate || (event.target as HTMLElement).closest('input, button, select, .inline-value')) return
                        onActivate(ordered[index.get(element.dataset.row!)!]!)
                    } }}
                onKeyDown={onKeys}
                header={<HeaderRow columns={shown} view={view} sort={sort} sortBy={sortBy} preview={preview} resize={resize} autofit={autofit} t={t}
                    focusGrid={() => { setKeyboard(true); container()?.focus(); if (!focused && keys[0]) focusRow(keys[0]) }} onMenu={headerMenu} />}
                render={(row, position, top) => {
                    const key = keys[position]!
                    return <GridRow key={key} rowKey={key} id={rowId(id, position)} row={row} index={position} top={top} columns={shown}
                        focused={key === focused} selected={selected.has(key)} first={!blockOf || position === 0 || blockOf(ordered[position - 1]!) !== blockOf(row)}
                        className={`${blockOf && position > 0 && blockOf(ordered[position - 1]!) !== blockOf(row) ? 'block-start' : ''} ${rowClass?.(row) ?? ''}`} title={rowTitle?.(row)} multiselect={multiselect} />
                }} />
        </Tokens.Provider>
        {sort.length > 0 && sortNote && <p className="grid-note meta">{sortNote}</p>}
        {!ordered.length && empty && <div className="table-empty">{empty}</div>}
        <span className="visually-hidden" role="status" aria-live="polite">{announce}</span>
    </div>
}

const emptySet: ReadonlySet<string> = new Set()
const rowId = (table: string, index: number) => `${table}-row-${index}`

/** "3 rows selected", said once the count settles. */
function useAnnouncer(count: number, t: ReturnType<typeof useLocale>['t']): string {
    const [text, setText] = useState('')
    const first = useRef(true)
    useEffect(() => {
        if (first.current) { first.current = false; return }
        const timer = setTimeout(() => setText(count ? t('table.selected', { count }) : t('table.selection.cleared')), 250)
        return () => clearTimeout(timer)
    }, [count, t])
    return text
}

interface GridRowProps<Row> {
    rowKey: string; id: string; row: Row; index: number; top: number; columns: readonly GridColumn<Row>[]
    focused: boolean; selected: boolean; first: boolean; className: string; title: string | undefined; multiselect: boolean
}
const GridRow = memo(function GridRow<Row>({ rowKey, id, row, index, top, columns, focused, selected, first, className, title, multiselect }: GridRowProps<Row>) {
    return <div id={id} className={`grid-row ${focused ? 'focused' : ''} ${selected ? 'checked' : ''} ${className}`} role="row" data-row={rowKey}
        aria-rowindex={index + 2} aria-selected={multiselect ? selected : focused} style={{ transform: `translateY(${top}px)` }} title={title}>
        {columns.map(column => <span key={column.id} role="gridcell" className={`cell ${column.numeric ? 'numeric' : ''} ${column.className ?? ''}`}>{column.cell(row, first)}</span>)}
    </div>
}) as <Row>(props: GridRowProps<Row>) => ReactNode

function HeaderRow<Row>({ columns, view, sort, sortBy, preview, resize, autofit, t, focusGrid, onMenu }: {
    columns: readonly GridColumn<Row>[]; view: TableView; sort: readonly SortKey[]; sortBy: (column: string, additive: boolean) => void
    preview: (column: string, width: number) => void; resize: (column: string, width: number) => void; autofit: (column: string) => void
    t: ReturnType<typeof useLocale>['t']; focusGrid: () => void; onMenu: (event: ReactMouseEvent<HTMLElement>) => void
}) {
    const keys = (event: ReactKeyboardEvent<HTMLDivElement>) => {
        const target = event.target as HTMLElement
        const headers = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-header]')]
        const position = headers.indexOf(target.closest<HTMLElement>('[data-header]')!)
        if (position < 0) return
        const column = columns.find(item => item.id === headers[position]!.dataset.header)
        event.stopPropagation()
        if (event.key === 'ArrowDown' || event.key === 'Escape') { event.preventDefault(); focusGrid() }
        else if ((event.ctrlKey || event.altKey) && column && !column.fixed) {
            const width = keyboardWidth(event.key, widthOf(column, view), event.shiftKey)
            if (width !== null) { event.preventDefault(); resize(column.id, width) }
        } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            event.preventDefault()
            headers[Math.max(0, Math.min(headers.length - 1, position + (event.key === 'ArrowRight' ? 1 : -1)))]?.focus()
        } else if ((event.key === 'Enter' || event.key === ' ') && column?.sort) {
            event.preventDefault()
            sortBy(column.id, event.shiftKey)
        }
    }
    return <div className="grid-row grid-head" role="row" aria-rowindex={1} onKeyDown={keys} onContextMenu={event => { event.stopPropagation(); onMenu(event) }}>
        {columns.map(column => {
            const order = sort.findIndex(key => key.column === column.id)
            const direction = order >= 0 ? sort[order]!.direction : null
            const Arrow = direction === 'desc' ? ArrowDown : ArrowUp
            return <span key={column.id} role="columnheader" className={`header-cell ${column.numeric ? 'numeric' : ''} ${column.fixed ? 'fixed' : ''}`}
                aria-label={column.label} aria-sort={direction === 'asc' ? 'ascending' : direction === 'desc' ? 'descending' : column.sort ? 'none' : undefined}>
                {column.header ?? (column.sort
                    ? <button type="button" className="column-sort" tabIndex={-1} data-header={column.id} title={t('table.sort.hint')}
                        onClick={event => sortBy(column.id, event.shiftKey)}>
                        <span className="column-label">{column.label}</span>
                        <span className={`sort-indicator ${direction ? 'active' : ''}`} aria-hidden="true">
                            <Arrow size={14} strokeWidth={1.5} />{direction && sort.length > 1 && <span className="sort-order">{order + 1}</span>}
                        </span>
                    </button>
                    : <span className={`column-label ${column.quiet ? 'visually-hidden' : ''}`} tabIndex={column.quiet ? undefined : -1} data-header={column.quiet ? undefined : column.id}>{column.label}</span>)}
                {!column.fixed && <Resizer label={t('table.resize', { column: column.label })} width={widthOf(column, view)} min={column.min}
                    preview={width => preview(column.id, width)} commit={width => resize(column.id, width)} autofit={() => autofit(column.id)} />}
            </span>
        })}
    </div>
}

function Resizer({ label, width, min, preview, commit, autofit }: {
    label: string; width: number; min: number | undefined; preview: (width: number) => void; commit: (width: number) => void; autofit: () => void
}) {
    const drag = useRef<{ pointer: number; x: number; width: number } | null>(null)
    const widthAt = (clientX: number) => clampWidth(drag.current!.width + clientX - drag.current!.x, min)
    return <span className="column-resizer" role="separator" aria-orientation="vertical" aria-label={label}
        aria-valuemin={min ?? 48} aria-valuemax={1000} aria-valuenow={width} tabIndex={-1}
        onClick={event => event.stopPropagation()}
        onPointerDown={event => {
            if (event.button !== 0) return
            event.preventDefault()
            event.stopPropagation()
            // The flexible column may be drawn wider than its stored width: the drag starts from what is on screen.
            const shown = event.currentTarget.parentElement?.getBoundingClientRect().width ?? width
            drag.current = { pointer: event.pointerId, x: event.clientX, width: Math.round(shown) }
            event.currentTarget.setPointerCapture(event.pointerId)
        }}
        onPointerMove={event => { if (drag.current?.pointer === event.pointerId) preview(widthAt(event.clientX)) }}
        onPointerUp={event => {
            if (drag.current?.pointer !== event.pointerId) return
            commit(widthAt(event.clientX))
            drag.current = null
        }}
        onLostPointerCapture={() => { drag.current = null }}
        onDoubleClick={event => { event.stopPropagation(); autofit() }}
        onKeyDown={event => {
            event.stopPropagation()
            const next = keyboardWidth(event.key, width, event.shiftKey)
            if (next !== null) { event.preventDefault(); commit(next) }
            else if (event.key === 'Enter') { event.preventDefault(); autofit() }
        }} />
}

// Toolbar parts shared by the tables: search, quick filters, the count

/**
 * The search field of a table, debounced: Ctrl+F reaches it (the Find command), Escape clears it and then returns to
 * the rows, the down arrow moves into the results.
 */
export function TableSearch({ value, onChange, label, placeholder }: { value: string; onChange: (value: string) => void; label: string; placeholder: string }) {
    const [text, setText] = useState(value)
    const pending = useRef(value)
    useEffect(() => { if (value !== pending.current) { pending.current = value; setText(value) } }, [value])
    useEffect(() => {
        if (text === pending.current) return
        const timer = setTimeout(() => { pending.current = text; onChange(text) }, 100)
        return () => clearTimeout(timer)
    }, [text])
    // The results: the grid of the same card, or the first entry of a list on the page (the history).
    const grid = (field: HTMLElement) => field.closest('.table-card')?.querySelector<HTMLElement>('.data-grid')
        ?? field.closest('.page')?.querySelector<HTMLElement>('[data-roving]') ?? null
    return <label className="search">
        <Search size={16} strokeWidth={1.5} aria-hidden="true" />
        <input type="search" aria-label={label} placeholder={placeholder} value={text} aria-keyshortcuts="Control+F"
            onChange={event => setText(event.target.value)}
            onKeyDown={event => {
                if (event.key === 'Escape') {
                    event.preventDefault()
                    event.stopPropagation()
                    if (text) { setText(''); pending.current = ''; onChange('') } else grid(event.currentTarget)?.focus()
                } else if (event.key === 'ArrowDown' || event.key === 'Enter') {
                    const target = grid(event.currentTarget)
                    if (!target) return
                    event.preventDefault()
                    if (text !== pending.current) { pending.current = text; onChange(text) }
                    target.focus()
                    if (target.classList.contains('data-grid')) target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
                }
            }} />
    </label>
}

export interface FilterChip<Id extends string> { id: Id; label: string; count: number }

/** Quick filters backed by a count. A chip with nothing to show is not offered, unless it is on. */
export function FilterChips<Id extends string>({ chips, active, toggle, label }: { chips: readonly FilterChip<Id>[]; active: ReadonlySet<Id>; toggle: (id: Id) => void; label: string }) {
    const locale = useLocale()
    const offered = chips.filter(chip => chip.count > 0 || active.has(chip.id))
    if (!offered.length) return null
    return <div className="filter-chips" role="group" aria-label={label}>
        {offered.map(chip => <button key={chip.id} type="button" className="filter-chip" aria-pressed={active.has(chip.id)} onClick={() => toggle(chip.id)}>
            {chip.label}<span className="chip-count">{locale.number(chip.count)}</span>
        </button>)}
    </div>
}

/** "340", or "12 of 340" while a filter narrows the table. */
export function TableCount({ shown, total, testId }: { shown: number; total: number; testId?: string }) {
    const locale = useLocale()
    const text = shown === total ? locale.number(total) : locale.t('table.count.filtered', { shown: locale.number(shown), total: locale.number(total) })
    return <span className="count-badge" data-testid={testId} aria-live="polite">{text}</span>
}

/** The empty state of a filtered table: what was searched, and the way back. */
export function NoMatch({ query, clear }: { query: string; clear: () => void }) {
    const { t } = useLocale()
    return <>
        <p>{query.trim() ? t('table.noMatch.query', { query: query.trim() }) : t('table.noMatch')}</p>
        <button type="button" className="button secondary sm" onClick={clear}><X size={16} strokeWidth={1.5} aria-hidden="true" />{t('table.clearFilter')}</button>
    </>
}
