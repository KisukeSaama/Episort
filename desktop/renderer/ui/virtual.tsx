import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react'
import type { CSSProperties, HTMLAttributes, KeyboardEvent, ReactNode } from 'react'

export interface VirtualHandle {
    scrollToIndex(index: number): void
    focus(): void
}

/** Windowed list with fixed row height: only the visible rows (plus a small overscan) exist in the DOM. */
/** Attributes of the scrolling element beyond the list's own: a grid sets its role, ARIA state and pointer handlers. */
type ListAttributes = HTMLAttributes<HTMLDivElement> & { [attribute: `aria-${string}`]: unknown }

export const VirtualList = forwardRef(function VirtualList<Row>({ rows, rowHeight, render, label, className = '', style, onKeyDown, header, minHeight, attributes }: {
    rows: readonly Row[]
    rowHeight: number
    render: (row: Row, index: number, top: number) => ReactNode
    label: string
    className?: string
    style?: CSSProperties
    onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void
    header?: ReactNode
    minHeight?: number
    attributes?: ListAttributes
}, ref: React.ForwardedRef<VirtualHandle>) {
    const container = useRef<HTMLDivElement>(null)
    const frame = useRef(0)
    const [view, setView] = useState({ top: 0, height: 480 })
    const headerHeight = useRef(0)
    useEffect(() => {
        const node = container.current
        if (!node) return
        const measure = () => {
            headerHeight.current = node.querySelector<HTMLElement>('.virtual-header')?.offsetHeight ?? 0
            setView({ top: node.scrollTop, height: node.clientHeight })
        }
        const observer = new ResizeObserver(measure)
        observer.observe(node)
        measure()
        return () => { observer.disconnect(); cancelAnimationFrame(frame.current) }
    }, [])
    useImperativeHandle(ref, () => ({
        scrollToIndex(index) {
            const node = container.current
            if (!node) return
            const top = index * rowHeight
            const visible = node.clientHeight - headerHeight.current
            if (top < node.scrollTop) node.scrollTop = top
            else if (top + rowHeight > node.scrollTop + visible) node.scrollTop = top + rowHeight - visible
        },
        focus() { container.current?.focus({ preventScroll: true, focusVisible: false } as FocusOptions) },
    }), [rowHeight])
    const overscan = 8
    const start = Math.max(0, Math.floor(view.top / rowHeight) - overscan)
    const end = Math.min(rows.length, Math.ceil((view.top + view.height) / rowHeight) + overscan)
    const items: ReactNode[] = []
    for (let index = start; index < end; index++) items.push(render(rows[index]!, index, index * rowHeight))
    return <div className={`virtual ${className}`} ref={container} style={{ ...style, ...(minHeight ? { minHeight } : {}) }} tabIndex={0}
        role="region" aria-label={label} {...attributes} onKeyDown={onKeyDown} onScroll={event => {
            const node = event.currentTarget
            cancelAnimationFrame(frame.current)
            frame.current = requestAnimationFrame(() => setView({ top: node.scrollTop, height: node.clientHeight }))
        }}>
        {header && <div className="virtual-header">{header}</div>}
        <div className="virtual-body" style={{ height: rows.length * rowHeight }}>{items}</div>
    </div>
}) as <Row>(props: {
    rows: readonly Row[]
    rowHeight: number
    render: (row: Row, index: number, top: number) => ReactNode
    label: string
    className?: string
    style?: CSSProperties
    onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void
    header?: ReactNode
    minHeight?: number
    attributes?: ListAttributes
} & { ref?: React.Ref<VirtualHandle> }) => ReactNode

export interface Line<Item> {
    key: string
    height: number
    item: Item
}

/**
 * Windowed list of lines of different heights (section headers, rows of cards, folder headers, wrapped rows). Only
 * the lines in view plus an overscan exist in the DOM; offsets come from one prefix sum per change of the lines.
 */
export function VirtualLines<Item>({ lines, render, label, className = '', onWidth, header }: {
    lines: readonly Line<Item>[]
    render: (item: Item, top: number, height: number, index: number) => ReactNode
    label: string
    className?: string
    /** Reports the inner width, so callers can lay cards out in columns and size wrapped rows. */
    onWidth?: (width: number) => void
    header?: ReactNode
}) {
    const container = useRef<HTMLDivElement>(null)
    const frame = useRef(0)
    const [view, setView] = useState({ top: 0, height: 600 })
    const report = useRef(onWidth)
    report.current = onWidth
    useEffect(() => {
        const node = container.current
        if (!node) return
        const measure = () => {
            setView({ top: node.scrollTop, height: node.clientHeight })
            report.current?.(node.clientWidth)
        }
        const observer = new ResizeObserver(measure)
        observer.observe(node)
        measure()
        return () => { observer.disconnect(); cancelAnimationFrame(frame.current) }
    }, [])
    const offsets = useMemo(() => {
        const list = new Float64Array(lines.length + 1)
        for (let index = 0; index < lines.length; index++) list[index + 1] = list[index]! + lines[index]!.height
        return list
    }, [lines])
    const total = offsets[lines.length] ?? 0
    const overscan = 600
    const items: ReactNode[] = []
    for (let index = Math.max(0, lastAtOrBefore(offsets, view.top - overscan)); index < lines.length && offsets[index]! < view.top + view.height + overscan; index++) {
        items.push(render(lines[index]!.item, offsets[index]!, lines[index]!.height, index))
    }
    return <div className={`virtual lines ${className}`} ref={container} role="region" aria-label={label} tabIndex={-1} onScroll={event => {
        const node = event.currentTarget
        cancelAnimationFrame(frame.current)
        frame.current = requestAnimationFrame(() => setView({ top: node.scrollTop, height: node.clientHeight }))
    }}>
        {header}
        <div className="virtual-body" style={{ height: total }}>{items}</div>
    </div>
}

/** Index of the last line starting at or before `top`. */
function lastAtOrBefore(offsets: Float64Array, top: number): number {
    let low = 0
    let high = Math.max(0, offsets.length - 2)
    while (low < high) {
        const middle = (low + high + 1) >> 1
        if (offsets[middle]! <= top) low = middle
        else high = middle - 1
    }
    return low
}
