/**
 * Minimal request/response/event protocol shared by the preload, the main process and the workspace host.
 * It runs over any message channel (DOM MessagePort, MessagePortMain, parentPort, UtilityProcess) and has
 * no dependency, so the sandboxed preload can bundle it.
 */
export type RpcMessage =
    | { kind: 'call'; id: number; method: string; args: unknown[] }
    | { kind: 'result'; id: number; value: unknown }
    | { kind: 'error'; id: number; code: string }
    | { kind: 'event'; name: string; value: unknown }

export type Handlers = Record<string, (...args: never[]) => unknown>

const code = /^[A-Z][A-Z\d_]*$/u

/** Stable error code of anything thrown; never technical text. */
export function errorCodeOf(error: unknown, fallback = 'OPERATION_FAILED'): string {
    const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
    return code.test(message) ? message : fallback
}

export function isRpcMessage(value: unknown): value is RpcMessage {
    if (!value || typeof value !== 'object') return false
    const message = value as Record<string, unknown>
    switch (message.kind) {
        case 'call': return Number.isSafeInteger(message.id) && typeof message.method === 'string' && Array.isArray(message.args)
        case 'result': return Number.isSafeInteger(message.id)
        case 'error': return Number.isSafeInteger(message.id) && typeof message.code === 'string'
        case 'event': return typeof message.name === 'string'
        default: return false
    }
}

export interface EndpointOptions {
    /** Methods the other side may call. Only own properties are reachable. */
    handlers?: Handlers
    onEvent?: (name: string, value: unknown) => void
    /** Maps a handler failure to the code sent back. Defaults to errorCodeOf. */
    toCode?: (error: unknown, method: string) => string
}

export class Endpoint {
    private next = 1
    private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
    private closed: string | null = null

    constructor(private readonly post: (message: RpcMessage) => void, private readonly options: EndpointOptions = {}) {}

    /** Feeds a message received from the other side. Malformed messages are dropped. */
    receive(data: unknown): void {
        if (!isRpcMessage(data)) return
        switch (data.kind) {
            case 'call': void this.answer(data.id, data.method, data.args); break
            case 'result': this.settle(data.id, entry => entry.resolve(data.value)); break
            case 'error': this.settle(data.id, entry => entry.reject(new Error(code.test(data.code) ? data.code : 'OPERATION_FAILED'))); break
            case 'event': this.options.onEvent?.(data.name, data.value); break
        }
    }

    call<T = unknown>(method: string, ...args: unknown[]): Promise<T> {
        if (this.closed) return Promise.reject(new Error(this.closed))
        const id = this.next++
        return new Promise<T>((resolve, reject) => {
            this.pending.set(id, { resolve: value => resolve(value as T), reject })
            try { this.post({ kind: 'call', id, method, args }) } catch {
                this.pending.delete(id)
                reject(new Error('IPC_UNAVAILABLE'))
            }
        })
    }

    emit(name: string, value: unknown): void {
        if (this.closed) return
        try { this.post({ kind: 'event', name, value }) } catch { /* The other side went away. */ }
    }

    /** Rejects every pending call with `reason` and refuses new ones. */
    close(reason: string): void {
        this.closed = reason
        const entries = [...this.pending.values()]
        this.pending.clear()
        for (const entry of entries) entry.reject(new Error(reason))
    }

    get size(): number { return this.pending.size }

    private settle(id: number, action: (entry: { resolve: (value: unknown) => void; reject: (error: Error) => void }) => void): void {
        const entry = this.pending.get(id)
        if (!entry) return
        this.pending.delete(id)
        action(entry)
    }

    private async answer(id: number, method: string, args: unknown[]): Promise<void> {
        const handlers = this.options.handlers ?? {}
        let reply: RpcMessage
        try {
            if (!Object.hasOwn(handlers, method)) throw new Error('IPC_FORBIDDEN')
            const handler = handlers[method] as (...values: unknown[]) => unknown
            reply = { kind: 'result', id, value: await handler(...args) }
        } catch (error) {
            reply = { kind: 'error', id, code: this.options.toCode ? this.options.toCode(error, method) : errorCodeOf(error) }
        }
        if (this.closed) return
        try { this.post(reply) } catch {
            // A value that cannot be cloned is a programming error; report a stable code instead.
            try { this.post({ kind: 'error', id, code: 'OPERATION_FAILED' }) } catch { /* Channel closed. */ }
        }
    }
}

/**
 * The renderer's way to the workspace host. Calls made while no channel is open wait for the next one, at most
 * `wait` milliseconds, then fail with IPC_UNAVAILABLE. Once the host gave up for good, every call fails with that code.
 */
export class HostLink {
    private endpoint: Endpoint | null = null
    private failure: string | null = null
    private readonly waiting = new Set<{ resume: () => void; fail: (code: string) => void }>()

    constructor(private readonly wait = 20_000) {}

    /** A new channel to the host: replaces the previous one and lets the waiting calls through. */
    connect(endpoint: Endpoint): void {
        if (this.failure) { endpoint.close(this.failure); return }
        this.endpoint?.close('WORKSPACE_HOST_RESTARTED')
        this.endpoint = endpoint
        for (const entry of [...this.waiting]) entry.resume()
    }

    /** The host stopped: pending calls fail, later ones wait for the restarted host. */
    lost(): void {
        this.endpoint?.close('WORKSPACE_HOST_RESTARTED')
        this.endpoint = null
    }

    /** The host will not come back: pending, waiting and later calls all fail with `code`. */
    fail(code: string): void {
        this.failure = code
        this.endpoint?.close(code)
        this.endpoint = null
        for (const entry of [...this.waiting]) entry.fail(code)
    }

    async call(method: string, args: unknown[]): Promise<unknown> {
        if (this.failure) throw new Error(this.failure)
        if (!this.endpoint) {
            await new Promise<void>((resolve, reject) => {
                const entry = {
                    resume: () => { this.waiting.delete(entry); clearTimeout(timer); resolve() },
                    fail: (code: string) => { this.waiting.delete(entry); clearTimeout(timer); reject(new Error(code)) },
                }
                const timer = setTimeout(() => entry.fail('IPC_UNAVAILABLE'), this.wait)
                this.waiting.add(entry)
            })
        }
        if (!this.endpoint) throw new Error(this.failure ?? 'IPC_UNAVAILABLE')
        return this.endpoint.call(method, ...args)
    }
}
