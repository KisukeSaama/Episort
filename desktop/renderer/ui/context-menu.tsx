import { Fragment, useEffect, useLayoutEffect, useRef } from 'react'
import type { MouseEvent as ReactMouseEvent } from 'react'
import { createStore } from '../store/core.ts'
import { useSlice } from '../store/hooks.ts'
import type { MenuItem } from './overlays.tsx'

/**
 * A context item may be disabled with the reason shown in its tooltip, be a choice that is on or off (the columns of
 * a table), and start a new group under a rule.
 */
export type ContextItem = MenuItem & { reason?: string; checked?: boolean; separator?: boolean }

const store = createStore<{ menu: { x: number; y: number; items: ContextItem[]; opener: HTMLElement | null } | null }>({ menu: null })

/** Opens the context menu of a line at the pointer (right click) or under the focused element (Menu key, Shift+F10). */
export function openContextMenu(event: ReactMouseEvent<HTMLElement>, items: ContextItem[], anchor?: HTMLElement) {
    if (!items.length) return
    event.preventDefault()
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const keyboard = event.clientX === 0 && event.clientY === 0
    // From the keyboard the menu opens under the element it is about (the focused row of a table), else under the target.
    const box = (anchor ?? event.target as HTMLElement).getBoundingClientRect()
    store.set({ menu: { x: keyboard ? box.left + 8 : event.clientX, y: keyboard ? box.bottom : event.clientY, items, opener } })
}

/** The Menu key and Shift+F10 open the context menu of the focused element, as a right click would. */
export function installContextKeys(): () => void {
    const listener = (event: KeyboardEvent) => {
        if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return
        const target = document.activeElement
        if (!(target instanceof HTMLElement) || target === document.body) return
        event.preventDefault()
        target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 0, clientY: 0 }))
    }
    document.addEventListener('keydown', listener)
    return () => document.removeEventListener('keydown', listener)
}

export function ContextMenuHost() {
    const menu = useSlice(store, state => state.menu)
    const panel = useRef<HTMLDivElement>(null)
    const close = (restore = true) => {
        const opener = store.get().menu?.opener
        store.set({ menu: null })
        if (restore && opener?.isConnected) opener.focus({ preventScroll: true, focusVisible: !opener.classList.contains('virtual') } as FocusOptions)
    }
    // Keep the menu inside the window.
    useLayoutEffect(() => {
        const node = panel.current
        if (!node || !menu) return
        const box = node.getBoundingClientRect()
        node.style.left = `${Math.max(4, Math.min(menu.x, innerWidth - box.width - 4))}px`
        node.style.top = `${Math.max(4, Math.min(menu.y, innerHeight - box.height - 4))}px`
        node.querySelector<HTMLElement>('[role^="menuitem"]:not([aria-disabled="true"])')?.focus()
    }, [menu])
    useEffect(() => {
        if (!menu) return
        const outside = (event: PointerEvent) => { if (!panel.current?.contains(event.target as Node)) close(false) }
        const blur = () => close(false)
        document.addEventListener('pointerdown', outside)
        window.addEventListener('blur', blur)
        window.addEventListener('resize', blur)
        return () => { document.removeEventListener('pointerdown', outside); window.removeEventListener('blur', blur); window.removeEventListener('resize', blur) }
    }, [menu])
    if (!menu) return null
    return <div className="menu-panel context-menu" role="menu" ref={panel} onContextMenu={event => event.preventDefault()} onKeyDown={event => {
        const entries = [...(panel.current?.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemcheckbox"]') ?? [])]
        const index = entries.indexOf(document.activeElement as HTMLElement)
        if (event.key === 'Escape' || event.key === 'Tab') { event.preventDefault(); event.stopPropagation(); close() }
        else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault()
            entries[(index + (event.key === 'ArrowDown' ? 1 : entries.length - 1)) % entries.length]?.focus()
        }
    }}>
        {menu.items.map(item => <Fragment key={item.id}>{item.separator && <div className="menu-separator" role="separator" />}
            <button type="button" role={item.checked === undefined ? 'menuitem' : 'menuitemcheckbox'} aria-checked={item.checked}
            className={`menu-item menubar-item ${item.danger ? 'danger' : ''}`}
            aria-disabled={!!item.disabled} title={item.disabled ? item.reason : undefined}
            onClick={() => { if (item.disabled) return; close(); item.run() }}>
            {item.checked === false ? <span className="menu-check" aria-hidden="true" /> : <item.icon size={16} strokeWidth={1.5} aria-hidden="true" />}
            <span className="menu-label">{item.label}</span>
            {item.keys && <kbd>{item.keys}</kbd>}
        </button></Fragment>)}
    </div>
}
