import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import ssh from 'ssh2'
import { scanWorkspace } from '../domain/scan.ts'
import { connectSftp } from '../filesystem/sftp.ts'
import { Workspace } from '../filesystem/workspace.ts'

import { serverFixture } from './fixtures/sftp-server.ts'

test('SFTP prefers a previously trusted ECDSA key over the client default on a server with several keys', { timeout: 10_000 }, async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'episort-sftp-trusted-'))
    const ecdsa = generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).privateKey.export({ type: 'sec1', format: 'pem' })
    const preferredByDefault = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'sec1', format: 'pem' })
    const trusted = ssh.utils.parseKey(ecdsa)
    assert(!(trusted instanceof Error) && !Array.isArray(trusted))
    const { server, port } = await serverFixture(root, 0, undefined, [preferredByDefault, ecdsa])
    const hosts = path.join(root, 'known_hosts')
    const pinned = `[127.0.0.1]:${port} ${trusted.type} ${trusted.getPublicSSH().toString('base64')}\n`
    try {
        await writeFile(hosts, pinned)
        const remote = await connectSftp({ host: '127.0.0.1', port, username: 'fixture', root: '/', auth: 'password', keyFile: '' }, 'test-only', hosts)
        try {
            assert.equal((await remote.info('/known_hosts'))?.type, 'file')
            assert.equal(await readFile(hosts, 'utf8'), pinned)
        } finally { remote.close() }
    } finally {
        await new Promise<void>(resolve => server.close(() => resolve()))
        await rm(root, { recursive: true, force: true })
    }
})

test('SFTP authenticates, stores trust, scans and renames remotely, then rejects a changed host key', { timeout: 20_000 }, async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'episort-sftp-'))
    const serverRoot = path.join(root, 'server')
    await mkdir(path.join(serverRoot, 'incoming'), { recursive: true })
    const input = 'Example.Show.S01E02.mkv'
    await writeFile(path.join(serverRoot, 'incoming', input), 'fixture', { flag: constants.O_CREAT | constants.O_WRONLY })
    const { server, port } = await serverFixture(serverRoot)
    const hosts = path.join(root, 'known_hosts')
    const profile = { host: '127.0.0.1', port, username: 'fixture', root: '/', auth: 'password' as const, keyFile: '' }
    try {
        const remote = await connectSftp(profile, 'test-only', hosts)
        try {
            const workspace = await Workspace.open('/', remote, 'test-remote', true)
            const result = await scanWorkspace(workspace, 'incoming', [], AbortSignal.timeout(10_000), () => {}, 4)
            assert.equal(result.rows.length, 1)
            const row = result.rows[0]!
            const destination = 'Example Show/Season 01/Example Show - S01E02 - Pilot.mkv'
            await workspace.apply({
                source: row.path, destination, size: row.size, modified: row.modified, fileId: row.fileId, issue: null,
            })
            assert.equal(await readFile(path.join(serverRoot, destination), 'utf8'), 'fixture')
        } finally { remote.close(); await new Promise<void>(resolve => server.close(() => resolve())) }
        const second = await serverFixture(serverRoot, port)
        try { await assert.rejects(() => connectSftp(profile, 'test-only', hosts), /SFTP_HOST_KEY_CHANGED/u) }
        finally { await new Promise<void>(resolve => second.server.close(() => resolve())) }
    } finally { await rm(root, { recursive: true, force: true }) }
})

test('SFTP authenticates with an encrypted private key and reads a bounded rollback sample', { timeout: 10_000 }, async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'episort-sftp-key-'))
    const passphrase = 'passphrase-for-this-test'
    const { privateKey } = generateKeyPairSync('rsa', {
        modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem', cipher: 'aes-256-cbc', passphrase },
        publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
    })
    const parsed = ssh.utils.parseKey(privateKey, passphrase)
    assert(!(parsed instanceof Error) && !Array.isArray(parsed))
    const serverRoot = path.join(root, 'server')
    const keyFile = path.join(root, 'fixture.key')
    await mkdir(serverRoot)
    await writeFile(keyFile, privateKey, { mode: 0o600 })
    const content = Buffer.alloc(180_000, 42)
    await writeFile(path.join(serverRoot, 'test.mkv'), content)
    const { server, port } = await serverFixture(serverRoot, 0, parsed)
    try {
        const remote = await connectSftp({ host: '127.0.0.1', port, username: 'fixture', root: '/', auth: 'key', keyFile },
            passphrase, path.join(root, 'known_hosts'))
        try {
            const workspace = await Workspace.open('/', remote, 'test-remote', true)
            assert.deepEqual(await remote.readSample?.('/test.mkv', 50_000, 64_000), content.subarray(50_000, 114_000))
            assert.match(await workspace.fingerprint('test.mkv', content.length), /^[a-f\d]{64}$/u)
        } finally { remote.close() }
    } finally {
        await new Promise<void>(resolve => server.close(() => resolve()))
        await rm(root, { recursive: true, force: true })
    }
})
