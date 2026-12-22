import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { DesktopApi } from '../shared/model.ts'
import { Endpoint, HostLink } from '../main/rpc.ts'

// Paint the first frame in the OS theme: main passes it, and the renderer keeps following prefers-color-scheme.
const initialTheme = (globalThis.process?.argv ?? []).find(arg => arg.startsWith('--episort-theme='))?.slice('--episort-theme='.length)
    ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
function paintTheme(): boolean {
    const root = document.documentElement
    if (root) root.dataset.theme = initialTheme === 'dark' ? 'dark' : 'light'
    return !!root
}
// The preload runs before the parser created <html>: set the attribute as soon as it exists.
if (!paintTheme()) {
    const observer = new MutationObserver(() => { if (paintTheme()) observer.disconnect() })
    observer.observe(document, { childList: true })
}

/** Methods served by the main process; everything else goes straight to the workspace host over its port. */
const mainMethods = new Set(['preferences', 'appearance', 'openTmdb', 'quit', 'updateStatus', 'installUpdate', 'confirm', 'openWindow'])
const listeners = new Map<string, Set<(value: unknown) => void>>()
/** Events that arrived before the renderer subscribed (startup notices). Only the latest of each kind is kept. */
const early = new Map<string, unknown>()

function dispatch(name: string, value: unknown): void {
    const set = listeners.get(name)
    if (!set?.size) {
        if (name === 'workspace-change' || name === 'update') early.set(name, value)
        return
    }
    for (const callback of set) callback(value)
}

/** Calls wait a bounded time for a port, so none hangs when the host never comes back. */
const host = new HostLink()

ipcRenderer.on('episort:port', event => {
    const [port] = event.ports
    if (!port) return
    const endpoint = new Endpoint(message => port.postMessage(message), { onEvent: dispatch })
    port.onmessage = message => endpoint.receive(message.data)
    host.connect(endpoint)
})
// The host stopped: fail what was pending with a stable code; main sends a new port when it restarts.
ipcRenderer.on('episort:host-lost', () => host.lost())
// The host kept stopping and main gave up: every call fails at once with a code that asks for a restart.
ipcRenderer.on('episort:host-failed', () => host.fail('WORKSPACE_HOST_FAILED'))
ipcRenderer.on('episort:event', (_event, name: unknown, value: unknown) => {
    if (typeof name === 'string') dispatch(name, value)
})
ipcRenderer.send('episort:connect')

function callHost(method: string, args: unknown[]): Promise<unknown> {
    return host.call(method, args)
}

async function callMain(method: string, args: unknown[]): Promise<unknown> {
    try { return await ipcRenderer.invoke('episort:' + method, ...args) } catch (error) {
        // ipcRenderer prefixes remote errors with technical text: keep only the code.
        const code = /\b([A-Z][A-Z\d_]+)$/u.exec(error instanceof Error ? error.message : '')?.[1]
        throw new Error(code ?? 'OPERATION_FAILED')
    }
}

function listen(name: string) {
    return (callback: (value: never) => void): (() => void) => {
        const handler = callback as (value: unknown) => void
        const set = listeners.get(name) ?? new Set()
        listeners.set(name, set)
        set.add(handler)
        if (early.has(name)) {
            const value = early.get(name)
            early.delete(name)
            queueMicrotask(() => { if (set.has(handler)) handler(value) })
        }
        return () => { set.delete(handler) }
    }
}

const methods = [
    'preferences', 'appearance', 'workspace', 'analyseFolder', 'addItems', 'chooseItems', 'removeItem', 'clearItems',
    'setDestination', 'chooseDestination', 'chooseKey', 'connectRemote', 'cancelConnect', 'trustHostKey',
    'disconnectRemote', 'browseRemote', 'remoteFolders', 'setStartingFolder', 'remoteRoot', 'folders', 'mediaFiles', 'chooseLocalInputs', 'selectFolder', 'selectInputs', 'clearInputs',
    'scan', 'cancelScan', 'cancelMatching', 'retryMatching', 'fileTags', 'validatePattern', 'search', 'details', 'gateway', 'plan', 'cancelPlan', 'resolveConflict',
    'omitOperation', 'execute', 'history', 'historyRun', 'clearHistory', 'dismissRun', 'rollbackPlan', 'resumePlan', 'rollback', 'reveal', 'openVideo',
    'copyMediaPath', 'copyPaths', 'confirm', 'openWindow', 'quit', 'openTmdb', 'updateStatus', 'installUpdate',
] as const satisfies readonly Exclude<keyof DesktopApi, `on${string}`>[]
// Fails to compile when a DesktopApi method is missing above.
const complete: Exclude<Exclude<keyof DesktopApi, `on${string}`>, typeof methods[number]> extends never ? true : never = true
void complete

const api = Object.fromEntries(methods.map(method => [method,
    (...args: unknown[]) => mainMethods.has(method) ? callMain(method, args) : callHost(method, args)])) as unknown as DesktopApi
Object.assign(api, {
    onScanProgress: listen('scan-progress'),
    onMatchProgress: listen('match-progress'),
    onWorkspace: listen('workspace-change'),
    onExecution: listen('execution-progress'),
    onPlanProgress: listen('plan-progress'),
    onFoldersChange: listen('folders-change'),
    onUpdate: listen('update'),
} satisfies Pick<DesktopApi, `on${string}` & keyof DesktopApi>)
contextBridge.exposeInMainWorld('episort', api)
// A folder or file dropped on the window: its path, which main checks as untrusted input like any other (addItems).
contextBridge.exposeInMainWorld('episortFiles', { pathFor: (file: File): string => webUtils.getPathForFile(file) })
