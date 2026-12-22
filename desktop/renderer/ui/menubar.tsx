import { Fragment, memo, useEffect, useRef, useState } from 'react'
import { Check } from 'lucide-react'
import { commands, displayKeys, menus, mnemonic } from '../../shared/commands.ts'
import type { Command, Language, MenuId } from '../../shared/commands.ts'
import * as actions from '../store/actions.ts'
import { useApp } from '../store/locale.ts'
import { app } from '../store/state.ts'
import { isChecked, isEnabled, rememberFocus, restoreFocus, runCommand } from './commands.ts'

/** The label of a menu or item with its mnemonic letter underlined while Alt is held or the menubar has the focus. */
function Mnemonic({ label }: { label: string }) {
    const { text, index } = mnemonic(label)
    if (index < 0) return <>{text}</>
    return <>{text.slice(0, index)}<span className="mnemonic">{text[index]}</span>{text.slice(index + 1)}</>
}

/**
 * The conventional menubar (File, Edit, View, Sort, Help) in the title bar, as in VS Code on Windows and Linux.
 * Alt (pressed alone) or F10 focuses it and shows the mnemonics; Alt+letter opens a menu; arrows move; Esc closes.
 * Every item is a command of desktop/shared/commands.ts: same label, same shortcut as everywhere else.
 */
export const Menubar = memo(function Menubar() {
    const language: Language = useApp(state => state.preferences?.language ?? 'en')
    const [open, setOpen] = useState<MenuId | null>(null)
    const [active, setActive] = useState(false)
    // A menu opened with the mouse starts with no item highlighted, as native menus do; one opened with the keyboard starts on its first item.
    const [byPointer, setByPointer] = useState(false)
    const bar = useRef<HTMLDivElement>(null)
    const tops = useRef(new Map<MenuId, HTMLButtonElement>())
    const focusTop = (id: MenuId) => tops.current.get(id)?.focus()
    const close = (restore: boolean) => {
        setOpen(null)
        setActive(false)
        if (restore) document.body.classList.remove('show-mnemonics')
    }
    const openMenu = (id: MenuId, pointer = false) => {
        if (app.get().historyStatus === 'idle') void actions.loadHistory()
        setByPointer(pointer)
        setOpen(id)
        setActive(true)
    }
    // Alt alone (pressed and released with no other key) or F10 enters the menubar; Alt+letter opens a menu.
    useEffect(() => {
        let altAlone = false
        const down = (event: KeyboardEvent) => {
            if (document.querySelector('dialog[open]')) return
            if (event.key === 'Alt') { altAlone = true; document.body.classList.add('show-mnemonics'); return }
            altAlone = false
            if (event.key === 'F10' && !event.ctrlKey && !event.altKey && !event.shiftKey) {
                event.preventDefault()
                rememberFocus(document.activeElement)
                setActive(true)
                document.body.classList.add('show-mnemonics')
                focusTop(menus[0]!.id)
                return
            }
            if (event.altKey && !event.ctrlKey && event.key.length === 1) {
                const menu = menus.find(item => mnemonic(item.label[language]).letter === event.key.toLocaleLowerCase())
                if (!menu) return
                event.preventDefault()
                rememberFocus(document.activeElement)
                openMenu(menu.id)
                focusTop(menu.id)
            }
        }
        const up = (event: KeyboardEvent) => {
            if (event.key !== 'Alt') return
            if (!bar.current?.contains(document.activeElement)) document.body.classList.remove('show-mnemonics')
            if (!altAlone) return
            altAlone = false
            event.preventDefault()
            if (bar.current?.contains(document.activeElement)) { close(true); restoreFocus(); return }
            rememberFocus(document.activeElement)
            setActive(true)
            document.body.classList.add('show-mnemonics')
            focusTop(menus[0]!.id)
        }
        const blur = () => { altAlone = false; document.body.classList.remove('show-mnemonics') }
        document.addEventListener('keydown', down)
        document.addEventListener('keyup', up)
        window.addEventListener('blur', blur)
        return () => { document.removeEventListener('keydown', down); document.removeEventListener('keyup', up); window.removeEventListener('blur', blur) }
    }, [language])
    // A click outside closes the open menu.
    useEffect(() => {
        if (!open) return
        const outside = (event: PointerEvent) => { if (!bar.current?.contains(event.target as Node)) close(true) }
        document.addEventListener('pointerdown', outside)
        return () => document.removeEventListener('pointerdown', outside)
    }, [open])
    const move = (from: MenuId, step: number) => {
        const index = menus.findIndex(item => item.id === from)
        const next = menus[(index + step + menus.length) % menus.length]!.id
        focusTop(next)
        if (open) { setByPointer(false); setOpen(next) }
    }
    return <div className="menubar" role="menubar" aria-label={language === 'fr' ? 'Menu principal' : 'Main menu'} ref={bar}
        onBlur={event => { if (!bar.current?.contains(event.relatedTarget as Node | null)) close(true) }}>
        {menus.map(menu => {
            const label = menu.label[language]
            const expanded = open === menu.id
            return <div className="menubar-entry" key={menu.id}>
                <button type="button" role="menuitem" className="menubar-top" aria-haspopup="menu" aria-expanded={expanded}
                    tabIndex={active ? 0 : -1} ref={node => { if (node) tops.current.set(menu.id, node) }}
                    // Keep the focus where it is on a click, so Cut, Copy or Paste act on the field the user was in.
                    onMouseDown={event => { rememberFocus(document.activeElement); event.preventDefault() }}
                    onClick={event => expanded ? close(true) : openMenu(menu.id, event.detail > 0)}
                    onMouseEnter={() => { if (open && !expanded) { setByPointer(true); setOpen(menu.id) } }}
                    onKeyDown={event => {
                        if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') { event.preventDefault(); move(menu.id, event.key === 'ArrowRight' ? 1 : -1) }
                        else if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openMenu(menu.id) }
                        else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); restoreFocus() }
                        else if (event.key.length === 1 && !event.ctrlKey) {
                            const target = menus.find(item => mnemonic(item.label[language]).letter === event.key.toLocaleLowerCase())
                            if (target) { event.preventDefault(); focusTop(target.id); openMenu(target.id) }
                        }
                    }}><Mnemonic label={label} /></button>
                {expanded && <MenuPanel key={menu.id} menu={menu.id} label={mnemonic(label).text} language={language} byPointer={byPointer}
                    close={() => { setOpen(null); focusTop(menu.id) }} move={step => move(menu.id, step)}
                    done={() => close(true)} />}
            </div>
        })}
    </div>
})

function MenuPanel({ menu, label, language, byPointer, close, move, done }: {
    menu: MenuId; label: string; language: Language; byPointer: boolean; close: () => void; move: (step: number) => void; done: () => void
}) {
    const panel = useRef<HTMLDivElement>(null)
    const items = commands.filter(item => item.menu === menu)
    // Opened with the mouse, the panel itself holds the focus so no item looks selected until it is hovered or reached with the arrows.
    useEffect(() => {
        if (byPointer) panel.current?.focus()
        else panel.current?.querySelector<HTMLElement>('[role^="menuitem"]:not([aria-disabled="true"])')?.focus()
    }, [])
    const activate = (item: Command) => {
        done()
        runCommand(item.id)
    }
    return <div className="menu-panel menubar-panel" role="menu" aria-label={label} ref={panel} tabIndex={-1} onKeyDown={event => {
        const entries = [...(panel.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])]
        const index = entries.indexOf(document.activeElement as HTMLElement)
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault()
            if (index < 0) entries[event.key === 'ArrowDown' ? 0 : entries.length - 1]?.focus()
            else entries[(index + (event.key === 'ArrowDown' ? 1 : entries.length - 1)) % entries.length]?.focus()
        } else if (event.key === 'Home' || event.key === 'End') { event.preventDefault(); entries[event.key === 'Home' ? 0 : entries.length - 1]?.focus() }
        else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') { event.preventDefault(); event.stopPropagation(); move(event.key === 'ArrowRight' ? 1 : -1) }
        else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close() }
        else if (event.key === 'Tab') done()
    }}>
        {items.map(item => {
            const can = isEnabled(item.id)
            const choice = isChecked(item.id)
            const keys = item.keys?.[0]
            return <Fragment key={item.id}>
                {item.group && <div className="menu-separator" role="separator" />}
                {/* A disabled item stays focusable and says why in its tooltip. */}
                <button type="button" role={choice === null ? 'menuitem' : 'menuitemradio'} className="menu-item menubar-item" aria-disabled={!can}
                    {...(choice === null ? {} : { 'aria-checked': choice })}
                    title={!can && item.unavailable ? item.unavailable[language] : undefined}
                    onMouseDown={event => event.preventDefault()}
                    // The highlight follows the pointer, so hover and keyboard never show two items at once.
                    onMouseMove={event => { if (document.activeElement !== event.currentTarget) event.currentTarget.focus({ preventScroll: true }) }}
                    onMouseLeave={event => { if (document.activeElement === event.currentTarget) panel.current?.focus({ preventScroll: true }) }}
                    onClick={() => { if (can) activate(item) }}
                    onKeyDown={event => { if ((event.key === 'Enter' || event.key === ' ') && !can) event.preventDefault() }}>
                    {choice !== null && <span className="menu-check" aria-hidden="true">{choice && <Check size={14} strokeWidth={2} />}</span>}
                    <span className="menu-label">{item.label[language]}</span>
                    {keys && <kbd aria-label={displayKeys(keys, language)}>{displayKeys(keys, language)}</kbd>}
                </button>
            </Fragment>
        })}
    </div>
}
