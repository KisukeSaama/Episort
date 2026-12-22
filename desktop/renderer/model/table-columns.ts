// Column widths and visibility of tables: what is remembered, how a grid template is written, how a column fits its
// content, and which columns give way when the window is narrow. Pure; the drag itself lives in ui/data-grid.tsx.

export const minimumWidth = 48
export const maximumWidth = 1000
export const keyboardStep = 16

export interface ColumnLayout {
    id: string
    /** Default width in pixels; for the flexible column, the least it takes before absorbing the rest. */
    width: number
    min?: number
    /** The one column that takes the remaining width (the name or path). */
    flex?: boolean
    /** Shown by default. Hidden columns stay in the column chooser. */
    visible?: boolean
    /** When the table is too narrow, columns of lower priority hide first. Absent: never hidden automatically. */
    priority?: number
    /** Fixed columns (checkbox, row actions) are neither resized nor offered in the chooser. */
    fixed?: boolean
}

export interface TableView {
    widths: Record<string, number>
    /** Columns the user showed or hid, against the defaults. */
    shown: Record<string, boolean>
}

export function clampWidth(width: number, min = minimumWidth): number {
    return Math.round(Math.max(min, Math.min(maximumWidth, width)))
}

/** A view read back from storage: only known columns and sane widths. Anything else falls back to the defaults. */
export function readView(saved: unknown, columns: readonly ColumnLayout[]): TableView {
    const view: TableView = { widths: {}, shown: {} }
    if (!saved || typeof saved !== 'object') return view
    const { widths, shown } = saved as Record<string, unknown>
    for (const column of columns) {
        if (column.fixed) continue
        const width = widths && typeof widths === 'object' ? (widths as Record<string, unknown>)[column.id] : undefined
        if (typeof width === 'number' && Number.isFinite(width) && width >= (column.min ?? minimumWidth) && width <= maximumWidth) view.widths[column.id] = Math.round(width)
        const value = shown && typeof shown === 'object' ? (shown as Record<string, unknown>)[column.id] : undefined
        if (typeof value === 'boolean') view.shown[column.id] = value
    }
    return view
}

export function widthOf(column: ColumnLayout, view: TableView): number {
    return view.widths[column.id] ?? column.width
}

/** Whether the user (or the default) shows a column, before the automatic rules. */
export function chosen(column: ColumnLayout, view: TableView): boolean {
    return column.fixed || (view.shown[column.id] ?? column.visible !== false)
}

/**
 * Columns on screen: those chosen, minus those with no value at all for the current rows (they would be a column of
 * dashes), minus, when the table is narrower than their default widths, the least useful ones until the rest fit. The
 * default widths decide, not the ones the user dragged: widening a column scrolls the table, it never hides another.
 */
export function visibleColumns<Column extends ColumnLayout>(columns: readonly Column[], view: TableView, available: number, empty: ReadonlySet<string> = new Set()): Column[] {
    const shown = columns.filter(column => chosen(column, view) && (column.fixed || !empty.has(column.id)))
    if (!(available > 0)) return shown
    const result = [...shown]
    const total = () => result.reduce((sum, column) => sum + column.width, 0)
    // A column the user chose to show stays; only the defaults give way.
    const candidates = shown.filter(column => column.priority !== undefined && !column.flex && view.shown[column.id] !== true).sort((a, b) => a.priority! - b.priority!)
    for (const column of candidates) {
        if (total() <= available) break
        result.splice(result.indexOf(column), 1)
    }
    return result
}

/** The grid template of the visible columns: fixed widths, and the flexible column absorbing what is left. */
export function gridTemplate(columns: readonly ColumnLayout[], view: TableView): string {
    return columns.map(column => column.flex ? `minmax(${widthOf(column, view)}px, 1fr)` : `${widthOf(column, view)}px`).join(' ')
}

export function tableWidth(columns: readonly ColumnLayout[], view: TableView): number {
    return columns.reduce((sum, column) => sum + widthOf(column, view), 0)
}

/** The width that shows the widest measured content of a column (visible cells and header), within its limits. */
export function autoFitWidth(contentWidths: readonly number[], headerWidth: number, padding: number, min = minimumWidth): number {
    const widest = Math.max(headerWidth, ...contentWidths.map(width => Number.isFinite(width) ? width : 0))
    return clampWidth(Math.ceil(widest + padding), min)
}

/** Width after an arrow key on a focused column edge: 16 px a press, 64 with Shift. Null for other keys. */
export function keyboardWidth(key: string, width: number, shift: boolean): number | null {
    const step = shift ? keyboardStep * 4 : keyboardStep
    return key === 'ArrowLeft' ? width - step : key === 'ArrowRight' ? width + step : null
}
