import { useEffect, useRef } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'

export interface Combo {
    key: string
    ctrl?: boolean
    shift?: boolean
    alt?: boolean
}

export function matches(event: KeyboardEvent, combo: Combo): boolean {
    return event.key.toLowerCase() === combo.key.toLowerCase() && !!combo.ctrl === (event.ctrlKey || event.metaKey)
        && !!combo.shift === event.shiftKey && !!combo.alt === event.altKey
}

/** A document-level shortcut, ignored while a modal dialog is open. */
export function useShortcut(combo: Combo, handler: () => void, enabled = true) {
    const latest = useRef(handler)
    latest.current = handler
    const { key, ctrl, shift, alt } = combo
    useEffect(() => {
        if (!enabled) return
        const listener = (event: KeyboardEvent) => {
            if (event.defaultPrevented || event.repeat || document.querySelector('dialog[open]')) return
            if (!matches(event, { key, ctrl: !!ctrl, shift: !!shift, alt: !!alt })) return
            event.preventDefault()
            latest.current()
        }
        document.addEventListener('keydown', listener)
        return () => document.removeEventListener('keydown', listener)
    }, [enabled, key, ctrl, shift, alt])
}

/** Arrow keys move focus between the items of a list marked data-roving (Tab leaves the list). */
export function rovingKeys(event: ReactKeyboardEvent<HTMLElement>) {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    const target = event.target as HTMLElement
    if (target.closest('input, select, textarea')) return
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-roving]')]
    const index = items.indexOf(target.closest<HTMLElement>('[data-roving]')!)
    const next = items[index < 0 ? 0 : index + (event.key === 'ArrowDown' ? 1 : -1)]
    if (!next) return
    event.preventDefault()
    next.focus()
}
