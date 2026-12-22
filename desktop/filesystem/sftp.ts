import { appendFile, readFile, rename, rm } from 'node:fs/promises'
import { createHash, createHmac, randomUUID } from 'node:crypto'
import ssh from 'ssh2'
import type { ConnectConfig, ServerHostKeyAlgorithm, SFTPWrapper } from 'ssh2'
import type { RemoteProfile } from '../shared/model.ts'
import type { FileSystem, FileInfo, Entry, OpenFile } from './workspace.ts'
import { errorCode, syncFile } from './workspace.ts'

/** OpenSSH style SHA256 fingerprint of a raw host key blob. */
export function hostKeyFingerprint(key: Buffer): string {
    return 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/u, '')
}

/** The server presented a key that differs from the trusted one. Nothing was sent to it. */
export class HostKeyChangedError extends Error {
    constructor(readonly host: string, readonly keyType: string, readonly key: string, readonly fingerprint: string) {
        super('SFTP_HOST_KEY_CHANGED')
    }
}

function hostLabelOf(profile: Pick<RemoteProfile, 'host' | 'port'>): string {
    return profile.port === 22 ? profile.host : `[${profile.host}]:${profile.port}`
}

/**
 * Replaces every trusted key of this host with the one the user confirmed, keeping the other hosts.
 * Call it only after the user compared the fingerprint carried by HostKeyChangedError.
 */
export async function trustHostKey(knownHosts: string, profile: Pick<RemoteProfile, 'host' | 'port'>, keyType: string, key: string): Promise<void> {
    if (!/^[\w@.-]+$/u.test(keyType) || !/^[A-Za-z\d+/]+={0,2}$/u.test(key)) throw new Error('SFTP_HOST_KEY_INVALID')
    const label = hostLabelOf(profile)
    const existing = await readFile(knownHosts, 'utf8').catch(error => {
        if (errorCode(error) === 'ENOENT') return ''
        throw error
    })
    const kept = existing.split(/\r?\n/u).filter(line => {
        const [hosts] = line.trim().split(/\s+/u)
        return line.trim() && !hosts?.split(',').some(item => hostMatches(item, label))
    })
    const temporary = knownHosts + '.' + randomUUID()
    try {
        await syncFile(temporary, [...kept, `${label} ${keyType} ${key}`].join('\n') + '\n')
        await rename(temporary, knownHosts)
    } finally { await rm(temporary, { force: true }).catch(() => {}) }
}

type Callback<T> = (error: Error | undefined | null, value: T) => void
function request<T>(start: (done: Callback<T>) => void): Promise<T> {
    return new Promise((resolve, reject) => start((error, result) => error ? reject(error) : resolve(result)))
}

function hostMatches(pattern: string, host: string): boolean {
    if (pattern === host) return true
    const [, version, salt, expected] = pattern.split('|')
    return version === '1' && !!salt && !!expected
        && createHmac('sha1', Buffer.from(salt, 'base64')).update(host).digest('base64') === expected
}

function hostKeyAlgorithms(type: string): ServerHostKeyAlgorithm[] {
    switch (type) {
        case 'ssh-ed25519':
        case 'ecdsa-sha2-nistp256':
        case 'ecdsa-sha2-nistp384':
        case 'ecdsa-sha2-nistp521':
            return [type]
        case 'ssh-rsa':
            return ['rsa-sha2-512', 'rsa-sha2-256']
        default:
            return []
    }
}

function typeOf(mode: number | undefined): FileInfo['type'] {
    const kind = (mode ?? 0) & 0o170000
    return kind === 0o040000 ? 'folder' : kind === 0o100000 ? 'file' : 'other'
}

function infoOf(stats: Pick<ssh.Stats, 'mode' | 'size' | 'mtime'>): FileInfo {
    return { type: typeOf(stats.mode), size: stats.size, modified: stats.mtime * 1000, id: null }
}

/**
 * Whether ssh2 failed a request because the SFTP channel is gone: "No response from server" for the requests still in
 * flight when it closes, and (ssh2 2.x) "Not connected" for one made once it is closed, before its close event.
 */
export function isChannelGone(error: unknown): boolean {
    return error instanceof Error && (error.message === 'No response from server' || error.message === 'Not connected')
}

/** A server may leave attributes out of a listing; only complete ones stand in for an lstat. */
function hasAttributes(attrs: Partial<ssh.Attributes> | undefined): attrs is ssh.Attributes {
    return !!attrs && Number.isFinite(attrs.mode) && Number.isFinite(attrs.size) && Number.isFinite(attrs.mtime)
}

export async function connectSftp(
    profile: RemoteProfile, secret: string, knownHosts: string, onClose: () => void = () => {},
): Promise<FileSystem> {
    const { host, port, username, auth, keyFile } = profile
    if (!host || /[\s,\\/]/u.test(host) || !username || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('SFTP_PROFILE_INVALID')
    const hostLabel = hostLabelOf(profile)
    const readHosts = await readFile(knownHosts, 'utf8').catch(error => {
        if (errorCode(error) === 'ENOENT') return ''
        throw error
    })
    const keys = readHosts.split(/\r?\n/u).flatMap(line => {
        const [hosts, type, value] = line.trim().split(/\s+/u)
        return hosts?.split(',').some(item => hostMatches(item, hostLabel)) && type && value ? [{ type, value }] : []
    })
    const preferred = [...new Set(keys.flatMap(key => hostKeyAlgorithms(key.type)))]
    const client = new ssh.Client()
    let keyToRemember: string | null = null
    let refused: HostKeyChangedError | null = null
    let seen = ''
    const config: ConnectConfig = {
        host, port, username, readyTimeout: 15_000, keepaliveInterval: 15_000, keepaliveCountMax: 3,
        // Move trusted formats ahead of ssh2's defaults. The verifier still checks the exact key.
        ...(preferred.length ? { algorithms: { serverHostKey: { remove: preferred, prepend: preferred, append: [] } } } : {}),
        hostVerifier(key: Buffer) {
            const encoded = key.toString('base64')
            seen = hostKeyFingerprint(key)
            if (keys.some(entry => entry.value === encoded)) return true
            const type = key.length >= 4 && key.readUInt32BE(0) <= key.length - 4 ? key.subarray(4, 4 + key.readUInt32BE(0)).toString('ascii') : ''
            if (keys.length > 0) { refused = new HostKeyChangedError(hostLabel, type, encoded, seen); return false }
            if (!/^[\w@.-]+$/u.test(type)) return false
            keyToRemember = `${hostLabel} ${type} ${encoded}\n`
            return true
        },
        ...(auth === 'key'
            ? { privateKey: await readFile(keyFile).catch(() => { throw new Error('SFTP_KEY_UNAVAILABLE') }), ...(secret ? { passphrase: secret } : {}) }
            : { password: secret }),
    }
    client.on('close', onClose)
    // Keep an error listener after authentication. In-flight SFTP calls receive their own errors.
    client.on('error', () => {})
    let sftp: SFTPWrapper
    try {
        sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
            client.once('error', reject)
            client.once('ready', () => client.sftp((error, connection) => error ? reject(error) : resolve(connection)))
            client.connect(config)
        })
        if (keyToRemember) {
            // A pre-existing file may have no trailing newline.
            await appendFile(knownHosts, (readHosts && !readHosts.endsWith('\n') ? '\n' : '') + keyToRemember, { mode: 0o600 })
        }
    } catch (error) {
        client.end()
        if (refused) throw refused
        const level = error && typeof error === 'object' && 'level' in error ? error.level : undefined
        if (level === 'client-authentication') throw new Error('SFTP_AUTH_FAILED')
        if (error instanceof Error && /passphrase|private ?key|parse/iu.test(error.message)) throw new Error('SFTP_KEY_INVALID')
        throw new Error('SFTP_CONNECTION_FAILED')
    }
    const hostKey = { fingerprint: seen, firstUse: keyToRemember !== null }
    // Once the session ended every call fails with one stable code, so a run cut off by the network says so.
    let ended = false
    const end = () => { ended = true }
    client.on('close', end)
    client.on('end', end)
    sftp.on('end', end)
    sftp.on('close', end)
    const call = <T>(start: (done: Callback<T>) => void): Promise<T> => ended
        ? Promise.reject(new Error('SFTP_DISCONNECTED'))
        : request(start).catch((error: unknown) => {
            throw ended || isChannelGone(error) ? new Error('SFTP_DISCONNECTED') : error
        })
    const info = async (file: string): Promise<FileInfo | null> => {
        try {
            return infoOf(await call<ssh.Stats>(done => sftp.lstat(file, done)))
        } catch (error) {
            if (errorCode(error) === 2) return null
            throw error
        }
    }
    const open = async (file: string): Promise<OpenFile> => {
        const handle = await call<Buffer>(done => sftp.open(file, 'r', done))
        return {
            async read(offset, length) {
                const buffer = Buffer.alloc(length)
                let read = 0
                while (read < length) {
                    const count = await call<number>(done => {
                        sftp.read(handle, buffer, read, length - read, offset + read, (error, bytes) => done(error, bytes))
                    })
                    if (!count) break
                    read += count
                }
                return buffer.subarray(0, read)
            },
            close: () => call<void>(done => sftp.close(handle, done)),
        }
    }
    return {
        real: file => call<string>(done => sftp.realpath(file, done)),
        info,
        async entries(directory): Promise<Entry[]> {
            const list = await call<ssh.FileEntry[]>(done => sftp.readdir(directory, done))
            // The server sends the lstat attributes of every entry with the listing: keep them to save a request per file.
            return list.map(entry => {
                const attributes = hasAttributes(entry.attrs) ? infoOf(entry.attrs) : null
                const type = typeOf(entry.attrs.mode)
                return attributes ? { name: entry.filename, type, info: attributes } : { name: entry.filename, type }
            })
        },
        async mkdir(directory) { await call<void>(done => sftp.mkdir(directory, done)) },
        async move(source, destination) {
            // SFTP v3 SSH_FXP_RENAME fails when the new path already exists.
            await call<void>(done => sftp.rename(source, destination, done))
        },
        async remove(file) { await call<void>(done => sftp.unlink(file, done)) },
        async removeFolder(directory) { await call<void>(done => sftp.rmdir(directory, done)) },
        async renameFolder(source, destination) { await call<void>(done => sftp.rename(source, destination, done)) },
        async readSample(file, offset, length) {
            const opened = await open(file)
            try { return await opened.read(offset, length) } finally { await opened.close() }
        },
        open,
        async space(directory) {
            try {
                const stat = await call<{ blocks: number; frsize: number; bavail: number }>(done => sftp.ext_openssh_statvfs(directory, done))
                return { total: stat.blocks * stat.frsize, available: stat.bavail * stat.frsize }
            } catch { return null }
        },
        close() { ended = true; client.end() },
        hostKey,
    }
}
