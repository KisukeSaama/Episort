import { copyFile, lstat, readdir, realpath, mkdir, link, unlink, statfs, open, rmdir, utimes } from 'node:fs/promises'
import { constants } from 'node:fs'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'
import type { DirectoryEntry, Operation } from '../shared/model.ts'
import { safeName } from '../shared/launch.ts'

export interface Entry {
    name: string
    type: 'folder' | 'file' | 'other'
}

export interface FileInfo {
    type: Entry['type']
    size: number
    modified: number
    id: string | null
}

export interface FileSystem {
    real(path: string): Promise<string>
    info(path: string): Promise<FileInfo | null>
    entries(path: string): Promise<Entry[]>
    mkdir(path: string): Promise<void>
    move(source: string, destination: string): Promise<void>
    remove?(file: string): Promise<void>
    removeFolder?(file: string): Promise<void>
    renameFolder?(source: string, destination: string): Promise<void>
    readSample?(path: string, offset: number, length: number): Promise<Buffer>
    space(path: string): Promise<{ total: number; available: number } | null>
    close(): void
}

export function errorCode(error: unknown): string | number | undefined {
    return error && typeof error === 'object' && 'code' in error
        && (typeof error.code === 'string' || typeof error.code === 'number') ? error.code : undefined
}

export const localFileSystem: FileSystem = {
    real: realpath,
    async info(file) {
        try {
            const stat = await lstat(file, { bigint: true })
            return {
                type: stat.isDirectory() ? 'folder' : stat.isFile() ? 'file' : 'other',
                size: Number(stat.size), modified: Number(stat.mtimeNs / 1_000n) / 1_000,
                id: stat.ino === 0n ? null : `${stat.dev}:${stat.ino}`,
            }
        } catch (error) {
            if (errorCode(error) === 'ENOENT') return null
            throw error
        }
    },
    async entries(directory) {
        return (await readdir(directory, { withFileTypes: true })).map(entry => ({
            name: entry.name, type: entry.isDirectory() ? 'folder' : entry.isFile() ? 'file' : 'other',
        }))
    },
    async mkdir(directory) {
        try { await mkdir(directory) } catch (error) { if (errorCode(error) !== 'EEXIST') throw error }
    },
    async move(source, destination) {
        // A hard link claims the destination atomically without replacing a file.
        // If unlink fails the two names remain recoverable from the journal.
        const before = await localFileSystem.info(source)
        if (before?.type !== 'file') throw new Error('SOURCE_CHANGED')
        let copied = false
        try {
            await link(source, destination)
        } catch (error) {
            if (!['EXDEV', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EMLINK', 'ENOSYS'].includes(String(errorCode(error)))) throw error
            // Some workspace mounts lack hard links or span filesystems.
            await copyFile(source, destination, constants.COPYFILE_EXCL)
            const modified = before.modified / 1000
            await utimes(destination, modified, modified)
            const file = await open(destination, 'r+')
            try { await file.sync() } finally { await file.close() }
            copied = true
        }
        const [from, to] = await Promise.all([localFileSystem.info(source), localFileSystem.info(destination)])
        if (!from || to?.type !== 'file' || to.size !== before.size || !sameFile(from, {
            size: before.size, modified: before.modified, fileId: before.id,
        }) || (!copied && from.id !== null && from.id !== to.id)) throw new Error('SOURCE_CHANGED')
        await unlink(source)
    },
    remove: unlink,
    removeFolder: rmdir,
    async renameFolder(source, destination) {
        const run = promisify(execFile)
        if (process.platform === 'win32') {
            const executable = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
            const script = '[System.IO.Directory]::Move($env:EPISORT_FOLDER_SOURCE,$env:EPISORT_FOLDER_DESTINATION)'
            await run(executable, ['-NoProfile', '-NonInteractive', '-Command', script], {
                windowsHide: true, env: { ...process.env, EPISORT_FOLDER_SOURCE: source, EPISORT_FOLDER_DESTINATION: destination },
            })
        } else {
            await run('/usr/bin/mv', ['-T', '--no-clobber', '--', source, destination])
        }
        if (await localFileSystem.info(source)) throw new Error('FILE_CONFLICT')
    },
    async readSample(file, offset, length) {
        const handle = await open(file, 'r')
        try {
            const buffer = Buffer.alloc(length)
            let read = 0
            while (read < length) {
                const result = await handle.read(buffer, read, length - read, offset + read)
                if (!result.bytesRead) break
                read += result.bytesRead
            }
            return buffer.subarray(0, read)
        } finally { await handle.close() }
    },
    async space(directory) {
        const stat = await statfs(directory)
        return { total: stat.blocks * stat.bsize, available: stat.bavail * stat.bsize }
    },
    close() {},
}

export function parts(relative: string): string[] {
    if (relative === '') return []
    const segments = relative.split('/')
    if (!segments.every(safeName)) throw new Error('UNSAFE_PATH')
    return segments
}

export class Workspace {
    private readonly paths: typeof path.posix

    private constructor(readonly root: string, readonly fs: FileSystem, readonly scope: string, remote: boolean) {
        this.paths = remote ? path.posix : path
    }

    static async open(root: string, fs: FileSystem, scope = 'local', remote = false): Promise<Workspace> {
        const resolved = await fs.real(root)
        if ((await fs.info(resolved))?.type !== 'folder') throw new Error('WORKSPACE_UNAVAILABLE')
        return new Workspace(resolved, fs, JSON.stringify([scope, resolved]), remote)
    }

    absolute(relative: string): string {
        const segments = parts(relative)
        if (this.paths !== path.posix && process.platform === 'win32' && segments.some(segment =>
            /[. ]$/u.test(segment) || /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/iu.test(segment)
            || /[<>"|?*]/u.test(segment))) throw new Error('UNSAFE_PATH')
        const resolved = this.paths.join(this.root, ...segments)
        const check = this.paths.relative(this.root, resolved)
        if (check === '..' || check.startsWith('..' + this.paths.sep) || this.paths.isAbsolute(check)) throw new Error('UNSAFE_PATH')
        return resolved
    }

    async inspect(relative: string): Promise<FileInfo | null> {
        this.absolute(relative)
        const segments = parts(relative)
        let current = this.root
        const root = await this.fs.info(current)
        if (root?.type !== 'folder' || this.paths.relative(this.root, await this.fs.real(current)) !== '') throw new Error('UNSAFE_PATH')
        let info: FileInfo | null = root
        for (const [index, segment] of segments.entries()) {
            current = this.paths.join(current, segment)
            info = await this.fs.info(current)
            if (!info) return null
            if (info.type === 'other' || (index < segments.length - 1 && info.type !== 'folder')) throw new Error('UNSAFE_PATH')
        }
        if (this.paths.relative(current, await this.fs.real(current)) !== '') throw new Error('UNSAFE_PATH')
        return info
    }

    async list(relative: string): Promise<Entry[]> {
        if ((await this.inspect(relative))?.type !== 'folder') throw new Error('FOLDER_UNAVAILABLE')
        return (await this.fs.entries(this.absolute(relative))).filter(entry => safeName(entry.name))
    }

    async directories(relative: string): Promise<DirectoryEntry[]> {
        return (await this.list(relative)).filter(entry => entry.type === 'folder')
            .map(entry => ({ name: entry.name, path: joinRelative(relative, entry.name) }))
            .sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }))
    }

    async courseOfMove(operation: Operation): Promise<'pending' | 'done' | 'ambiguous'> {
        if (operation.action === 'remove-folder' || operation.action === 'rename-folder') {
            const source = await this.inspect(operation.source)
            const destination = operation.destination ? await this.inspect(operation.destination) : null
            if (source?.type === 'folder' && !destination) return 'pending'
            if (!source && (operation.action === 'remove-folder' || destination?.type === 'folder')) return 'done'
            return 'ambiguous'
        }
        if (operation.action === 'trash' || operation.action === 'delete') {
            const info = await this.inspect(operation.source)
            return info ? await this.matches(operation.source, info, operation) ? 'pending' : 'ambiguous' : 'done'
        }
        const [source, destination] = await Promise.all([this.inspect(operation.source), this.inspect(operation.destination)])
        if (!destination && await this.matches(operation.source, source, operation)) return 'pending'
        if (!source && await this.matches(operation.destination, destination, operation)) return 'done'
        return 'ambiguous'
    }

    private async matches(relative: string, info: FileInfo | null, operation: Operation): Promise<boolean> {
        if (!operation.fingerprint) return sameFile(info, operation)
        return info?.type === 'file' && info.size === operation.size && await this.fingerprint(relative, info.size) === operation.fingerprint
    }

    async fingerprint(relative: string, size: number): Promise<string> {
        if (!this.fs.readSample) throw new Error('FINGERPRINT_UNAVAILABLE')
        if ((await this.inspect(relative))?.type !== 'file') throw new Error('SOURCE_CHANGED')
        const sample = 64 * 1024
        const integer = (number: number) => {
            const bytes = Buffer.alloc(8)
            bytes.writeBigInt64BE(BigInt(number))
            return bytes
        }
        const hash = createHash('sha256').update(integer(size))
        const offsets = new Set([0, ...size > sample ? [Math.floor((size - sample) / 2), size - sample] : []])
        for (const offset of offsets) {
            const length = Math.min(sample, size - offset)
            const lengthBytes = Buffer.alloc(4)
            lengthBytes.writeInt32BE(length)
            const bytes = await this.fs.readSample(this.absolute(relative), offset, length)
            if (bytes.length !== length) throw new Error('SOURCE_CHANGED')
            hash.update(integer(offset)).update(lengthBytes).update(bytes)
        }
        return hash.digest('hex')
    }

    async apply(operation: Operation, trash?: (file: string) => Promise<void>): Promise<FileInfo | null> {
        if (operation.source === operation.destination || await this.courseOfMove(operation) !== 'pending') throw new Error('FILE_CONFLICT')
        if ((operation.action === 'trash' || operation.action === 'delete')
            && (!operation.competingPath || (await this.inspect(operation.competingPath))?.type !== 'file')) throw new Error('FILE_CONFLICT')
        if (operation.action === 'trash') {
            if (!trash || this.fs !== localFileSystem) throw new Error('OPERATION_FAILED')
            await trash(this.absolute(operation.source))
            return null
        }
        if (operation.action === 'delete') {
            if (!this.fs.remove) throw new Error('OPERATION_FAILED')
            await this.fs.remove(this.absolute(operation.source))
            return null
        }
        if (operation.action === 'remove-folder' || operation.action === 'rename-folder') {
            if (!operation.source) throw new Error('UNSAFE_PATH')
            const contents = await this.folderContents(operation.source)
            if (JSON.stringify(contents) !== JSON.stringify(operation.children ?? [])) throw new Error('FOLDER_CONTENTS_CHANGED')
            if (operation.action === 'remove-folder') {
                if (!this.fs.removeFolder) throw new Error('OPERATION_FAILED')
                await this.fs.removeFolder(this.absolute(operation.source))
            } else {
                if (!this.fs.renameFolder) throw new Error('OPERATION_FAILED')
                await this.fs.renameFolder(this.absolute(operation.source), this.absolute(operation.destination))
            }
            return null
        }
        const parents = parts(operation.destination).slice(0, -1)
        let current = ''
        for (const name of parents) {
            current = joinRelative(current, name)
            if (!await this.inspect(current)) await this.fs.mkdir(this.absolute(current))
            if ((await this.inspect(current))?.type !== 'folder') throw new Error('UNSAFE_PATH')
        }
        if (await this.courseOfMove(operation) !== 'pending') throw new Error('FILE_CONFLICT')
        await this.fs.move(this.absolute(operation.source), this.absolute(operation.destination))
        const moved = await this.inspect(operation.destination)
        if (moved?.type !== 'file' || moved.size !== operation.size) throw new Error('FILE_CONFLICT')
        return moved
    }

    async checkPlan(operations: Operation[]): Promise<void> {
        const vacated = new Set<string>()
        const occupied = new Set<string>()
        for (const operation of operations) {
            const { source, destination, action } = operation
            if (action === 'remove-folder' || action === 'rename-folder') {
                if (!source || (await this.inspect(source))?.type !== 'folder'
                    || (destination && await this.inspect(destination))) throw new Error('FILE_CONFLICT')
                continue
            }
            if (source === destination || vacated.has(source) || occupied.has(source)
                || !await this.matches(source, await this.inspect(source), operation)) throw new Error('FILE_CONFLICT')
            vacated.add(source)
            if (action === 'trash' || action === 'delete') continue
            if (occupied.has(destination) || (!vacated.has(destination) && await this.inspect(destination))) throw new Error('FILE_CONFLICT')
            occupied.add(destination)
        }
    }

    async folderContents(relative: string, removed = new Set<string>()): Promise<string[]> {
        const pending = ['']
        const contents: string[] = []
        while (pending.length) {
            const suffix = pending.pop()!
            const directory = suffix ? joinRelative(relative, suffix) : relative
            if ((await this.inspect(directory))?.type !== 'folder') throw new Error('FOLDER_UNAVAILABLE')
            const entries = await this.fs.entries(this.absolute(directory))
            for (const entry of entries) {
                if (entry.name === '.' || entry.name === '..') continue
                if (!safeName(entry.name)) throw new Error('UNSAFE_PATH')
                const child = joinRelative(suffix, entry.name)
                if (removed.has(joinRelative(relative, child))) continue
                if (entry.type === 'other') throw new Error('UNSAFE_PATH')
                contents.push(child)
                if (entry.type === 'folder') pending.push(child)
            }
        }
        return contents.sort()
    }
}

export function joinRelative(parent: string, name: string): string {
    return parent ? parent + '/' + name : name
}

export function sameFile(info: FileInfo | null, operation: Pick<Operation, 'size' | 'modified' | 'fileId'>): boolean {
    return info?.type === 'file' && info.size === operation.size && info.modified === operation.modified
        && (operation.fileId === null || info.id === operation.fileId)
}

export async function syncFile(file: string, contents: string): Promise<void> {
    const handle = await open(file, 'wx', 0o600)
    try { await handle.writeFile(contents, 'utf8'); await handle.sync() } finally { await handle.close() }
}
