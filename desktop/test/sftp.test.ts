import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import ssh from 'ssh2'
import { scanWorkspace } from '../domain/scan.ts'
import { HostKeyChangedError, connectSftp, isChannelGone, trustHostKey } from '../filesystem/sftp.ts'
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
            const destination = 'Example Show (2020)/Season 01/Example Show (2020) - S01E02 - Pilot.mkv'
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

test('a changed SFTP host key carries the new fingerprint and can be trusted explicitly', { timeout: 20_000 }, async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'episort-sftp-trust-'))
    const serverRoot = path.join(root, 'server')
    await mkdir(serverRoot)
    const hosts = path.join(root, 'known_hosts')
    await writeFile(hosts, 'other.invalid ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOtherKeyStaysHere\n')
    const first = await serverFixture(serverRoot)
    const profile = { host: '127.0.0.1', port: first.port, username: 'fixture', root: '/', auth: 'password' as const, keyFile: '' }
    let firstFingerprint = ''
    try {
        const remote = await connectSftp(profile, 'test-only', hosts)
        assert.equal(remote.hostKey?.firstUse, true)
        assert.match(remote.hostKey?.fingerprint ?? '', /^SHA256:[A-Za-z0-9+/]{43}$/u)
        firstFingerprint = remote.hostKey!.fingerprint
        remote.close()
    } finally { await new Promise<void>(resolve => first.server.close(() => resolve())) }
    const second = await serverFixture(serverRoot, first.port)
    try {
        const error = await connectSftp(profile, 'test-only', hosts).then(() => null, (cause: unknown) => cause)
        if (!(error instanceof HostKeyChangedError)) throw new Error('expected a host key change')
        assert.equal(error.message, 'SFTP_HOST_KEY_CHANGED')
        assert.notEqual(error.fingerprint, firstFingerprint)
        assert.match(error.fingerprint, /^SHA256:/u)
        await trustHostKey(hosts, profile, error.keyType, error.key)
        const remote = await connectSftp(profile, 'test-only', hosts)
        assert.equal(remote.hostKey?.firstUse, false)
        assert.equal(remote.hostKey?.fingerprint, error.fingerprint)
        remote.close()
        const lines = (await readFile(hosts, 'utf8')).split('\n').filter(Boolean)
        assert.equal(lines.length, 2)
        assert(lines[0]!.startsWith('other.invalid '))
    } finally { await new Promise<void>(resolve => second.server.close(() => resolve())); await rm(root, { recursive: true, force: true }) }
})

test('a missing SFTP key file is reported with a stable code', async () => {
    const profile = { host: '127.0.0.1', port: 1, username: 'fixture', root: '/', auth: 'key' as const, keyFile: path.join(tmpdir(), 'episort-missing-key-' + Date.now()) }
    await assert.rejects(() => connectSftp(profile, '', path.join(tmpdir(), 'episort-missing-hosts-' + Date.now())), /^Error: SFTP_KEY_UNAVAILABLE$/u)
})

test('ssh2 failures of a closed SFTP channel are recognised, other errors are not', () => {
    assert.ok(isChannelGone(new Error('No response from server')))
    assert.ok(isChannelGone(new Error('Not connected')))
    assert.ok(!isChannelGone(new Error('Permission denied')))
    assert.ok(!isChannelGone('Not connected'))
})

test('SFTP calls made while the session closes report SFTP_DISCONNECTED', { timeout: 10_000 }, async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'episort-sftp-closing-'))
    await mkdir(path.join(root, 'incoming'))
    const { server, port } = await serverFixture(root)
    try {
        const remote = await connectSftp({ host: '127.0.0.1', port, username: 'fixture', root: '/', auth: 'password', keyFile: '' }, 'test-only', path.join(root, 'known_hosts'))
        // In flight when the channel goes, and asked once it is closed but before ssh2 reports the close.
        const pending = remote.info('/incoming')
        remote.close()
        const results = await Promise.allSettled([pending, ...Array.from({ length: 20 }, (_, index) =>
            new Promise(resolve => setTimeout(resolve, index)).then(() => remote.info('/incoming')))])
        for (const result of results) {
            if (result.status === 'rejected') assert.match(String(result.reason), /^Error: SFTP_DISCONNECTED$/u)
        }
    } finally {
        await new Promise<void>(resolve => server.close(() => resolve()))
        await rm(root, { recursive: true, force: true })
    }
})

test('SFTP calls after the session ended report SFTP_DISCONNECTED, also from a run',{ timeout: 10_000 }, async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'episort-sftp-drop-'))
    await mkdir(path.join(root, 'incoming'))
    await writeFile(path.join(root, 'incoming', 'Example.Show.S01E02.mkv'), 'fixture')
    const { server, port } = await serverFixture(root)
    try {
        const remote = await connectSftp({ host: '127.0.0.1', port, username: 'fixture', root: '/', auth: 'password', keyFile: '' }, 'test-only', path.join(root, 'known_hosts'))
        const workspace = await Workspace.open('/', remote, 'test-remote', true)
        const info = (await workspace.inspect('incoming/Example.Show.S01E02.mkv'))!
        remote.close()
        await new Promise(resolve => setTimeout(resolve, 50))
        await assert.rejects(remote.info('/incoming'), /^Error: SFTP_DISCONNECTED$/u)
        const { Journal } = await import('../persistence/journal.ts')
        const run = await new Journal(path.join(root, 'journal.jsonl')).execute(workspace, { id: 'p', excluded: [], operations: [{
            source: 'incoming/Example.Show.S01E02.mkv', destination: 'Example Show/E02.mkv', size: info.size, modified: info.modified, fileId: null, issue: null,
        }] }, () => {})
        assert.equal(run.status, 'failed')
        assert.equal(run.error, 'SFTP_DISCONNECTED')
    } finally {
        await new Promise<void>(resolve => server.close(() => resolve()))
        await rm(root, { recursive: true, force: true })
    }
})
