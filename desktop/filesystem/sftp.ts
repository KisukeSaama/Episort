import { appendFile, readFile } from 'node:fs/promises'
import { createHmac } from 'node:crypto'
import ssh from 'ssh2'
import type { ConnectConfig, ServerHostKeyAlgorithm, SFTPWrapper } from 'ssh2'
import type { RemoteProfile } from '../shared/model.ts'
import type { FileSystem, FileInfo, Entry } from './workspace.ts'
import { errorCode } from './workspace.ts'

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

export async function connectSftp(
    profile: RemoteProfile, secret: string, knownHosts: string, onClose: () => void = () => {},
): Promise<FileSystem> {
    const { host, port, username, auth, keyFile } = profile
    if (!host || /[\s,\\/]/u.test(host) || !username || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('SFTP_PROFILE_INVALID')
    const hostLabel = port === 22 ? host : `[${host}]:${port}`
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
    let refused = false
    const config: ConnectConfig = {
        host, port, username, readyTimeout: 15_000, keepaliveInterval: 15_000, keepaliveCountMax: 3,
        // Move trusted formats ahead of ssh2's defaults. The verifier still checks the exact key.
        ...(preferred.length ? { algorithms: { serverHostKey: { remove: preferred, prepend: preferred, append: [] } } } : {}),
        hostVerifier(key: Buffer) {
            const encoded = key.toString('base64')
            if (keys.some(entry => entry.value === encoded)) return true
            if (keys.length > 0) { refused = true; return false }
            const type = key.subarray(4, 4 + key.readUInt32BE(0)).toString('ascii')
            if (!/^[\w@.-]+$/u.test(type)) return false
            keyToRemember = `${hostLabel} ${type} ${encoded}\n`
            return true
        },
        ...(auth === 'key'
            ? { privateKey: await readFile(keyFile), ...(secret ? { passphrase: secret } : {}) }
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
    } catch {
        client.end()
        throw new Error(refused ? 'SFTP_HOST_KEY_CHANGED' : 'SFTP_CONNECTION_FAILED')
    }
    const info = async (file: string): Promise<FileInfo | null> => {
        try {
            const stat = await request<ssh.Stats>(done => sftp.lstat(file, done))
            return { type: stat.isDirectory() ? 'folder' : stat.isFile() ? 'file' : 'other', size: stat.size, modified: stat.mtime * 1000, id: null }
        } catch (error) {
            if (errorCode(error) === 2) return null
            throw error
        }
    }
    return {
        real: file => request<string>(done => sftp.realpath(file, done)),
        info,
        async entries(directory): Promise<Entry[]> {
            const list = await request<ssh.FileEntry[]>(done => sftp.readdir(directory, done))
            return list.map(entry => ({
                name: entry.filename, type: (entry.attrs.mode & 0o170000) === 0o040000 ? 'folder'
                    : (entry.attrs.mode & 0o170000) === 0o100000 ? 'file' : 'other',
            }))
        },
        async mkdir(directory) { await request<void>(done => sftp.mkdir(directory, done)) },
        async move(source, destination) {
            // SFTP v3 SSH_FXP_RENAME fails when the new path already exists.
            await request<void>(done => sftp.rename(source, destination, done))
        },
        async remove(file) { await request<void>(done => sftp.unlink(file, done)) },
        async removeFolder(directory) { await request<void>(done => sftp.rmdir(directory, done)) },
        async renameFolder(source, destination) { await request<void>(done => sftp.rename(source, destination, done)) },
        async readSample(file, offset, length) {
            const handle = await request<Buffer>(done => sftp.open(file, 'r', done))
            try {
                const buffer = Buffer.alloc(length)
                let read = 0
                while (read < length) {
                    const count = await request<number>(done => {
                        sftp.read(handle, buffer, read, length - read, offset + read, (error, bytes) => done(error, bytes))
                    })
                    if (!count) break
                    read += count
                }
                return buffer.subarray(0, read)
            } finally { await request<void>(done => sftp.close(handle, done)) }
        },
        async space(directory) {
            try {
                const stat = await request<{ blocks: number; frsize: number; bavail: number }>(done => sftp.ext_openssh_statvfs(directory, done))
                return { total: stat.blocks * stat.frsize, available: stat.bavail * stat.frsize }
            } catch { return null }
        },
        close() { client.end() },
    }
}
