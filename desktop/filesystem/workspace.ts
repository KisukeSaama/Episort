import { access, copyFile, lstat, readdir, realpath, mkdir, link, rename, unlink, statfs, open, rmdir, utimes } from 'node:fs/promises'
import { constants } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'
import type { AnalysisItemRef, DirectoryEntry, Operation, RunBlock } from '../shared/model.ts'
import { safeName } from '../shared/launch.ts'
import { networkPath } from './folder-path.ts'

export interface Entry {
    name: string
    type: 'folder' | 'file' | 'other'
    /** Present when the listing already carries the entry's attributes (SFTP readdir), so no separate lookup is needed. */
    info?: FileInfo
}

export interface FileInfo {
    type: Entry['type']
    size: number
    modified: number
    id: string | null
}

/** A file open for reading. Reads may overlap; one shorter than asked means the file ended. */
export interface OpenFile {
    read(offset: number, length: number): Promise<Buffer>
    close(): Promise<void>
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
    /** SFTP only: opens a file to stream it to the system player. */
    open?(path: string): Promise<OpenFile>
    space(path: string): Promise<{ total: number; available: number } | null>
    /** Local only: whether a folder accepts new entries. Absent: assumed writable (SFTP answers on the first write). */
    writable?(path: string): Promise<boolean>
    /** Local only: whether a resolved folder lies on a network share (no recycle bin, no reliable hard links). */
    network?(path: string): Promise<boolean>
    close(): void
    /** SFTP only: the server key seen on connect, and whether it was trusted for the first time just now. */
    hostKey?: { fingerprint: string; firstUse: boolean }
}

/** The FILE_CONFLICT a whole-plan check throws, naming the step by its workspace-relative source. */
function planConflict(source: string, reason: RunBlock['reason']): Error & { blocked: RunBlock } {
    return Object.assign(new Error('FILE_CONFLICT'), { blocked: { source, reason } })
}

/** The step a whole-plan check refused, when `error` comes from checkPlan. */
export function blockedStep(error: unknown): RunBlock | null {
    const blocked = error instanceof Error && 'blocked' in error ? error.blocked as Partial<RunBlock> | null : null
    return blocked && typeof blocked.source === 'string' && typeof blocked.reason === 'string' ? { source: blocked.source, reason: blocked.reason } : null
}

export function errorCode(error: unknown): string | number | undefined {
    return error && typeof error === 'object' && 'code' in error
        && (typeof error.code === 'string' || typeof error.code === 'number') ? error.code : undefined
}

/**
 * One PowerShell process that moves folders with [System.IO.Directory]::Move, which fails instead of replacing an
 * existing entry. It starts on first use and ends after a few idle seconds, so a plan's renames share one start.
 * Paths travel base64 encoded, one request per line; answers come back in order.
 */
class WindowsFolderMover {
    private child: ChildProcessWithoutNullStreams | null = null
    private waiting: { resolve: () => void; reject: (error: Error) => void }[] = []
    private output = ''
    private idle: ReturnType<typeof setTimeout> | null = null
    private static readonly script = [
        '$utf8 = New-Object System.Text.UTF8Encoding $false',
        'while ($true) {',
        '  $line = [Console]::In.ReadLine()',
        '  if ($null -eq $line) { break }',
        '  $parts = $line.Split(" ")',
        '  try {',
        '    [System.IO.Directory]::Move($utf8.GetString([Convert]::FromBase64String($parts[0])), $utf8.GetString([Convert]::FromBase64String($parts[1])))',
        '    [Console]::Out.WriteLine("ok")',
        '  } catch {',
        '    $failure = $_.Exception',
        '    while ($failure.InnerException) { $failure = $failure.InnerException }',
        '    [Console]::Out.WriteLine("error " + $failure.GetType().Name + " " + ("{0:X8}" -f $failure.HResult))',
        '  }',
        '  [Console]::Out.Flush()',
        '}',
    ].join('\n')

    move(source: string, destination: string): Promise<void> {
        const child = this.child ?? this.start()
        if (this.idle) clearTimeout(this.idle)
        this.idle = null
        if (!this.waiting.length) this.hold(true)
        // The long-path form (\\?\C:\... or \\?\UNC\server\share\...) lets a folder deeper than 260 characters move too.
        const encode = (value: string) => Buffer.from(path.win32.toNamespacedPath(value), 'utf8').toString('base64')
        return new Promise<void>((resolve, reject) => {
            this.waiting.push({ resolve, reject })
            child.stdin.write(encode(source) + ' ' + encode(destination) + '\n')
        })
    }

    private start(): ChildProcessWithoutNullStreams {
        const executable = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
        const command = Buffer.from(WindowsFolderMover.script, 'utf16le').toString('base64')
        const child = spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', command], {
            windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
        })
        this.child = child
        this.output = ''
        child.stdout.setEncoding('utf8')
        child.stdout.on('data', (chunk: string) => {
            this.output += chunk
            let end: number
            while ((end = this.output.indexOf('\n')) >= 0) {
                const answer = this.output.slice(0, end).trim()
                this.output = this.output.slice(end + 1)
                if (answer) this.answer(answer)
            }
        })
        child.stderr.resume()
        const stopped = () => {
            if (this.child !== child) return
            this.child = null
            for (const request of this.waiting.splice(0)) request.reject(new Error('OPERATION_FAILED'))
            this.hold(false)
        }
        child.on('error', stopped)
        child.on('exit', stopped)
        child.stdin.on('error', () => {})
        return child
    }

    private answer(answer: string): void {
        const request = this.waiting.shift()
        if (!request) return
        if (answer === 'ok') request.resolve()
        else request.reject(folderMoveError(answer))
        if (!this.waiting.length) {
            this.hold(false)
            this.idle = setTimeout(() => {
                this.idle = null
                if (this.waiting.length) return
                // Detach first: a move asked for from now on starts a new helper instead of writing to this ending one.
                const child = this.child
                this.child = null
                child?.stdin.end()
            }, 3000)
            this.idle.unref()
        }
    }

    /** Keeps the app's event loop alive only while a move is in flight. */
    private hold(busy: boolean): void {
        const child = this.child
        if (!child) return
        for (const stream of [child.stdout, child.stderr, child.stdin] as unknown as { ref?(): void; unref?(): void }[]) {
            if (busy) stream.ref?.()
            else stream.unref?.()
        }
        if (busy) child.ref()
        else child.unref()
    }
}

const windowsFolderMover = new WindowsFolderMover()

/** statfs types of network filesystems on Linux: SMB, CIFS, SMB2, NFS, NCP, 9p. */
const networkFilesystems = new Set([0x517b, 0xff534d42, 0xfe534d42, 0x6969, 0x564c, 0x01021997])

/** The hard link call, replaceable by tests to stand for a volume without hard links. */
export const hardLinks = { create: link }

/** Errors of a hard link the volume does not support (FAT, some SMB servers): the move copies instead. */
const noHardLinks = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EMLINK', 'ENOSYS', 'EINVAL', 'EISDIR'])

/**
 * Runs `step` again while another program holds the file (Plex or an antivirus reading it over the share), a few
 * times with a short wait, before reporting FILE_IN_USE.
 */
export async function whileInUse<T>(step: () => Promise<T>, waits: readonly number[] = [250, 750, 1500]): Promise<T> {
    for (let attempt = 0; ; attempt++) {
        try { return await step() } catch (error) {
            if (errorCode(error) !== 'EBUSY' || attempt >= waits.length) throw error
            await new Promise(resolve => setTimeout(resolve, waits[attempt]))
        }
    }
}

/** Files up to this size are compared whole after a copy; larger ones by size, date and sampled blocks. */
const wholeCompareLimit = 16 * 1024 * 1024

/** Hash of a copy check: the whole file when small, else its size and blocks at the start, middle and end. */
export async function contentHash(file: string, size: number): Promise<string> {
    const handle = await open(file, 'r')
    try {
        const hash = createHash('sha256').update(String(size))
        const block = 1024 * 1024
        const ranges = size <= wholeCompareLimit ? [[0, size]] : [[0, block], [Math.floor((size - block) / 2), block], [size - block, block]]
        for (const [start, length] of ranges as [number, number][]) {
            const buffer = Buffer.alloc(Math.min(block, length))
            for (let done = 0; done < length;) {
                const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, length - done), start + done)
                if (!bytesRead) throw new Error('SOURCE_CHANGED')
                hash.update(buffer.subarray(0, bytesRead))
                done += bytesRead
            }
        }
        return hash.digest('hex')
    } finally { await handle.close() }
}

/** The name a copy is written under until it is complete and checked: a stopped copy never takes the real name. */
export function partialName(destination: string): string {
    return path.join(path.dirname(destination), '.' + path.basename(destination) + '.episort-partial')
}

/**
 * Moves a file to a volume without hard links: copies it under a partial name in the destination folder, checks the
 * copy (size, date and content), gives it its name without replacing anything, then removes the source. A copy left by
 * a stopped run is only ever a partial file, which the next attempt replaces; the source stays until the end.
 */
async function copyCheckDelete(source: string, destination: string, before: FileInfo): Promise<void> {
    const partial = partialName(destination)
    const stale = await localFileSystem.info(partial)
    if (stale?.type === 'file') await unlink(partial)
    else if (stale) throw new Error('FILE_CONFLICT')
    try {
        await copyFile(source, partial, constants.COPYFILE_EXCL)
        const modified = before.modified / 1000
        await utimes(partial, modified, modified)
        const file = await open(partial, 'r+')
        try { await file.sync() } finally { await file.close() }
        const copy = await localFileSystem.info(partial)
        if (copy?.type !== 'file' || copy.size !== before.size || await contentHash(partial, copy.size) !== await contentHash(source, before.size)) {
            throw new Error('SOURCE_CHANGED')
        }
        if (await localFileSystem.info(destination)) throw new Error('FILE_CONFLICT')
        // The final name never replaces an entry that appeared meanwhile (Directory.Move or mv --no-clobber).
        await localFileSystem.renameFolder!(partial, destination)
    } catch (error) {
        await unlink(partial).catch(() => {})
        throw error
    }
}

/** The error for a failed answer of the folder mover: `error <exception type> <HRESULT in hex>`. */
export function folderMoveError(answer: string): Error {
    const [, type = '', hresult = ''] = answer.split(' ')
    // ERROR_SHARING_VIOLATION and ERROR_LOCK_VIOLATION: a program holds a file inside the folder.
    if (/^8007002[01]$/iu.test(hresult)) return new Error('FILE_IN_USE')
    if (/UnauthorizedAccess/u.test(type)) return new Error('PERMISSION_DENIED')
    if (/PathTooLong/u.test(type)) return new Error('PATH_TOO_LONG')
    // Typically the destination exists; the caller reports a failed folder step.
    return new Error('Folder move refused')
}

/**
 * macOS has no GNU `mv -T`. A folder moves with rename(2), which replaces only an empty folder and refuses a file or a
 * folder with content. A file moves with BSD `mv -n`, which never replaces; it exits 0 when it declined, which the
 * caller catches because the source is still there.
 */
async function macRenameNoReplace(source: string, destination: string): Promise<void> {
    const [from, to] = await Promise.all([localFileSystem.info(source), localFileSystem.info(destination)])
    // A case-only rename names the same entry twice: rename(2) changes the spelling and replaces nothing.
    const sameEntry = to !== null && from?.id !== null && from?.id === to.id
    if (to && !sameEntry) throw new Error('FILE_CONFLICT')
    if (from?.type === 'folder' || sameEntry) await rename(source, destination)
    else await promisify(execFile)('/bin/mv', ['-n', '--', source, destination])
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
            await whileInUse(() => hardLinks.create(source, destination))
        } catch (error) {
            // Another volume or share: refused rather than copied, so a move is never half done across two disks.
            if (errorCode(error) === 'EXDEV') throw new Error('CROSS_VOLUME')
            if (!noHardLinks.has(String(errorCode(error))) || await localFileSystem.info(destination)) throw error
            // Some mounts (FAT, some network shares) lack hard links: copy within the volume, check, then remove.
            await whileInUse(() => copyCheckDelete(source, destination, before))
            copied = true
        }
        const [from, to] = await Promise.all([localFileSystem.info(source), localFileSystem.info(destination)])
        if (!from || to?.type !== 'file' || to.size !== before.size || !sameFile(from, {
            size: before.size, modified: before.modified, fileId: before.id,
        }) || (!copied && from.id !== null && from.id !== to.id)) throw new Error('SOURCE_CHANGED')
        await whileInUse(() => unlink(source))
    },
    remove: file => whileInUse(() => unlink(file)),
    removeFolder: rmdir,
    async renameFolder(source, destination) {
        // Node's rename replaces an existing file on Windows, so folders move through Directory.Move, which never replaces.
        if (process.platform === 'win32') await windowsFolderMover.move(source, destination)
        else if (process.platform === 'darwin') await macRenameNoReplace(source, destination)
        else await promisify(execFile)('/usr/bin/mv', ['-T', '--no-clobber', '--', source, destination])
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
    async writable(directory) {
        try { await access(directory, constants.W_OK); return true } catch { return false }
    },
    async network(directory) {
        // `directory` is resolved: a mapped drive letter already reads as its UNC path (realpath asks Windows for the final path).
        if (process.platform === 'win32') return networkPath(directory)
        if (process.platform !== 'linux') return false
        return networkFilesystems.has((await statfs(directory).catch(() => null))?.type ?? -1)
    },
    close() {},
}

export function parts(relative: string): string[] {
    if (relative === '') return []
    const segments = relative.split('/')
    if (!segments.every(safeName)) throw new Error('UNSAFE_PATH')
    return segments
}

const codePattern = /^[A-Z][A-Z\d_]+$/u
const reservedWindowsName = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/iu

/**
 * What Windows and POSIX report when a network share stops answering: ERROR_NETNAME_DELETED (64) surfaces as
 * ECONNRESET, ERROR_SEM_TIMEOUT as ETIMEDOUT, an unreachable host or network as EHOSTUNREACH, ENETUNREACH...
 */
const shareLost = new Set(['ECONNRESET', 'ECONNABORTED', 'ECONNREFUSED', 'ENETUNREACH', 'ENETDOWN', 'ENETRESET', 'EHOSTUNREACH', 'EHOSTDOWN', 'ETIMEDOUT', 'ENOTCONN', 'ESHUTDOWN'])

/**
 * Turns a filesystem or SFTP failure into a stable code without paths or other technical details. `network`: the
 * path is on a network share, where Windows also reports a share gone away as UNKNOWN (errno -4094, for instance
 * ERROR_BAD_NET_NAME or ERROR_UNEXP_NET_ERR).
 */
export function translateError(error: unknown, notFound = 'FOLDER_UNAVAILABLE', network = false): Error {
    if (error instanceof Error && error.name === 'AbortError') return error
    if (error instanceof Error && codePattern.test(error.message)) return error
    const code = errorCode(error)
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 2) return new Error(notFound)
    if (code === 'EACCES' || code === 'EPERM' || code === 3) return new Error('PERMISSION_DENIED')
    if (code === 'ENOSPC' || code === 'EDQUOT') return new Error('DISK_FULL')
    if (code === 'EBUSY') return new Error('FILE_IN_USE')
    if (network && (shareLost.has(String(code)) || code === 'UNKNOWN' || code === 'EIO')) return new Error('SHARE_DISCONNECTED')
    if (code === 'ENAMETOOLONG') return new Error('PATH_TOO_LONG')
    if (code === 'EROFS') return new Error('READ_ONLY')
    return new Error('OPERATION_FAILED')
}

/** Whether one path segment can be used safely on this kind of filesystem. */
export function usableName(name: string, remote: boolean): boolean {
    if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\u0000')) return false
    if (remote) return true
    if (/[\\:\u0000-\u001f]/u.test(name)) return false
    return process.platform !== 'win32' || !(/[. ]$/u.test(name) || reservedWindowsName.test(name) || /[<>"|?*]/u.test(name))
}

const caseKey = (value: string) => value.normalize('NFC').toLowerCase()

function parentOf(relative: string): string {
    const separator = relative.lastIndexOf('/')
    return separator < 0 ? '' : relative.slice(0, separator)
}

function sameFileId(first: FileInfo | null, second: FileInfo | null): boolean {
    return first?.type === 'file' && second?.type === 'file' && first.id !== null && first.id === second.id
}

export type MoveCourse = 'pending' | 'done' | 'ambiguous' | 'linked'

interface Listing {
    entries: Entry[]
    byName: Map<string, Entry>
    /** Case keys of every name, to tell when a case-insensitive lookup could find a variant. */
    folded: Set<string>
}

interface Memory {
    inspected: Map<string, Promise<FileInfo | null>>
    listings: Map<string, Promise<Listing>>
}

/**
 * What an analysis may touch, relative to the workspace root: the destination folder (`library`) and the selected
 * items. Without bounds a workspace may touch anything below its root (runs recorded before selections existed).
 */
export interface Bounds {
    library: string
    items: readonly { path: string; folder: boolean }[]
}

const insideRelative = (parent: string, child: string) => parent === '' || child === parent || child.startsWith(parent + '/')

/** Failures that, on a network share, may only mean the share stopped answering. */
const unclearOnShare = new Set(['SOURCE_CHANGED', 'OPERATION_FAILED', 'FOLDER_UNAVAILABLE', 'WORKSPACE_UNAVAILABLE', 'DESTINATION_UNAVAILABLE', 'FILE_CONFLICT'])

export class Workspace {
    private readonly paths: typeof path.posix

    private constructor(
        readonly root: string, readonly fs: FileSystem, readonly scope: string, readonly remote: boolean,
        private readonly memory: Memory | null = null, readonly bounds: Bounds | null = null,
        /** The folder lies on a network share reached locally (UNC path or mapped drive): no recycle bin there. */
        readonly network = false,
    ) {
        this.paths = remote ? path.posix : path
    }

    /**
     * A read-only view that remembers each folder it verified and each listing it read, for one scan or one plan.
     * Changes always go through a plain workspace, which checks everything again right before acting.
     */
    snapshot(): Workspace {
        return new Workspace(this.root, this.fs, this.scope, this.remote, { inspected: new Map(), listings: new Map() }, this.bounds, this.network)
    }

    /** The same folder limited to a destination and selected items (relative paths, already checked). */
    withBounds(bounds: Bounds | null): Workspace {
        if (bounds) {
            this.segments(bounds.library)
            for (const item of bounds.items) this.segments(item.path)
        }
        return new Workspace(this.root, this.fs, this.scope, this.remote, null, bounds && { library: bounds.library, items: bounds.items.map(item => ({ ...item })) }, this.network)
    }

    /** The absolute destination and items, as a run records them; null without bounds. */
    recordedBounds(): { destination: string; sources: AnalysisItemRef[] } | null {
        const bounds = this.bounds
        if (!bounds) return null
        return {
            destination: this.absolute(bounds.library),
            sources: bounds.items.map(item => ({ path: this.absolute(item.path), kind: item.folder ? 'folder' : 'file' })),
        }
    }

    /** The destination folder, relative to the root: where plans file the library. */
    get library(): string { return this.bounds?.library ?? '' }

    private inside(parent: string, child: string): boolean {
        return insideRelative(this.pathKey(parent), this.pathKey(child))
    }

    /** Whether `relative` lies in the destination folder or in a selected item. */
    within(relative: string): boolean {
        const bounds = this.bounds
        if (!bounds) return true
        return this.inside(bounds.library, relative) || bounds.items.some(item => item.folder ? this.inside(item.path, relative)
            : this.pathKey(item.path) === this.pathKey(relative))
    }

    /** The destination folder or a folder above it: never removed nor renamed. */
    holdsLibrary(relative: string): boolean {
        return this.inside(relative, this.library)
    }

    /** Whether a missing folder may be created: strictly inside the destination, or a selected folder or a folder inside one. */
    mayCreate(relative: string): boolean {
        const bounds = this.bounds
        if (!bounds) return relative !== ''
        if (this.holdsLibrary(relative)) return false
        return this.inside(bounds.library, relative) || bounds.items.some(item => item.folder && this.inside(item.path, relative))
    }

    /** Whether a folder cleanup step (or its undo) stays inside the selection and leaves the destination alone. */
    folderStepAllowed(operation: Pick<Operation, 'action' | 'source' | 'destination'>): boolean {
        const bounds = this.bounds
        if (!bounds) return true
        const inFolderItem = (relative: string) => bounds.items.some(item => item.folder && this.inside(item.path, relative))
        if (operation.action === 'remove-folder') {
            return !this.holdsLibrary(operation.source) && (inFolderItem(operation.source) || this.inside(bounds.library, operation.source))
        }
        if (operation.action !== 'rename-folder' || !operation.source || !operation.destination) return false
        if (this.holdsLibrary(operation.source) || this.holdsLibrary(operation.destination)) return false
        // The sorted-folder rename only puts "[TRI]" before the name of a selected folder (or a folder inside one), and back.
        const sorted = (plain: string, marked: string) => inFolderItem(plain)
            && marked === joinRelative(parentOf(plain), '[TRI]' + plain.split('/').at(-1))
        return sorted(operation.source, operation.destination) || sorted(operation.destination, operation.source)
    }

    /** Refuses a step that would touch anything outside the destination and the selected items. */
    checkBounds(operation: Operation): void {
        if (!this.bounds) return
        const action = operation.action
        const allowed = action === 'remove-folder' || action === 'rename-folder' ? this.folderStepAllowed(operation)
            : action === 'trash' || action === 'delete' ? this.within(operation.source) && !this.holdsLibrary(operation.source)
            : this.within(operation.source) && this.within(operation.destination) && !this.holdsLibrary(operation.destination)
        if (!allowed) throw new Error('OUTSIDE_SELECTION')
    }

    static async open(root: string, fs: FileSystem, scope = 'local', remote = false): Promise<Workspace> {
        let resolved: string
        let network = false
        try {
            resolved = await fs.real(root)
            if ((await fs.info(resolved))?.type !== 'folder') throw new Error('WORKSPACE_UNAVAILABLE')
            network = !remote && !!await fs.network?.(resolved).catch(() => false)
        } catch (error) { throw translateError(error, 'WORKSPACE_UNAVAILABLE', !remote && networkPath(root)) }
        return new Workspace(resolved, fs, JSON.stringify([scope, resolved]), remote, null, null, network)
    }

    /** A filesystem failure as a stable code; on a network share, a share that stopped answering is SHARE_DISCONNECTED. */
    private fail(error: unknown, notFound?: string): Error {
        return translateError(error, notFound, this.network)
    }

    /** Local Windows and macOS volumes treat names that differ only by case as the same entry. */
    get caseInsensitive(): boolean {
        return !this.remote && (process.platform === 'win32' || process.platform === 'darwin')
    }

    /** Comparison key for a relative path on this filesystem. */
    pathKey(relative: string): string {
        return this.caseInsensitive ? caseKey(relative) : relative
    }

    usable(name: string): boolean {
        return usableName(name, this.remote)
    }

    segments(relative: string): string[] {
        if (relative === '') return []
        const segments = relative.split('/')
        if (!segments.every(segment => this.usable(segment))) throw new Error('UNSAFE_PATH')
        return segments
    }

    absolute(relative: string): string {
        const segments = this.segments(relative)
        const resolved = this.paths.join(this.root, ...segments)
        const check = this.paths.relative(this.root, resolved)
        if (check === '..' || check.startsWith('..' + this.paths.sep) || this.paths.isAbsolute(check)) throw new Error('UNSAFE_PATH')
        return resolved
    }

    async inspect(relative: string): Promise<FileInfo | null> {
        const segments = this.segments(relative)
        this.absolute(relative)
        if (!this.memory) return this.inspectOnDisk(segments)
        let known = this.memory.inspected.get(relative)
        if (!known) {
            known = segments.length ? this.inspectInFolder(relative, segments) : this.inspectOnDisk(segments)
            this.memory.inspected.set(relative, known)
        }
        return known
    }

    /** Snapshot lookup: the parent folder is verified once, then the entry is found in the parent's listing. */
    private async inspectInFolder(relative: string, segments: string[]): Promise<FileInfo | null> {
        const parent = segments.slice(0, -1).join('/')
        const folder = await this.inspect(parent)
        if (!folder) return null
        if (folder.type !== 'folder') throw new Error('UNSAFE_PATH')
        const name = segments.at(-1)!
        const absolute = this.absolute(relative)
        const listing = await this.remembered(parent).catch(() => null)
        try {
            let info: FileInfo | null
            const listed = listing?.byName.get(name)
            if (listed) {
                if (listed.type === 'other') throw new Error('UNSAFE_PATH')
                info = listed.info ?? await this.fs.info(absolute)
                // A file listed under this exact name in a verified folder is that folder's own entry, not a link.
                if (info?.type === 'file') return info
            } else if (listing && !(this.caseInsensitive && listing.folded.has(caseKey(name)))) {
                return null
            } else info = await this.fs.info(absolute)
            if (!info) return null
            if (info.type === 'other') throw new Error('UNSAFE_PATH')
            if (!this.isOwnPath(absolute, await this.fs.real(absolute))) throw new Error('UNSAFE_PATH')
            return info
        } catch (error) { throw this.fail(error) }
    }

    /** The raw listing of a verified folder, read once per snapshot. */
    private remembered(relative: string): Promise<Listing> {
        let known = this.memory!.listings.get(relative)
        if (!known) {
            known = this.fs.entries(this.absolute(relative)).then(entries => {
                const kept = entries.filter(entry => entry.name !== '.' && entry.name !== '..')
                return { entries: kept, byName: new Map(kept.map(entry => [entry.name, entry])), folded: new Set(kept.map(entry => caseKey(entry.name))) }
            }, (error: unknown) => { throw this.fail(error) })
            this.memory!.listings.set(relative, known)
        }
        return known
    }

    private async entriesOf(relative: string): Promise<Entry[]> {
        if (this.memory) return (await this.remembered(relative)).entries
        try { return await this.fs.entries(this.absolute(relative)) } catch (error) { throw this.fail(error) }
    }

    /**
     * Whether a path's real path is the path itself: a link anywhere on the way makes it differ, while a
     * case-insensitive disk may only spell it otherwise.
     */
    private isOwnPath(asked: string, real: string): boolean {
        return this.paths.relative(asked, real) === '' || (this.caseInsensitive && caseKey(asked) === caseKey(real))
    }

    private async inspectOnDisk(segments: string[]): Promise<FileInfo | null> {
        let current = this.root
        let info: FileInfo | null
        try {
            info = await this.fs.info(current)
            if (info?.type !== 'folder') throw new Error('WORKSPACE_UNAVAILABLE')
            if (!this.isOwnPath(this.root, await this.fs.real(current))) throw new Error('UNSAFE_PATH')
        } catch (error) { throw this.fail(error, 'WORKSPACE_UNAVAILABLE') }
        try {
            for (const [index, segment] of segments.entries()) {
                current = this.paths.join(current, segment)
                info = await this.fs.info(current)
                if (!info) return null
                if (info.type === 'other' || (index < segments.length - 1 && info.type !== 'folder')) throw new Error('UNSAFE_PATH')
            }
            if (!this.isOwnPath(current, await this.fs.real(current))) throw new Error('UNSAFE_PATH')
        } catch (error) { throw this.fail(error) }
        return info
    }

    /**
     * The relative path spelled as it is on disk, or null when nothing is there.
     * Case variants of one entry all resolve to the same answer.
     */
    async canonical(relative: string): Promise<string | null> {
        if (!await this.inspect(relative)) return null
        if (!relative) return ''
        const asked = this.segments(relative)
        let real: string
        try { real = await this.fs.real(this.absolute(relative)) } catch (error) { throw this.fail(error) }
        const found = this.paths.relative(this.root, real).split(this.paths.sep)
        if (found.length !== asked.length || found.some((segment, index) => caseKey(segment) !== caseKey(asked[index]!))
            || !found.every(segment => this.usable(segment))) return relative
        return found.join('/')
    }

    /** Lists a folder, keeping entries whose names cannot be used safely apart so callers can warn about them. */
    async listing(relative: string): Promise<{ entries: Entry[]; skipped: string[] }> {
        if ((await this.inspect(relative))?.type !== 'folder') throw new Error('FOLDER_UNAVAILABLE')
        const raw = await this.entriesOf(relative)
        const entries: Entry[] = []
        const skipped: string[] = []
        for (const entry of raw) {
            if (entry.name === '.' || entry.name === '..') continue
            if (this.usable(entry.name)) entries.push(entry)
            else skipped.push(joinRelative(relative, entry.name))
        }
        return { entries, skipped }
    }

    async list(relative: string): Promise<Entry[]> {
        return (await this.listing(relative)).entries
    }

    async directories(relative: string): Promise<DirectoryEntry[]> {
        return (await this.list(relative)).filter(entry => entry.type === 'folder')
            .map(entry => ({ name: entry.name, path: joinRelative(relative, entry.name) }))
            .sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }))
    }

    /** Two spellings that differ only by case. Whether they name one entry is up to the volume (see spelledOnDisk). */
    private isCaseVariant(first: string, second: string): boolean {
        return first !== second && caseKey(first) === caseKey(second)
    }

    /**
     * Which of two case variants in one folder the folder's listing actually holds. A network share may be case
     * sensitive (Samba) or not whatever this system is, so the listing decides rather than an assumption.
     */
    private async spelledOnDisk(first: string, second: string): Promise<'first' | 'second' | 'both' | 'unknown'> {
        if (parentOf(first) !== parentOf(second)) return 'unknown'
        let names: Set<string>
        try { names = new Set((await this.fs.entries(this.absolute(parentOf(first)))).map(entry => entry.name)) } catch { return 'unknown' }
        const [a, b] = [names.has(first.split('/').at(-1)!), names.has(second.split('/').at(-1)!)]
        return a && b ? 'both' : a ? 'first' : b ? 'second' : 'unknown'
    }

    async courseOfMove(operation: Operation): Promise<MoveCourse> {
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
        if (source && destination && this.isCaseVariant(operation.source, operation.destination)) {
            // Both lookups answered: one entry seen under two spellings is a rename of its case, never two names to unlink.
            const spelled = await this.spelledOnDisk(operation.source, operation.destination)
            if (spelled === 'second') return 'done'
            if (spelled === 'first') return await this.matches(operation.source, source, operation) ? 'pending' : 'ambiguous'
            if (spelled === 'unknown' && sameFileId(source, destination)) {
                if (!this.caseInsensitive) return 'ambiguous'
                if (await this.canonical(operation.destination) === operation.destination) return 'done'
                return await this.matches(operation.source, source, operation) ? 'pending' : 'ambiguous'
            }
            // 'both': two entries, as on a case-sensitive share; they are checked like any two names below.
        }
        if (!destination && await this.matches(operation.source, source, operation)) return 'pending'
        if (!source && await this.matches(operation.destination, destination, operation)) return 'done'
        // An interruption between linking the destination and unlinking the source leaves two names for one file.
        if (sameFileId(source, destination) && await this.matches(operation.source, source, operation)) return 'linked'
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
            let bytes: Buffer
            try { bytes = await this.fs.readSample(this.absolute(relative), offset, length) } catch (error) { throw this.fail(error, 'SOURCE_CHANGED') }
            if (bytes.length !== length) throw new Error('SOURCE_CHANGED')
            hash.update(integer(offset)).update(lengthBytes).update(bytes)
        }
        return hash.digest('hex')
    }

    async apply(operation: Operation, trash?: (file: string) => Promise<void>): Promise<FileInfo | null> {
        try { return await this.applyOperation(operation, trash) } catch (error) {
            const failed = this.fail(error, 'SOURCE_CHANGED')
            // A share that went away mid-run may first answer "not found": say what really happened.
            if (this.network && unclearOnShare.has(failed.message) && !await this.reachable()) throw new Error('SHARE_DISCONNECTED')
            throw failed
        }
    }

    /** Whether the folder still answers, within a few seconds (a lost share can otherwise hold a lookup for a minute). */
    async reachable(wait = 3000): Promise<boolean> {
        return new Promise<boolean>(resolve => {
            const timer = setTimeout(() => resolve(false), wait)
            timer.unref?.()
            this.fs.info(this.root).then(info => resolve(info?.type === 'folder'), () => resolve(false)).finally(() => clearTimeout(timer))
        })
    }

    private async applyOperation(operation: Operation, trash?: (file: string) => Promise<void>): Promise<FileInfo | null> {
        if (operation.source === operation.destination) throw new Error('FILE_CONFLICT')
        this.checkBounds(operation)
        const course = await this.courseOfMove(operation)
        if (course === 'linked' && (!operation.action || operation.action === 'backup')) {
            // Finish the interrupted move: the destination already names the very same file.
            if (!this.fs.remove) throw new Error('OPERATION_FAILED')
            await this.fs.remove(this.absolute(operation.source))
            return this.moved(operation)
        }
        if (course !== 'pending') throw new Error('FILE_CONFLICT')
        if (operation.action === 'trash' || operation.action === 'delete') {
            if (!operation.competingPath) throw new Error('FILE_CONFLICT')
            const [competing, own] = await Promise.all([this.inspect(operation.competingPath), this.inspect(operation.source)])
            // Never remove a copy unless another, distinct copy is still there.
            if (competing?.type !== 'file' || sameFileId(competing, own) || this.pathKey(operation.competingPath) === this.pathKey(operation.source)) {
                throw new Error('FILE_CONFLICT')
            }
        }
        if (operation.action === 'trash') {
            // Windows has no recycle bin on a network share: the shell would delete the file for good.
            if (this.network) throw new Error('TRASH_UNAVAILABLE')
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
            if (operation.action === 'remove-folder') {
                if (contents.length) throw new Error('FOLDER_CONTENTS_CHANGED')
                if (!this.fs.removeFolder) throw new Error('OPERATION_FAILED')
                await this.fs.removeFolder(this.absolute(operation.source))
            } else {
                // New files such as desktop.ini may appear; every reviewed entry must still be there.
                const present = new Set(contents)
                if ((operation.children ?? []).some(child => !present.has(child))) throw new Error('FOLDER_CONTENTS_CHANGED')
                if (!this.fs.renameFolder) throw new Error('OPERATION_FAILED')
                await this.fs.renameFolder(this.absolute(operation.source), this.absolute(operation.destination))
            }
            return null
        }
        const parents = this.segments(operation.destination).slice(0, -1)
        let current = ''
        for (const name of parents) {
            current = joinRelative(current, name)
            const info = await this.inspect(current)
            if (!info) {
                // Only folders inside the destination or a selected folder are created; the destination itself must exist.
                if (!this.mayCreate(current)) throw new Error(this.holdsLibrary(current) ? 'DESTINATION_UNAVAILABLE' : 'OUTSIDE_SELECTION')
                await this.fs.mkdir(this.absolute(current))
            } else if (info.type === 'folder' && this.caseInsensitive && this.mayCreate(current)) {
                const onDisk = await this.canonical(current)
                if (onDisk !== null && onDisk.split('/').at(-1) !== name) await this.renameCase(onDisk, current, 'folder')
            }
            if ((await this.inspect(current))?.type !== 'folder') throw new Error('UNSAFE_PATH')
        }
        if (this.isCaseVariant(operation.source, operation.destination)) {
            const state = await this.courseOfMove(operation)
            if (state === 'done') return this.moved(operation)
            if (state !== 'pending') throw new Error('FILE_CONFLICT')
            await this.renameCase(await this.canonical(operation.source) ?? operation.source, operation.destination, 'file')
            return this.moved(operation)
        }
        if (await this.courseOfMove(operation) !== 'pending') throw new Error('FILE_CONFLICT')
        await this.fs.move(this.absolute(operation.source), this.absolute(operation.destination))
        return this.moved(operation)
    }

    private async moved(operation: Operation): Promise<FileInfo> {
        const moved = await this.inspect(operation.destination)
        if (moved?.type !== 'file' || moved.size !== operation.size) throw new Error('FILE_CONFLICT')
        return moved
    }

    /** Changes only the case of one entry's name through a unique temporary name in the same folder. */
    private async renameCase(from: string, to: string, type: 'file' | 'folder'): Promise<void> {
        const temporary = joinRelative(parentOf(to), '.episort-rename-' + randomUUID())
        const [source, middle, destination] = [this.absolute(from), this.absolute(temporary), this.absolute(to)]
        const step = type === 'file' ? (a: string, b: string) => this.fs.move(a, b) : this.fs.renameFolder?.bind(this.fs)
        if (!step) throw new Error('OPERATION_FAILED')
        await step(source, middle)
        try { await step(middle, destination) } catch (error) {
            await step(middle, source).catch(() => {})
            throw error
        }
        // The folder must now list the new spelling and not the old one, whatever the server's case rules.
        const names = new Set((await this.fs.entries(this.absolute(parentOf(to)))).map(entry => entry.name))
        const [before, after] = [from.split('/').at(-1)!, to.split('/').at(-1)!]
        if (!names.has(after) || (before !== after && names.has(before))) throw new Error('FILE_CONFLICT')
    }

    /**
     * Checks a whole plan before anything moves. It reads through a snapshot, all lookups side by side;
     * each step is verified again on disk right before it runs. A refusal is a FILE_CONFLICT error whose
     * `blocked` names the step's workspace-relative source and why (see RunBlock).
     */
    async checkPlan(operations: Operation[]): Promise<void> {
        const view = this.memory ? this : this.snapshot()
        const steps = operations.filter(({ action }) => action !== 'remove-folder' && action !== 'rename-folder')
        await view.prefetch(steps.flatMap(({ source, destination, action }) => action === 'trash' || action === 'delete' ? [source] : [source, destination]))
        // Nothing outside the destination and the selected items, folder steps included, before anything moves.
        for (const operation of operations) this.checkBounds(operation)
        const vacated = new Set<string>()
        const occupied = new Set<string>()
        for (const operation of steps) {
            const { source, destination, action } = operation
            // Folder steps are checked when they run; a failure there does not stop the media moves.
            const sourceKey = this.pathKey(source)
            if (source === destination || vacated.has(sourceKey) || occupied.has(sourceKey)) throw planConflict(source, 'FILE_CONFLICT')
            const sourceInfo = await view.inspect(source)
            if (!await view.matches(source, sourceInfo, operation)) throw planConflict(source, 'SOURCE_CHANGED')
            vacated.add(sourceKey)
            if (action === 'trash' || action === 'delete') continue
            const destinationKey = this.pathKey(destination)
            if (occupied.has(destinationKey)) throw planConflict(source, 'DUPLICATE_DESTINATION')
            if (!vacated.has(destinationKey)) {
                const existing = await view.inspect(destination)
                if (existing && !sameFileId(existing, sourceInfo)) throw planConflict(source, 'DESTINATION_FILE_EXISTS')
            }
            occupied.add(destinationKey)
        }
    }

    /** Snapshot only: looks up folders, then the paths themselves, a few at a time. Failures surface on the real lookup. */
    private async prefetch(paths: string[], limit = 16): Promise<void> {
        if (!this.memory) return
        const folder = async (relative: string) => {
            if ((await this.inspect(relative))?.type === 'folder') await this.remembered(relative)
        }
        const steps: [string[], (relative: string) => Promise<unknown>][] = [
            [[...new Set(paths.map(parentOf))], folder], [[...new Set(paths)], relative => this.inspect(relative)],
        ]
        for (const [batch, lookup] of steps) {
            let next = 0
            await Promise.all(Array.from({ length: Math.min(limit, batch.length) }, async () => {
                while (next < batch.length) await lookup(batch[next++]!).catch(() => null)
            }))
        }
    }

    async folderContents(relative: string, removed = new Set<string>()): Promise<string[]> {
        const pending = ['']
        const contents: string[] = []
        while (pending.length) {
            const suffix = pending.pop()!
            const directory = suffix ? joinRelative(relative, suffix) : relative
            if ((await this.inspect(directory))?.type !== 'folder') throw new Error('FOLDER_UNAVAILABLE')
            const entries = await this.entriesOf(directory)
            for (const entry of entries) {
                if (entry.name === '.' || entry.name === '..') continue
                if (!this.usable(entry.name)) throw new Error('UNSAFE_PATH')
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
