/**
 * Workspace host: a utilityProcess that owns every filesystem, SFTP, TMDB and journal operation, so the main
 * process only handles windows and the OS. The renderer reaches it over a MessagePort created by main.
 */
import { enableCompileCache } from 'node:module'
import { readFile } from 'node:fs/promises'
import { parseEnv } from 'node:util'
import type { MessagePortMain } from 'electron'
import { net } from 'electron'
import type { Preferences } from '../shared/model.ts'
import { javaProperties } from '../persistence/settings-file.ts'
import { TmdbClient } from '../tmdb/client.ts'
import { Endpoint } from './rpc.ts'
import { rendererHandlers, WorkspaceService } from './service.ts'
import type { MainServices } from './service.ts'

export interface HostInit {
    config: string
    preferences: Preferences
    /** janus-client.properties shipped with the build. */
    janusResource: string
    /** Optional .env of a development checkout. */
    envFile: string
    serialScan: boolean
}

if (process.env.EPISORT_COMPILE_CACHE) enableCompileCache?.(process.env.EPISORT_COMPILE_CACHE)

const parent = process.parentPort
let resolveService!: (service: WorkspaceService) => void
const ready = new Promise<WorkspaceService>(resolve => { resolveService = resolve })
let renderer: { endpoint: Endpoint; port: MessagePortMain } | null = null
let service: WorkspaceService | null = null

const main = new Endpoint(message => parent.postMessage(message), {
    handlers: {
        init: (init: HostInit) => initialize(init),
        link: async (link: string) => (await ready).link(String(link)),
        preferences: async (preferences: Preferences) => (await ready).setPreferences(preferences),
        shutdown: async () => { service?.shutdown() },
    },
})

const call = <T>(method: string, ...args: unknown[]) => main.call<T>(method, ...args)
const services: MainServices = {
    updateSettings: (change, secret) => call('updateSettings', change, secret),
    secret: () => call('secret'),
    openDialog: (kind, defaultPath) => call('openDialog', kind, defaultPath),
    trash: file => call('trash', file),
    reveal: file => call('reveal', file),
    openPath: file => call('openPath', file),
    copyText: value => call('copyText', value),
}

async function janus(init: HostInit): Promise<TmdbClient> {
    const defaults = javaProperties(await readFile(init.janusResource, 'utf8').catch(() => ''))
    const env = init.envFile ? parseEnv(await readFile(init.envFile, 'utf8').catch(() => '')) : {}
    const value = (name: string) => process.env[name]?.trim() || env[name]?.trim() || defaults.get(name)?.trim() || ''
    const url = value('JANUS_URL')
    const applicationId = value('JANUS_APPLICATION_ID')
    const callerKey = value('JANUS_API_KEY')
    // Electron's network stack follows the system proxy and certificate store.
    const transport = ((input: string | URL | Request, options?: RequestInit) => net.fetch(input instanceof URL ? input.href : input, options)) as typeof fetch
    try {
        const parsed = new URL(url)
        if (!applicationId || !callerKey || !['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
            return new TmdbClient(null, transport)
        }
        return new TmdbClient({ url, applicationId, callerKey }, transport)
    } catch { return new TmdbClient(null, transport) }
}

async function initialize(init: HostInit): Promise<void> {
    if (service) return
    const created = new WorkspaceService(services, {
        emit: (name, value) => renderer?.endpoint.emit(name, value),
        busy: value => main.emit('busy', value),
        progress: value => main.emit('progress', value),
        log: message => main.emit('log', message),
    }, { config: init.config, preferences: init.preferences, client: await janus(init), serialScan: init.serialScan })
    service = created
    await created.start()
    resolveService(created)
}

function attach(port: MessagePortMain): void {
    const previous = renderer
    previous?.endpoint.close('WORKSPACE_HOST_RESTARTED')
    previous?.port.close()
    const handlers = Object.fromEntries(Object.entries(rendererHandlers(new Proxy({} as WorkspaceService, {
        get: (_target, name) => (...args: unknown[]) => ready.then(current => (current[name as keyof WorkspaceService] as (...values: unknown[]) => unknown).apply(current, args)),
    }))))
    const endpoint = new Endpoint(message => port.postMessage(message), {
        handlers, toCode: (error, method) => service ? service.failure(error, method) : 'OPERATION_FAILED',
    })
    renderer = { endpoint, port }
    port.on('message', event => endpoint.receive(event.data))
    port.on('close', () => { if (renderer?.port === port) { endpoint.close('IPC_UNAVAILABLE'); renderer = null } })
    port.start()
    void ready.then(current => {
        const notice = current.currentNotice()
        if (notice && renderer?.endpoint === endpoint) endpoint.emit('workspace-change', notice)
    })
}

parent.on('message', event => {
    const data = event.data as { kind?: string; name?: string } | null
    if (data?.kind === 'event' && data.name === 'renderer' && event.ports[0]) attach(event.ports[0])
    else main.receive(event.data)
})
