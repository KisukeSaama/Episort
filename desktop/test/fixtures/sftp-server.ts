import { generateKeyPairSync } from 'node:crypto'
import { lstat, mkdir, open, readdir, rename } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import path from 'node:path'
import ssh from 'ssh2'
import type { Stats } from 'node:fs'
import type { AddressInfo } from 'node:net'

function attributes(stat: Stats) {
    return { mode: stat.mode, uid: 0, gid: 0, size: stat.size,
        atime: Math.floor(stat.atimeMs / 1000), mtime: Math.floor(stat.mtimeMs / 1000) }
}

export async function serverFixture(root: string, port = 0, authorizedKey?: ssh.ParsedKey, hostKeys?: ssh.ServerConfig['hostKeys']) {
    hostKeys ??= [generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' })]
    const server = new ssh.Server({ hostKeys }, client => {
        client.on('error', () => {})
        client.on('authentication', context => {
            if (context.username !== 'fixture') { context.reject(); return }
            if (context.method === 'password' && context.password === 'test-only') { context.accept(); return }
            if (context.method === 'publickey' && authorizedKey?.getPublicSSH().equals(context.key.data)
                && (!context.signature || (context.blob && authorizedKey.verify(context.blob, context.signature, context.hashAlgo)))) {
                context.accept(); return
            }
            context.reject()
        })
        client.on('ready', () => client.on('session', accept => {
            accept().on('sftp', acceptSftp => {
                const sftp = acceptSftp()
                // ssh2 2.x throws "Not connected" for an answer sent once the client left; the fixture drops it.
                for (const method of ['name', 'attrs', 'status', 'handle', 'data'] as const) {
                    const send = sftp[method].bind(sftp) as (...values: unknown[]) => boolean
                    Object.assign(sftp, { [method]: (...values: unknown[]) => { try { return send(...values) } catch { return false } } })
                }
                const status = ssh.utils.sftp.STATUS_CODE
                const handles = new Map<number, string>()
                const readers = new Map<number, FileHandle>()
                let counter = 0
                const local = (file: string) => {
                    if (!file.startsWith('/') || path.posix.normalize(file) !== file) throw new Error('test fixture only supports normalized paths')
                    return path.join(root, ...file.slice(1).split('/'))
                }
                sftp.on('REALPATH', (id, file) => {
                    void lstat(local(file)).then(stat => sftp.name(id, [{
                        filename: path.posix.normalize(file), longname: file, attrs: attributes(stat),
                    }])).catch(() => sftp.status(id, status.NO_SUCH_FILE))
                })
                sftp.on('LSTAT', (id, file) => {
                    void lstat(local(file)).then(stat => sftp.attrs(id, attributes(stat))).catch(() => sftp.status(id, status.NO_SUCH_FILE))
                })
                sftp.on('OPENDIR', (id, directory) => {
                    const handle = Buffer.alloc(4)
                    handle.writeUInt32BE(++counter)
                    handles.set(counter, directory)
                    sftp.handle(id, handle)
                })
                sftp.on('READDIR', (id, handle) => {
                    const key = handle.readUInt32BE()
                    const directory = handles.get(key)
                    if (!directory) { sftp.status(id, status.EOF); return }
                    handles.delete(key)
                    void readdir(local(directory)).then(entries => Promise.all(entries.map(async name => ({
                        filename: name, longname: name, attrs: attributes(await lstat(path.join(local(directory), name))),
                    })))).then(entries => sftp.name(id, entries)).catch(() => sftp.status(id, status.FAILURE))
                })
                sftp.on('OPEN', (id, file, flags) => {
                    if (flags !== ssh.utils.sftp.OPEN_MODE.READ) { sftp.status(id, status.PERMISSION_DENIED); return }
                    void open(local(file), 'r').then(reader => {
                        const handle = Buffer.alloc(4)
                        handle.writeUInt32BE(++counter)
                        readers.set(counter, reader)
                        sftp.handle(id, handle)
                    }).catch(() => sftp.status(id, status.FAILURE))
                })
                sftp.on('READ', (id, handle, offset, length) => {
                    const reader = readers.get(handle.readUInt32BE())
                    if (!reader) { sftp.status(id, status.FAILURE); return }
                    const buffer = Buffer.alloc(length)
                    void reader.read(buffer, 0, length, offset).then(result => {
                        if (result.bytesRead) sftp.data(id, buffer.subarray(0, result.bytesRead))
                        else sftp.status(id, status.EOF)
                    }).catch(() => sftp.status(id, status.FAILURE))
                })
                sftp.on('CLOSE', (id, handle) => {
                    const key = handle.readUInt32BE()
                    const reader = readers.get(key)
                    readers.delete(key)
                    if (reader) void reader.close().then(() => sftp.status(id, status.OK)).catch(() => sftp.status(id, status.FAILURE))
                    else sftp.status(id, status.OK)
                })
                sftp.on('MKDIR', (id, directory) => {
                    void mkdir(local(directory)).then(() => sftp.status(id, status.OK)).catch(() => sftp.status(id, status.FAILURE))
                })
                sftp.on('RENAME', (id, source, destination) => {
                    const run = async () => {
                        if ((await lstat(local(destination)).catch(() => null))) throw new Error('occupied')
                        await rename(local(source), local(destination))
                    }
                    void run().then(() => sftp.status(id, status.OK)).catch(() => sftp.status(id, status.FAILURE))
                })
            })
        }))
    })
    await new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve))
    return { server, port: (server.address() as AddressInfo).port }
}
