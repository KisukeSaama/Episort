import path from 'node:path'

/**
 * Checks a folder path the renderer sends for analysis or browsing. The renderer is untrusted, so the path must be
 * absolute and already plain: no `.` or `..` segment, no control character, and on Windows no device namespace
 * (`\\?\`, `\\.\`, `\??\`), no drive-relative form (`\folder`, `C:folder`), no alternate data stream and no segment
 * that Windows would silently trim (trailing dot or space). UNC shares (`\\server\share\...`) are accepted on purpose:
 * media often lives on a network share. The answer is the normalized path; the caller still resolves it on disk.
 */
export function localFolderPath(value: unknown, platform: NodeJS.Platform = process.platform): string {
    if (typeof value !== 'string' || !value || value.length > 4096 || /[\u0000-\u001f]/u.test(value)) throw new Error('UNSAFE_PATH')
    if (platform !== 'win32') {
        if (!value.startsWith('/') || value.split('/').some(segment => segment === '.' || segment === '..')) throw new Error('UNSAFE_PATH')
        return path.posix.normalize(value).replace(/(?<=.)\/$/u, '')
    }
    if (/^[\\/][\\/][?.][\\/]|^[\\/]\?\?[\\/]/u.test(value)) throw new Error('UNSAFE_PATH')
    const drive = /^([a-z]):[\\/]/iu.exec(value)
    const unc = /^[\\/]{2}([^\\/]+)[\\/]+([^\\/]+)/u.exec(value)
    if (!drive && !unc) throw new Error('UNSAFE_PATH')
    const rest = drive ? value.slice(3) : value.slice(2)
    const segments = rest.split(/[\\/]+/u).filter(Boolean)
    if (segments.some(segment => segment === '.' || segment === '..' || /[<>:"|?*]/u.test(segment) || /[. ]$/u.test(segment))) throw new Error('UNSAFE_PATH')
    const normalized = path.win32.normalize(value)
    return normalized.length > 3 ? normalized.replace(/\\$/u, '') : normalized
}

/**
 * Whether a resolved local path is on a Windows network share: a UNC path (`\\server\share\...`). Mapped drive
 * letters resolve to their UNC path through realpath, so they answer true once resolved. Device paths do not count.
 */
export function networkPath(value: string, platform: NodeJS.Platform = process.platform): boolean {
    return platform === 'win32' && /^[\\/]{2}[^\\/?.][^\\/]*[\\/]+[^\\/]+/u.test(value)
}

/**
 * Whether the system holding an absolute path accepts its length. Windows applications stop at 259 characters; servers
 * reached over SFTP and Linux accept 4095 bytes, macOS 1023. A single name holds 255 bytes everywhere.
 */
export function pathFits(value: string, remote: boolean, platform: NodeJS.Platform = process.platform): boolean {
    const windows = !remote && platform === 'win32'
    if (value.split(windows ? /[\\/]/u : '/').some(name => Buffer.byteLength(name) > 255)) return false
    return windows ? value.length <= 259 : Buffer.byteLength(value) <= (!remote && platform === 'darwin' ? 1023 : 4095)
}

/** Same checks for a folder on the SFTP server: an absolute POSIX path, `/` included. */
export function remoteFolderPath(value: unknown): string {
    if (typeof value !== 'string' || !value.startsWith('/') || value.length > 4096 || /[\u0000-\u001f\\]/u.test(value)) throw new Error('UNSAFE_PATH')
    if (value.split('/').some(segment => segment === '.' || segment === '..')) throw new Error('UNSAFE_PATH')
    return path.posix.normalize(value).replace(/(?<=.)\/$/u, '')
}

/** The folder above a remote folder, or null at `/`. */
export function remoteParent(folder: string): string | null {
    return folder === '/' ? null : path.posix.dirname(folder)
}

/** True when `child` is `parent` or sits below it (both absolute and normalized). */
export function insideFolder(parent: string, child: string, remote: boolean): boolean {
    const paths = remote ? path.posix : path
    const relative = paths.relative(parent, child)
    return relative === '' || (relative !== '..' && !relative.startsWith('..' + paths.sep) && !paths.isAbsolute(relative))
}

/** Comparison key of an absolute path: local Windows and macOS paths ignore case. */
export function absoluteKey(value: string, remote: boolean, platform: NodeJS.Platform = process.platform): string {
    return !remote && (platform === 'win32' || platform === 'darwin') ? value.normalize('NFC').toLowerCase() : value
}

/**
 * The deepest folder holding every path (each one included, so one folder is its own answer), or null when they share
 * none: Windows paths on different drives or UNC shares. Paths are absolute and normalized; the answer is spelled
 * like the first path.
 */
export function commonFolder(values: readonly string[], remote: boolean, platform: NodeJS.Platform = process.platform): string | null {
    if (!values.length) return null
    const paths = remote || platform !== 'win32' ? path.posix : path.win32
    const key = (value: string) => absoluteKey(value, remote, platform)
    const split = (value: string) => {
        const root = paths.parse(value).root
        return { root, segments: value.slice(root.length).split(paths.sep).filter(Boolean) }
    }
    const [first, ...others] = values.map(split)
    let depth = first!.segments.length
    for (const other of others) {
        if (key(other.root.replace(/[\\/]+$/u, '')) !== key(first!.root.replace(/[\\/]+$/u, ''))) return null
        let shared = 0
        while (shared < Math.min(depth, other.segments.length) && key(other.segments[shared]!) === key(first!.segments[shared]!)) shared++
        depth = shared
    }
    return first!.root + first!.segments.slice(0, depth).join(paths.sep)
}

/** `child` relative to `parent` with `/` separators, '' for the folder itself, or null when it is not inside. */
export function relativeInside(parent: string, child: string, remote: boolean): string | null {
    if (!insideFolder(parent, child, remote)) return null
    const paths = remote ? path.posix : path
    return paths.relative(parent, child).split(paths.sep).filter(Boolean).join('/')
}
