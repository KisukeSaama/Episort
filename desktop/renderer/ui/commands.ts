import { useEffect, useRef } from 'react'
import { api } from '../api.ts'
import { checked, commands, enabled, externalLinks, openLogsUrl, parseKeys } from '../../shared/commands.ts'
import type { CommandContext, CommandId } from '../../shared/commands.ts'
import { canResume, restoreBlock } from '../model/history.ts'
import * as actions from '../store/actions.ts'
import { createStore } from '../store/core.ts'
import { useSlice } from '../store/hooks.ts'
import { app } from '../store/state.ts'
import { locale } from '../i18n/index.ts'

/** Window-level view state: sidebar and zoom. The sidebar choice is remembered between launches. */
const narrowQuery = matchMedia('(max-width: 900px)')
const stored = (key: string) => { try { return localStorage.getItem(key) } catch { return null } }
const remember = (key: string, value: string) => { try { localStorage.setItem(key, value) } catch { /* private mode */ } }
export const view = createStore({
    collapsed: stored('episort.sidebar') === 'collapsed',
    narrow: narrowQuery.matches,
    zoom: Number(stored('episort.zoom') ?? '1') || 1,
    /** Handlers screens registered for the commands that act on them (validate, run, find), with their enabled state. */
    handled: new Map<CommandId, { run: () => void; enabled: boolean }>(),
})
narrowQuery.addEventListener('change', () => view.set({ narrow: narrowQuery.matches }))
const applyZoom = () => { document.documentElement.style.zoom = String(view.get().zoom) }
applyZoom()

export function useView<Value>(selector: (state: ReturnType<typeof view.get>) => Value): Value {
    return useSlice(view, selector)
}

const zoomSteps = [0.8, 0.9, 1, 1.1, 1.25, 1.5]
function zoom(direction: -1 | 0 | 1) {
    const current = view.get().zoom
    const index = zoomSteps.findIndex(step => step >= current - 0.001)
    const next = direction === 0 ? 1 : zoomSteps[Math.max(0, Math.min(zoomSteps.length - 1, (index < 0 ? 2 : index) + direction))]!
    view.set({ zoom: next })
    remember('episort.zoom', String(next))
    applyZoom()
}

/** The last sort of the history that can be restored, when the history is loaded. */
function restorable(): string | null {
    const state = app.get()
    const last = state.result
    if (last && last.status === 'finished' && last.completed.length && restoreBlock(last, state.workspace.connected, true) === null) return last.id
    const entry = state.history?.find(item => !canResume(item) && restoreBlock(item, state.workspace.connected, true) === null)
    return entry?.id ?? null
}

export function commandContext(): CommandContext {
    const state = app.get()
    const window = view.get()
    return {
        page: state.page, step: state.step, connected: state.workspace.connected, server: !!state.workspace.connection, inputSelected: state.workspace.inputSelected,
        scanning: state.scanStatus === 'scanning', analysed: state.scanStatus === 'done' && state.rows.length > 0 && state.step === 'files',
        busy: state.busy, running: state.running || state.recovery?.status === 'running', narrow: window.narrow,
        answers: state.resolutions.length, restorable: restorable() !== null, search: !!searchField(),
        handled: new Set([...window.handled].filter(([, handler]) => handler.enabled).map(([id]) => id)),
        view: state.view,
    }
}

/** Places the focus back where it was before a menu took it, so edit commands act on the field the user was in. */
let returnFocus: HTMLElement | null = null
export function rememberFocus(element: Element | null) {
    if (element instanceof HTMLElement && !element.closest('.menubar')) returnFocus = element
}

/** Leaving the menubar with Escape or Alt gives the focus back. */
export function restoreFocus() {
    // Back where it was, without drawing a ring on a list that was focused by the page rather than by the user.
    if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true, focusVisible: !returnFocus.classList.contains('virtual') } as FocusOptions)
    returnFocus = null
}

const searchField = () => document.querySelector<HTMLInputElement>('#content input[type="search"]')

const run: Partial<Record<CommandId, () => void>> = {
    'file.addFolders': () => actions.addItems('folders'),
    'file.addFiles': () => actions.addItems('files'),
    'file.addServer': actions.browseServerItems,
    'file.chooseDestination': actions.chooseDestination,
    'file.connectServer': () => actions.navigate('settings'),
    'file.reanalyse': actions.analyseAgain,
    'file.quit': actions.quit,
    'edit.undoAnswer': () => {
        const last = app.get().resolutions.at(-1)
        if (last) void actions.forgetAnswer(last.source)
    },
    'edit.cut': () => document.execCommand('cut'),
    'edit.copy': () => document.execCommand('copy'),
    'edit.paste': () => document.execCommand('paste'),
    'edit.selectAll': () => document.execCommand('selectAll'),
    'edit.find': () => { const field = searchField(); field?.focus(); field?.select() },
    'view.sort': () => actions.navigate('workflow'),
    'view.history': () => actions.navigate('history'),
    'view.settings': () => actions.navigate('settings'),
    'view.sidebar': () => {
        const collapsed = !view.get().collapsed
        view.set({ collapsed })
        remember('episort.sidebar', collapsed ? 'collapsed' : 'expanded')
    },
    'view.files': () => { actions.navigate('workflow'); actions.setView('files') },
    'view.titles': () => { actions.navigate('workflow'); actions.setView('groups') },
    'view.zoomIn': () => zoom(1),
    'view.zoomOut': () => zoom(-1),
    'view.zoomReset': () => zoom(0),
    // A restore always opens its plan first: nothing moves before the user confirms it there.
    'sort.restoreLast': () => {
        const id = restorable()
        if (id) void actions.openRecovery('restore', id, app.get().page === 'history' ? 'history' : 'workflow')
    },
    // Small windows of their own (desktop/main/panels.ts); on macOS, About is the system panel.
    'help.shortcuts': () => { void api.openWindow('shortcuts').catch(() => {}) },
    // Main opens only the addresses of externalLinks in the browser (desktop/main/menu.ts).
    'help.docs': () => { window.open(externalLinks['help.docs'], '_blank', 'noopener') },
    'help.issue': () => { window.open(externalLinks['help.issue'], '_blank', 'noopener') },
    'help.notes': () => { window.open(externalLinks['help.notes'], '_blank', 'noopener') },
    'help.logs': () => { window.open(openLogsUrl, '_blank') },
    'help.updates': () => {
        const { t } = locale(app.get().preferences?.language ?? 'en')
        void api.updateStatus().then(status => actions.toast(t(status.status === 'ready' ? 'update.ready' : status.status === 'downloading' ? 'update.downloading'
            : status.status === 'manual' ? (status.action === 'move' ? 'update.move' : 'update.manual') : 'update.none', { version: status.version ?? '' }), 'neutral'))
            .catch(() => actions.toast(t('update.none'), 'neutral'))
    },
    'help.about': () => { void api.openWindow('about').catch(() => {}) },
}

export function isEnabled(id: CommandId): boolean {
    return enabled(id, commandContext())
}

/** Whether a command shown as a choice (the two views of an analysis) is the current one; null for ordinary commands. */
export function isChecked(id: CommandId): boolean | null {
    return checked(id, { view: app.get().view })
}

/** Runs a command if it can run now. Returns whether it ran. */
export function runCommand(id: CommandId): boolean {
    if (!isEnabled(id)) return false
    // Back where it was, without drawing a ring on a list that was focused by the page rather than by the user.
    if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true, focusVisible: !returnFocus.classList.contains('virtual') } as FocusOptions)
    returnFocus = null
    const handler = view.get().handled.get(id)
    if (handler) handler.run()
    else run[id]?.()
    return true
}

/** A screen offers a command while it is on screen (for example "Start sorting" on the exact plan). */
export function useCommandHandler(id: CommandId, handler: () => void, can: boolean) {
    const latest = useRef(handler)
    latest.current = handler
    useEffect(() => {
        const handled = new Map(view.get().handled)
        handled.set(id, { run: () => latest.current(), enabled: can })
        view.set({ handled })
        return () => {
            const next = new Map(view.get().handled)
            next.delete(id)
            view.set({ handled: next })
        }
    }, [id, can])
}

const editable = (target: EventTarget | null) => target instanceof HTMLElement && !!target.closest('input, textarea, select, [contenteditable="true"]')
const bindings = commands.flatMap(item => item.role ? [] : (item.keys ?? []).map(keys => ({ id: item.id, combo: parseKeys(keys) })))

/** One keyboard listener for every command shortcut. Text editing keys stay with the field that has the focus. */
export function installCommandKeys(): () => void {
    const listener = (event: KeyboardEvent) => {
        if (event.defaultPrevented || event.repeat || document.querySelector('dialog[open]')) return
        const ctrl = event.ctrlKey || event.metaKey
        const key = event.key.toLowerCase()
        const binding = bindings.find(({ combo }) => combo.ctrl === ctrl && combo.alt === event.altKey
            // Punctuation may need Shift on some layouts ("/" on AZERTY); digits are matched by their key position too.
            && (combo.shift === event.shiftKey || /^[^a-z0-9]$/u.test(combo.key))
            && (combo.key.toLowerCase() === key || (/^\d$/u.test(combo.key) && event.code === 'Digit' + combo.key)))
        if (!binding) return
        if (binding.id === 'edit.undoAnswer' && editable(event.target)) return
        event.preventDefault()
        runCommand(binding.id)
    }
    document.addEventListener('keydown', listener)
    return () => document.removeEventListener('keydown', listener)
}
