import { spawn } from 'node:child_process'
import { mkdir, readFile, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { safeStorage } from 'electron'
import type { Rectangle } from 'electron'
import type { Preferences } from '../shared/model.ts'
import { errorCode, syncFile } from '../filesystem/workspace.ts'

interface StoredSettings extends Preferences {
    window: (Rectangle & { maximized: boolean }) | null
    secret: { format: 'electron' | 'legacy-dpapi' | 'private-file'; value: string } | null
}

export function configDirectory(): string {
    return process.platform === 'win32'
        ? path.join(process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'), 'Episort')
        : path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config'), 'episort')
}

export function javaProperties(data: string): Map<string, string> {
    const output = new Map<string, string>()
    const decode = (value: string) => value.replace(/\\(?:u([a-f\d]{4})|(.))/giu, (_, unicode: string | undefined, escaped: string | undefined) => {
        if (unicode) return String.fromCharCode(Number.parseInt(unicode, 16))
        const escapes: Record<string, string> = { n: '\n', r: '\r', t: '\t', f: '\f' }
        return escapes[escaped ?? ''] ?? escaped ?? ''
    })
    for (const line of data.replace(/(?<!\\)((?:\\\\)*)\\\r?\n[\t ]*/gu, '$1').split(/\r?\n/u)) {
        const trimmed = line.trimStart()
        if (!trimmed || /^[#!]/u.test(trimmed)) continue
        const match = /^((?:\\.|[^\\:=\s])+)(?:\s*[:=]\s*|\s+)?(.*)$/u.exec(trimmed)
        if (match) output.set(decode(match[1] ?? ''), decode(match[2] ?? ''))
    }
    return output
}

function importSettings(data: string): StoredSettings {
    const fields = javaProperties(data)
    const get = (key: string) => fields.get(key) ?? ''
    const value = get('workspace.sftp.secret')
    const secret = value && get('workspace.sftp.secret.format') === 'windows-dpapi-v1' ? { format: 'legacy-dpapi', value } as const
        : value && get('workspace.sftp.secret.format') === 'unprotected-v1' ? { format: 'private-file', value } as const : null
    const language = get('language').toLowerCase().startsWith('fr') ? 'fr' : 'en'
    const themeText = get('theme.preference').toLowerCase()
    const theme = themeText === 'dark' || themeText === 'light' ? themeText : 'system'
    const [x, y, width, height] = ['x', 'y', 'width', 'height'].map(key => Number.parseFloat(get('window.' + key)))
    const window = x !== undefined && y !== undefined && width !== undefined && height !== undefined
        && [x, y, width, height].every(Number.isFinite) && width > 0 && height > 0
        ? { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height), maximized: get('window.state') === 'MAXIMIZED' } : null
    const workspace = get('workspace.kind') === 'sftp' ? 'sftp' : 'local'
    const remote = workspace === 'sftp' ? {
        host: get('workspace.sftp.host'), port: Number(get('workspace.sftp.port') || 22), username: get('workspace.sftp.username'),
        root: get('workspace.sftp.root') || '/', auth: get('workspace.sftp.auth') === 'key' ? 'key' as const : 'password' as const,
        keyFile: get('workspace.sftp.keyFile'),
    } : null
    return { workspace, language, theme, remote, localRoot: get('workspaceDirectory') || null, window, secret }
}

function unprotectDpapi(value: string): Promise<string> {
    if (process.platform !== 'win32') return Promise.resolve('')
    return new Promise(resolve => {
        const command = 'Add-Type -AssemblyName System.Security; $data=[Convert]::FromBase64String([Console]::In.ReadToEnd()); $raw=[Security.Cryptography.ProtectedData]::Unprotect($data,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($raw))'
        const executable = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
        const child = spawn(executable, ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
        const output: Buffer[] = []
        child.stdout.on('data', (data: Buffer) => output.push(data))
        child.once('error', () => resolve(''))
        child.stdin.on('error', () => resolve(''))
        child.once('close', code => resolve(code === 0 ? Buffer.from(Buffer.concat(output).toString('ascii'), 'base64').toString('utf8') : ''))
        child.stdin.end(value)
    })
}

export class Settings {
    private writeQueue: Promise<void> = Promise.resolve()
    private readonly file: string

    private constructor(readonly directory: string, private state: StoredSettings) {
        this.file = path.join(directory, 'desktop-settings.json')
    }

    static async load(directory: string): Promise<Settings> {
        await mkdir(directory, { recursive: true, mode: 0o700 })
        const file = path.join(directory, 'desktop-settings.json')
        const state = await readFile(file, 'utf8').then(json => JSON.parse(json) as StoredSettings).catch(async error => {
            if (errorCode(error) !== 'ENOENT') throw error
            const legacy = await readFile(path.join(directory, 'settings.properties'), 'latin1').catch(cause => {
                if (errorCode(cause) === 'ENOENT') return ''
                throw cause
            })
            return importSettings(legacy)
        })
        return new Settings(directory, state)
    }

    preferences(): Preferences {
        const { language, theme, localRoot, remote, workspace } = this.state
        return { language, theme, localRoot, remote, workspace }
    }

    window(): StoredSettings['window'] { return this.state.window }

    async secret(): Promise<string> {
        const secret = this.state.secret
        if (!secret) return ''
        try {
            if (secret.format === 'legacy-dpapi') return await unprotectDpapi(secret.value)
            const data = Buffer.from(secret.value, 'base64')
            return secret.format === 'electron' ? (await safeStorage.decryptStringAsync(data)).result : data.toString('utf8')
        } catch { return '' }
    }

    async set(change: Partial<StoredSettings>): Promise<void> {
        // Merge on the writer queue so simultaneous appearance and window saves
        // cannot overwrite one another or expose an uncommitted settings state.
        const write = this.writeQueue.catch(() => {}).then(async () => {
            const next = { ...this.state, ...change }
            const temporary = this.file + '.' + randomUUID()
            try {
                await syncFile(temporary, JSON.stringify(next, null, 2))
                await rename(temporary, this.file)
                this.state = next
            } finally { await rm(temporary, { force: true }).catch(() => {}) }
        })
        this.writeQueue = write
        await write
    }

    async protect(value: string): Promise<StoredSettings['secret']> {
        if (!value) return null
        if (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text') {
            try {
                return { format: 'electron', value: (await safeStorage.encryptStringAsync(value)).toString('base64') }
            } catch {
                if (process.platform === 'win32') throw new Error('CREDENTIAL_PROTECTION_UNAVAILABLE')
            }
        }
        return { format: 'private-file', value: Buffer.from(value, 'utf8').toString('base64') }
    }
}
