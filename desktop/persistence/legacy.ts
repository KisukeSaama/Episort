import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { Operation, RunEntry } from '../shared/model.ts'
import type { Workspace } from '../filesystem/workspace.ts'
import { errorCode } from '../filesystem/workspace.ts'

async function optionalRead(file: string): Promise<string> {
    return readFile(file, 'utf8').catch(error => {
        if (errorCode(error) === 'ENOENT') return ''
        throw error
    })
}

/**
 * The original application recorded a folder path or an sftp:// address. Both become the `[scope, folder]` identity
 * of newer runs, so History shows where they happened. Anything else is kept as it was.
 */
export function legacyScope(value: string): string {
    if (typeof value !== 'string') return ''
    try {
        if (value.startsWith('sftp:')) {
            const uri = new URL(value)
            const folder = decodeURIComponent(uri.pathname) || '/'
            if (!uri.hostname || !uri.username) return folder
            return JSON.stringify([JSON.stringify(['sftp', uri.hostname, Number(uri.port || 22), decodeURIComponent(uri.username)]), folder])
        }
    } catch { return value }
    return path.isAbsolute(value) ? JSON.stringify(['local', value]) : value
}

export async function legacyEvents(directory: string): Promise<RunEntry[]> {
    const stored = await optionalRead(path.join(directory, 'run-history.jsonl'))
    return stored.split(/\r?\n/u).flatMap(line => {
        try {
            const event = JSON.parse(line) as { id: string; occurredAt: string; workspace: string; status: string; subjectPath?: string; summary: string; metrics?: Record<string, string> }
            if (!event.id || !event.occurredAt || typeof event.summary !== 'string') return []
            const workspace = legacyScope(event.workspace)
            const statuses = { SUCCESS: 'success', WARNING: 'warning', CONFLICT: 'conflict', FAILED: 'failed', IGNORED: 'ignored' } as const
            const category = statuses[event.status as keyof typeof statuses]
            return [{
                id: 'legacy-event:' + event.id, date: event.occurredAt, workspace, operations: [], completed: [], pending: null,
                status: event.status === 'FAILED' ? 'failed' : 'finished', error: null, summary: event.summary, metrics: event.metrics ?? {},
                ...(category ? { category } : {}),
                ...(event.subjectPath ? { subject: event.subjectPath } : {}),
            } satisfies RunEntry]
        } catch { return [] }
    })
}

function relativePath(value: string, workspace: Workspace): string | null {
    const [scope] = JSON.parse(workspace.scope) as [string, string]
    const decoded = Buffer.from(value, 'base64url').toString('utf8')
    try {
        if (decoded.startsWith('sftp://')) {
            if (scope === 'local') return null
            const uri = new URL(decoded)
            const [, host, port, user] = JSON.parse(scope) as [string, string, number, string]
            if (uri.hostname !== host.toLowerCase() || Number(uri.port || 22) !== port || decodeURIComponent(uri.username) !== user || uri.password) return null
            const raw = decodeURIComponent(uri.pathname)
            const relative = path.posix.relative(workspace.root, raw)
            return path.posix.normalize(raw) === raw && workspace.absolute(relative) === raw ? relative : null
        }
        if (scope !== 'local' || !path.isAbsolute(decoded)) return null
        const relative = path.relative(workspace.root, decoded).split(path.sep).join('/')
        return path.relative(workspace.absolute(relative), decoded) === '' ? relative : null
    } catch { return null }
}

export async function legacyRollbacks(directory: string, workspace: Workspace): Promise<RunEntry[]> {
    const stored = await optionalRead(path.join(directory, 'last-rollback-plan.txt'))
    const [header, ...lines] = stored.split(/\r?\n/u)
    if (header !== 'EPISORT_ROLLBACK_V2') return []
    const results: RunEntry[] = []
    let active: RunEntry | null = null
    for (const line of lines) {
        const [type, first, second, third, fourth, hash] = line.split('\t')
        if (type === 'PLAN') {
            active = first && second && third && relativePath(third, workspace) === '' ? {
                id: 'legacy-plan:' + first, date: second, workspace: workspace.scope, operations: [], completed: [],
                pending: null, status: 'finished', error: null,
            } : null
        } else if (type === 'MOVE' && active) {
            const source = first && relativePath(first, workspace)
            const destination = second && relativePath(second, workspace)
            const size = Number(third)
            const modified = Number(fourth)
            if (!source || !destination || !Number.isSafeInteger(size) || size < 0 || !Number.isFinite(modified)
                || !hash || !/^[a-f\d]{64}$/u.test(hash)) { active = null; continue }
            const operation: Operation = { source, destination, size, modified, fileId: null, issue: null, fingerprint: hash }
            active.operations.push(operation)
            active.completed.push(source)
        } else if (type === 'END') {
            if (active?.operations.length) results.push(active)
            active = null
        }
    }
    return results
}
