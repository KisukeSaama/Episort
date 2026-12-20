import { readFile, rename } from 'node:fs/promises'
import path from 'node:path'
import type { Preferences, RemoteProfile } from '../shared/model.ts'
import { errorCode } from '../filesystem/workspace.ts'

export interface StoredSettings extends Preferences {
    window: { x: number; y: number; width: number; height: number; maximized: boolean } | null
    secret: { format: 'electron' | 'legacy-dpapi' | 'private-file'; value: string } | null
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

export function importSettings(data: string): StoredSettings {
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
    // The folder becomes the last local folder, the server root its starting folder; a server is kept even when not in use.
    const remote = get('workspace.sftp.host') ? {
        host: get('workspace.sftp.host'), port: Number(get('workspace.sftp.port') || 22), username: get('workspace.sftp.username'),
        root: get('workspace.sftp.root') || '/', auth: get('workspace.sftp.auth') === 'key' ? 'key' as const : 'password' as const,
        keyFile: get('workspace.sftp.keyFile'),
    } : null
    return { workspace, language, theme, remote, lastLocalFolder: get('workspaceDirectory') || null, window, secret }
}


export function defaultSettings(): StoredSettings {
    return { language: 'en', theme: 'system', lastLocalFolder: null, remote: null, workspace: 'local', mode: 'series', window: null, secret: null }
}

type Fields = Record<string, unknown>
const isFields = (value: unknown): value is Fields => !!value && typeof value === 'object' && !Array.isArray(value)

function remoteProfile(value: unknown): RemoteProfile | null {
    if (!isFields(value) || typeof value.host !== 'string' || !value.host || typeof value.username !== 'string') return null
    const port = Number.isInteger(value.port) && (value.port as number) > 0 && (value.port as number) < 65536 ? value.port as number : 22
    return {
        host: value.host, port, username: value.username,
        root: typeof value.root === 'string' && value.root.startsWith('/') ? value.root : '/',
        auth: value.auth === 'key' ? 'key' : 'password', keyFile: typeof value.keyFile === 'string' ? value.keyFile : '',
    }
}

/** Keeps every stored field that has the expected shape and falls back to the default for the others. */
export function normalizeSettings(value: unknown): StoredSettings {
    const settings = defaultSettings()
    if (!isFields(value)) return settings
    if (value.language === 'en' || value.language === 'fr') settings.language = value.language
    if (value.theme === 'system' || value.theme === 'dark' || value.theme === 'light') settings.theme = value.theme
    // Files written before 0.4.0 named the last local folder localRoot, from the time it was a workspace root.
    const lastLocalFolder = typeof value.lastLocalFolder === 'string' ? value.lastLocalFolder : value.localRoot
    if (typeof lastLocalFolder === 'string' && lastLocalFolder) settings.lastLocalFolder = lastLocalFolder
    if (value.mode === 'series' || value.mode === 'movies') settings.mode = value.mode
    settings.remote = remoteProfile(value.remote)
    if (value.workspace === 'sftp' && settings.remote) settings.workspace = 'sftp'
    const window = value.window
    if (isFields(window) && [window.x, window.y, window.width, window.height].every(item => typeof item === 'number' && Number.isFinite(item))
        && (window.width as number) > 0 && (window.height as number) > 0) {
        settings.window = {
            x: Math.round(window.x as number), y: Math.round(window.y as number), width: Math.round(window.width as number),
            height: Math.round(window.height as number), maximized: window.maximized === true,
        }
    }
    const secret = value.secret
    if (isFields(secret) && typeof secret.value === 'string' && secret.value
        && (secret.format === 'electron' || secret.format === 'legacy-dpapi' || secret.format === 'private-file')) {
        settings.secret = { format: secret.format, value: secret.value }
    }
    return settings
}

async function legacySettings(directory: string): Promise<StoredSettings> {
    const legacy = await readFile(path.join(directory, 'settings.properties'), 'latin1').catch(cause => {
        if (errorCode(cause) === 'ENOENT') return ''
        throw cause
    })
    return normalizeSettings(importSettings(legacy))
}

/**
 * Reads desktop-settings.json. A file that cannot be parsed is renamed to desktop-settings.json.corrupt-<date>
 * so it can be inspected later, and the app starts from the legacy properties or the defaults.
 */
export async function loadStoredSettings(directory: string): Promise<StoredSettings> {
    const file = path.join(directory, 'desktop-settings.json')
    let json: string
    try { json = await readFile(file, 'utf8') } catch (error) {
        if (errorCode(error) !== 'ENOENT') throw error
        return legacySettings(directory)
    }
    let parsed: unknown
    try { parsed = JSON.parse(json) } catch { parsed = undefined }
    if (isFields(parsed)) return normalizeSettings(parsed)
    const stamp = new Date().toISOString().replace(/[:.]/gu, '-')
    await rename(file, `${file}.corrupt-${stamp}`).catch(() => {})
    return legacySettings(directory)
}
