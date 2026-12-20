import { useRef, useState } from 'react'
import type { CSSProperties } from 'react'

const minimumWidth = 56
const maximumWidth = 1000
const keyboardStep = 12

export function useTableWidths(table: string, defaults: readonly number[]) {
    const key = `episort.column-widths.${table}`
    const [widths, setWidths] = useState<number[]>(() => {
        try {
            const saved: unknown = JSON.parse(sessionStorage.getItem(key) ?? 'null')
            if (Array.isArray(saved) && saved.length === defaults.length) {
                return defaults.map((width, index) => {
                    const value: unknown = saved[index]
                    return typeof value === 'number' && Number.isInteger(value) && value >= minimumWidth && value <= maximumWidth ? value : width
                })
            }
        } catch { /* The table remains usable when session storage is disabled. */ }
        return [...defaults]
    })
    const style = {
        '--table-columns': widths.map(width => `${width}px`).join(' '),
        '--table-width': `${widths.reduce((sum, width) => sum + width, 0)}px`,
    } as CSSProperties
    const resize = (index: number, width: number, save: boolean) => {
        const next = widths.map((current, position) => position === index ? Math.max(minimumWidth, Math.min(maximumWidth, width)) : current)
        setWidths(next)
        if (save) {
            try { sessionStorage.setItem(key, JSON.stringify(next)) } catch { /* Keep the in-memory widths. */ }
        }
    }
    return { style, widths, resize }
}

export function ResizableHeader({ label, resizeLabel, width, defaultWidth, resize }: {
    label: string; resizeLabel: string; width: number; defaultWidth: number; resize: (width: number, save: boolean) => void
}) {
    const drag = useRef<{ pointer: number; x: number; width: number } | null>(null)
    return <span className="resizable-header" role="columnheader" aria-label={label} title={label}>
        {label}
        <span className="column-resizer" role="separator" aria-orientation="vertical" aria-label={resizeLabel} tabIndex={0}
            aria-valuemin={minimumWidth} aria-valuemax={maximumWidth} aria-valuenow={width}
            onPointerDown={event => {
                if (event.button !== 0) return
                event.preventDefault()
                drag.current = { pointer: event.pointerId, x: event.clientX, width }
                event.currentTarget.setPointerCapture(event.pointerId)
            }}
            onPointerMove={event => {
                const start = drag.current
                if (start?.pointer === event.pointerId) resize(start.width + event.clientX - start.x, false)
            }}
            onPointerUp={event => {
                const start = drag.current
                if (start?.pointer !== event.pointerId) return
                resize(start.width + event.clientX - start.x, true)
                drag.current = null
            }}
            onLostPointerCapture={() => { drag.current = null }}
            onDoubleClick={() => resize(defaultWidth, true)}
            onKeyDown={event => {
                const next = event.key === 'ArrowLeft' ? width - keyboardStep : event.key === 'ArrowRight' ? width + keyboardStep
                    : event.key === 'Home' ? defaultWidth : null
                if (next === null) return
                event.preventDefault()
                resize(next, true)
            }} />
    </span>
}
