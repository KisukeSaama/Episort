import { spawn } from 'node:child_process'
import { mkdir, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { safeStorage } from 'electron'
import type { Preferences } from '../shared/model.ts'
import { syncFile } from '../filesystem/workspace.ts'
import { loadStoredSettings } from './settings-file.ts'
import type { StoredSettings } from './settings-file.ts'

export { javaProperties } from './settings-file.ts'

export function configDirectory(): string {
    return process.platform === 'win32'
        ? path.join(process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'), 'Episort')
        : path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config'), 'episort')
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
        const state = await loadStoredSettings(directory)
        return new Settings(directory, state)
    }

    preferences(): Preferences {
        const { language, theme, lastLocalFolder, remote, workspace, mode } = this.state
        return { language, theme, lastLocalFolder, remote, workspace, mode: mode ?? 'series' }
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
