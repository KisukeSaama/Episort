import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path, { join } from 'node:path'
import { test } from 'node:test'
import { scanWorkspace } from '../domain/scan.ts'
import { sanitizeComponent } from '../domain/episode-match.ts'
import { Workspace, localFileSystem, translateError } from '../filesystem/workspace.ts'
import type { Entry, FileInfo, FileSystem } from '../filesystem/workspace.ts'

async function sandbox(name: string, run: (root: string) => Promise<void>): Promise<void> {
    const root = await mkdtemp(join(tmpdir(), 'episort-' + name + '-'))
    try { await run(root) } finally { await rm(root, { recursive: true, force: true }) }
}

test('an unusable local folder name is skipped with a warning instead of failing the scan', async () => sandbox('dot', async root => {
    await mkdir(join(root, 'Good'))
    await writeFile(join(root, 'Good', 'Example.Show.S01E01.mkv'), 'synthetic')
    const real = await realpath(root)
    const unusable = process.platform === 'win32' ? 'Agents of Example.' : 'bad\u0001name'
    const fs: FileSystem = {
        ...localFileSystem,
        async entries(directory) {
            const entries = await localFileSystem.entries(directory)
            return path.resolve(directory) === path.resolve(real) ? [...entries, { name: unusable, type: 'folder' }] : entries
        },
    }
    const workspace = await Workspace.open(root, fs)
    const result = await scanWorkspace(workspace, '', [], AbortSignal.timeout(10_000), () => {}, 4)
    assert.deepEqual(result.rows.map(row => row.path), ['Good/Example.Show.S01E01.mkv'])
    assert.deepEqual(result.warnings, [unusable])
    assert.deepEqual((await workspace.directories('')).map(entry => entry.name), ['Good'])
}))

function memoryFileSystem(files: Record<string, 'folder' | string>): FileSystem {
    const info = async (file: string): Promise<FileInfo | null> => {
        const value = files[file]
        if (value === undefined) return null
        return value === 'folder' ? { type: 'folder', size: 0, modified: 1, id: null } : { type: 'file', size: value.length, modified: 1, id: null }
    }
    return {
        real: async file => { if (files[file] === undefined) throw Object.assign(new Error('missing'), { code: 2 }); return file },
        info,
        async entries(directory): Promise<Entry[]> {
            const prefix = directory === '/' ? '/' : directory + '/'
            return Object.keys(files).filter(file => file !== directory && file.startsWith(prefix) && !file.slice(prefix.length).includes('/'))
                .map(file => ({ name: file.slice(prefix.length), type: files[file] === 'folder' ? 'folder' : 'file' }))
        },
        async mkdir() { throw new Error('read only') },
        async move() { throw new Error('read only') },
        async space() { return null },
        close() {},
    }
}

test('remote names with colons and backslashes are listed and scanned', async () => {
    const fs = memoryFileSystem({
        '/srv': 'folder', '/srv/Show: Part\\One': 'folder', '/srv/Show: Part\\One/Show.S01E01.mkv': 'bytes',
        '/srv/Other': 'folder', '/srv/Other/Back\\slash.S01E02.mkv': 'bytes',
    })
    const workspace = await Workspace.open('/srv', fs, 'remote-test', true)
    assert.deepEqual((await workspace.directories('')).map(entry => entry.name), ['Other', 'Show: Part\\One'])
    const result = await scanWorkspace(workspace, '', [], AbortSignal.timeout(10_000), () => {}, 2)
    assert.deepEqual(result.rows.map(row => row.path), ['Other/Back\\slash.S01E02.mkv', 'Show: Part\\One/Show.S01E01.mkv'])
    assert.deepEqual(result.warnings, [])
    assert.equal(workspace.absolute('Show: Part\\One/Show.S01E01.mkv'), '/srv/Show: Part\\One/Show.S01E01.mkv')
    assert.throws(() => workspace.absolute('../etc'), /UNSAFE_PATH/u)
})

test('a workspace whose root disappeared reports WORKSPACE_UNAVAILABLE', async () => sandbox('gone', async root => {
    const folder = join(root, 'media')
    await mkdir(join(folder, 'Incoming'), { recursive: true })
    const workspace = await Workspace.open(folder, localFileSystem)
    await rename(folder, join(root, 'renamed'))
    await assert.rejects(() => workspace.inspect('Incoming'), /^Error: WORKSPACE_UNAVAILABLE$/u)
    await assert.rejects(() => workspace.directories(''), /^Error: WORKSPACE_UNAVAILABLE$/u)
    await assert.rejects(() => Workspace.open(folder, localFileSystem), /^Error: WORKSPACE_UNAVAILABLE$/u)
}))

test('filesystem errors map to stable codes', () => {
    assert.equal(translateError(Object.assign(new Error('EACCES: permission denied, scandir C:\\x'), { code: 'EACCES' })).message, 'PERMISSION_DENIED')
    assert.equal(translateError(Object.assign(new Error('Permission denied'), { code: 3 })).message, 'PERMISSION_DENIED')
    assert.equal(translateError(Object.assign(new Error('No such file'), { code: 2 })).message, 'FOLDER_UNAVAILABLE')
    assert.equal(translateError(Object.assign(new Error('ENOENT: x'), { code: 'ENOENT' })).message, 'FOLDER_UNAVAILABLE')
    assert.equal(translateError(Object.assign(new Error('ENOSPC: x'), { code: 'ENOSPC' })).message, 'DISK_FULL')
    assert.equal(translateError(new Error('SOURCE_CHANGED')).message, 'SOURCE_CHANGED')
    assert.equal(translateError(new Error('something /private/path broke')).message, 'OPERATION_FAILED')
})

test('a missing folder is FOLDER_UNAVAILABLE', async () => sandbox('missing', async root => {
    const workspace = await Workspace.open(root, localFileSystem)
    await assert.rejects(() => workspace.directories('Nope'), /^Error: FOLDER_UNAVAILABLE$/u)
}))

test('case variants of a selection resolve to the on-disk name and never duplicate rows', async () => sandbox('variant', async root => {
    await mkdir(join(root, 'Incoming'))
    await writeFile(join(root, 'Incoming', 'Example.Show.S01E01.mkv'), 'synthetic')
    const workspace = await Workspace.open(root, localFileSystem)
    assert.equal(await workspace.canonical('Incoming/Example.Show.S01E01.mkv'), 'Incoming/Example.Show.S01E01.mkv')
    assert.equal(await workspace.canonical('Missing'), null)
    const insensitive = process.platform === 'win32' || process.platform === 'darwin'
    if (!insensitive) return
    assert.equal(await workspace.canonical('INCOMING/example.show.s01e01.MKV'), 'Incoming/Example.Show.S01E01.mkv')
    const result = await scanWorkspace(workspace, '', [], AbortSignal.timeout(10_000), () => {}, 4,
        [{ path: 'INCOMING', folder: true }, { path: 'Incoming', folder: true }, { path: 'incoming/example.show.s01e01.mkv', folder: false }])
    assert.deepEqual(result.rows.map(row => row.path), ['Incoming/Example.Show.S01E01.mkv'])
}))

test('destination names never start with a dot', () => {
    assert.equal(sanitizeComponent('.hack//Sign'), 'hack Sign')
    assert.equal(sanitizeComponent('...'), 'untitled')
    assert.equal(sanitizeComponent(' . Example'), 'Example')
})
