import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { byteRange, RemotePlayer } from '../main/player.ts'
import type { FileSystem } from '../filesystem/workspace.ts'

test('byte ranges: a start, an end, the last bytes; the whole file otherwise', () => {
    assert.equal(byteRange(undefined, 100), null)
    assert.deepEqual(byteRange('bytes=0-', 100), { start: 0, end: 99 })
    assert.deepEqual(byteRange('bytes=10-19', 100), { start: 10, end: 19 })
    assert.deepEqual(byteRange('bytes=90-500', 100), { start: 90, end: 99 })
    assert.deepEqual(byteRange('bytes=-5', 100), { start: 95, end: 99 })
    assert.equal(byteRange('bytes=0-1,5-6', 100), null)
    assert.equal(byteRange('bytes=100-', 100), 'invalid')
    assert.equal(byteRange('bytes=5-2', 100), 'invalid')
    assert.equal(byteRange('bytes=-0', 100), 'invalid')
})

test('a server video is streamed to the system player from this computer only, range by range', async () => {
    const base = await mkdtemp(join(tmpdir(), 'episort-player-'))
    const content = randomBytes(3 * 1024 * 1024 + 17)
    let opened = 0
    let closed = 0
    let broken = false
    const fs = {
        open: async () => {
            opened++
            return {
                read: async (offset: number, length: number) => {
                    if (broken) throw new Error('SFTP_DISCONNECTED')
                    // Answers come back out of order, as they may over a network.
                    await new Promise(resolve => setTimeout(resolve, Math.random() * 3))
                    return content.subarray(offset, offset + length)
                },
                close: async () => { closed++ },
            }
        },
    } as unknown as FileSystem
    const logged: string[] = []
    const player = new RemotePlayer(join(base, 'play.m3u8'), message => logged.push(message))
    try {
        const playlist = await player.prepare(fs, '/srv/Épisode 1 #2?\n.mkv', content.length)
        const [header, title, url] = (await readFile(playlist, 'utf8')).split('\n')
        assert.deepEqual([header, title], ['#EXTM3U', '#EXTINF:-1,Épisode 1 #2? .mkv'])
        assert.match(url!, /^http:\/\/127\.0\.0\.1:\d+\/[\w-]{32}\/%C3%89pisode/u)
        const whole = await fetch(url!)
        assert.deepEqual([whole.status, whole.headers.get('content-type'), whole.headers.get('accept-ranges')], [200, 'video/x-matroska', 'bytes'])
        assert.ok(Buffer.from(await whole.arrayBuffer()).equals(content))
        const part = await fetch(url!, { headers: { Range: 'bytes=1000000-1500000' } })
        assert.deepEqual([part.status, part.headers.get('content-range')], [206, `bytes 1000000-1500000/${content.length}`])
        assert.ok(Buffer.from(await part.arrayBuffer()).equals(content.subarray(1_000_000, 1_500_001)))
        assert.equal((await fetch(url!, { method: 'HEAD' })).headers.get('content-length'), String(content.length))
        assert.equal((await fetch(url!, { headers: { Range: 'bytes=99999999-' } })).status, 416)
        assert.equal((await fetch(url!, { method: 'POST' })).status, 405)
        assert.equal((await fetch(new URL('/guess/a.mkv', url!))).status, 404)
        // The player seeks: it drops the connection, and the file on the server is closed.
        const stop = new AbortController()
        const dropped = await fetch(url!, { signal: stop.signal })
        await dropped.body!.getReader().read()
        stop.abort()
        for (let wait = 0; closed < opened && wait < 200; wait++) await new Promise(resolve => setTimeout(resolve, 10))
        assert.equal(closed, opened)
        assert.deepEqual(logged, [])
        broken = true
        await assert.rejects(fetch(url!).then(answer => answer.arrayBuffer()), 'a lost session never looks like a complete video')
        player.close()
        assert.equal(existsSync(playlist), false)
        await assert.rejects(fetch(url!))
    } finally { player.close(); await rm(base, { recursive: true, force: true }) }
})
