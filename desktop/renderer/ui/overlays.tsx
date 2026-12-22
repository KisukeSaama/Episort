import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { LucideIcon } from 'lucide-react'
import { X } from 'lucide-react'
import { Button, useEscape, useFocusReturn } from './primitives.tsx'
import { useSlice } from '../store/hooks.ts'
import { toasts } from '../store/state.ts'
import { useLocale } from '../store/locale.ts'

/** A native modal dialog: focus trap, Escape and focus return come from the platform. */
export function Dialog({ title, children, close, footer, size = 'md', open = true }: {
    title: string; children: ReactNode; close: () => void; footer?: ReactNode; size?: 'sm' | 'md' | 'lg'; open?: boolean
}) {
    const ref = useRef<HTMLDialogElement>(null)
    const { t } = useLocale()
    useLayoutEffect(() => {
        const dialog = ref.current
        if (!dialog) return
        if (open && !dialog.open) {
            dialog.showModal()
            dialog.querySelector<HTMLElement>('[data-autofocus]')?.focus()
        }
        if (!open && dialog.open) dialog.close()
    }, [open])
    useEffect(() => () => { if (ref.current?.open) ref.current.close() }, [])
    return <dialog ref={ref} className={`dialog ${size}`} aria-label={title} onCancel={event => { event.preventDefault(); close() }}
        onMouseDown={event => { if (event.target === event.currentTarget) close() }}>
        <div className="dialog-frame">
            <header className="dialog-header">
                <h2>{title}</h2>
                <Button variant="ghost" size="sm" icon={X} aria-label={t('common.close')} title={`${t('common.close')} (Esc)`} onClick={close} />
            </header>
            <div className="dialog-body">{children}</div>
            {footer && <footer className="dialog-footer">{footer}</footer>}
        </div>
    </dialog>
}

/** Side sheet: docked beside the content (without `close`, it stays), or over it on narrow windows, where Escape closes it. */
export function Sheet({ label, title, close, closeLabel, children, footer }: {
    label: string; title: ReactNode; close?: () => void; closeLabel: string; children: ReactNode; footer?: ReactNode
}) {
    const ref = useRef<HTMLElement>(null)
    useEscape(!!close, () => close?.())
    return <aside className="sheet" aria-label={label} ref={ref}>
        <header className="sheet-header">
            <div className="sheet-title">{title}</div>
            {close && <Button variant="ghost" size="sm" icon={X} aria-label={closeLabel} title={`${closeLabel} (Esc)`} onClick={close} />}
        </header>
        <div className="sheet-body">{children}</div>
        {footer && <footer className="sheet-footer">{footer}</footer>}
    </aside>
}

export interface MenuItem {
    id: string
    label: string
    description?: string
    icon: LucideIcon
    disabled?: boolean
    danger?: boolean
    keys?: string
    run: () => void
}

/** A popover menu: Escape or a click outside closes it and focus returns to its button. */
export function Menu({ trigger, label, items, align = 'start', className = '' }: {
    trigger: (props: { open: boolean; toggle: () => void; ref: React.RefObject<HTMLButtonElement | null> }) => ReactNode
    label: string; items: MenuItem[]; align?: 'start' | 'end'; className?: string
}) {
    const [open, setOpen] = useState(false)
    const button = useRef<HTMLButtonElement>(null)
    const panel = useRef<HTMLDivElement>(null)
    useFocusReturn(open, panel)
    useEffect(() => {
        if (!open) return
        const outside = (event: PointerEvent) => {
            const target = event.target as Node
            if (!panel.current?.contains(target) && !button.current?.contains(target)) setOpen(false)
        }
        const blur = () => setOpen(false)
        document.addEventListener('pointerdown', outside)
        window.addEventListener('blur', blur)
        return () => { document.removeEventListener('pointerdown', outside); window.removeEventListener('blur', blur) }
    }, [open])
    return <div className={`menu ${className}`}>
        {trigger({ open, toggle: () => setOpen(value => !value), ref: button })}
        {open && <div className={`menu-panel ${align}`} role="menu" aria-label={label} ref={panel} onKeyDown={event => {
            const entries = [...(panel.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])') ?? [])]
            const index = entries.indexOf(document.activeElement as HTMLButtonElement)
            if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setOpen(false) }
            else if (event.key === 'ArrowDown') { event.preventDefault(); entries[(index + 1) % entries.length]?.focus() }
            else if (event.key === 'ArrowUp') { event.preventDefault(); entries[(index - 1 + entries.length) % entries.length]?.focus() }
            else if (event.key === 'Tab') setOpen(false)
        }}>
            {items.map(item => <button key={item.id} type="button" role="menuitem" className={`menu-item ${item.danger ? 'danger' : ''}`}
                disabled={item.disabled} title={item.keys ? `${item.label} (${item.keys})` : undefined}
                onClick={() => { setOpen(false); item.run() }}>
                <span className="menu-icon" aria-hidden="true"><item.icon size={16} strokeWidth={1.5} /></span>
                <span className="menu-copy"><span className="menu-label">{item.label}</span>
                    {item.description && <span className="menu-description">{item.description}</span>}</span>
                {item.keys && <kbd>{item.keys}</kbd>}
            </button>)}
        </div>}
    </div>
}

export function Toaster() {
    const list = useSlice(toasts, state => state.list)
    return <div className="toaster" role="status" aria-live="polite">
        {list.map(item => <div key={item.id} className={`toast ${item.tone}`}>{item.message}</div>)}
    </div>
}
