import { randomBytes } from 'node:crypto'
import { rmSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { FileSystem, OpenFile } from '../filesystem/workspace.ts'

/** Requests kept in flight: over a distant server, one at a time would be slower than the video. */
const blockSize = 32 * 1024
const window = 32
/** Videos opened last keep their address, so a player can still seek in them. */
const remembered = 20

interface Video { fs: FileSystem; file: string; size: number; type: string }

const types: Record<string, string> = { '.mkv': 'video/x-matroska', '.mp4': 'video/mp4', '.avi': 'video/x-msvideo' }

/** One byte range of a Range header, both ends included; null for the whole file, 'invalid' when it cannot be served. */
export function byteRange(header: string | undefined, size: number): { start: number; end: number } | null | 'invalid' {
    if (header === undefined) return null
    const match = /^bytes=(\d*)-(\d*)$/u.exec(header.trim())
    // Several ranges, or another unit: answering with the whole file is allowed.
    if (!match || (!match[1] && !match[2])) return null
    const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]))
    const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1
    return start >= size || start > end ? 'invalid' : { start, end }
}

/** The bytes of a range in order, read ahead by a fixed window. */
async function* blocks(file: OpenFile, start: number, end: number): AsyncGenerator<Buffer> {
    const ahead: Promise<Buffer>[] = []
    let next = start
    const fill = () => {
        while (ahead.length < window && next <= end) {
            const length = Math.min(blockSize, end - next + 1)
            const block = file.read(next, length).then(bytes => {
                if (bytes.length !== length) throw new Error('FILE_CHANGED')
                return bytes
            })
            // A block that fails while an earlier one is awaited is reported when its turn comes.
            block.catch(() => {})
            ahead.push(block)
            next += length
        }
    }
    try {
        for (fill(); ahead.length; fill()) yield await ahead.shift()!
    } finally { await Promise.allSettled(ahead) }
}

/**
 * Plays a server's videos in the system player without copying them first. The player gets a one-line playlist whose
 * address leads to this computer only (127.0.0.1, random port and an unguessable path per video); each byte range it
 * asks for is read over the open SFTP session. Read only: nothing but GET and HEAD on the videos the user opened.
 */
export class RemotePlayer {
    private server: Promise<Server> | null = null
    private readonly videos = new Map<string, Video>()

    constructor(private readonly playlist: string, private readonly log: (message: string) => void = () => {}) {}

    /** Writes the playlist of one video and returns its path, ready for the system player. */
    async prepare(fs: FileSystem, file: string, size: number): Promise<string> {
        if (!fs.open) throw new Error('FILE_UNAVAILABLE')
        const server = await (this.server ??= this.listen())
        const token = randomBytes(24).toString('base64url')
        this.videos.set(token, { fs, file, size, type: types[path.posix.extname(file).toLowerCase()] ?? 'application/octet-stream' })
        for (const old of [...this.videos.keys()].slice(0, -remembered)) this.videos.delete(old)
        const name = path.posix.basename(file)
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/${token}/${encodeURIComponent(name)}`
        await writeFile(this.playlist, `#EXTM3U\n#EXTINF:-1,${name.replace(/[\u0000-\u001f]/gu, ' ')}\n${url}\n`, { mode: 0o600 })
        return this.playlist
    }

    close(): void {
        this.videos.clear()
        void this.server?.then(server => { server.close(); server.closeAllConnections() }, () => {})
        if (this.server) try { rmSync(this.playlist, { force: true }) } catch { /* Still open in the player. */ }
        this.server = null
    }

    private listen(): Promise<Server> {
        const server = createServer((request, response) => {
            void this.answer(request, response).catch(error => {
                // A player that seeks or stops closes its connection: that is not a failure.
                if (!request.destroyed && !response.destroyed) this.log('player: ' + (error instanceof Error ? error.message : String(error)))
                if (response.headersSent) response.destroy()
                else response.writeHead(502).end()
            })
        })
        return new Promise((resolve, reject) => {
            server.once('error', error => { this.server = null; reject(error) })
            server.listen(0, '127.0.0.1', () => resolve(server))
        })
    }

    private async answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const video = this.videos.get(request.url?.split('/')[1] ?? '')
        if (!video) { response.writeHead(404).end(); return }
        if (request.method !== 'GET' && request.method !== 'HEAD') { response.writeHead(405, { Allow: 'GET, HEAD' }).end(); return }
        const range = byteRange(request.headers.range, video.size)
        if (range === 'invalid') { response.writeHead(416, { 'Content-Range': `bytes */${video.size}` }).end(); return }
        const { start, end } = range ?? { start: 0, end: video.size - 1 }
        const headers = {
            'Content-Type': video.type, 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store',
            ...(range ? { 'Content-Range': `bytes ${start}-${end}/${video.size}` } : {}),
        }
        if (request.method === 'HEAD' || !video.size) { response.writeHead(range ? 206 : 200, headers).end(); return }
        const file = await video.fs.open!(video.file)
        try {
            response.writeHead(range ? 206 : 200, headers)
            await pipeline(Readable.from(blocks(file, start, end), { objectMode: false, highWaterMark: blockSize * 4 }), response)
        } finally { await file.close().catch(() => {}) }
    }
}
