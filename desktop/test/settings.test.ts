import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { defaultSettings, loadStoredSettings, normalizeSettings } from '../persistence/settings-file.ts'

test('corrupt settings are quarantined and the app starts from validated defaults', async () => {
    for (const contents of ['', '{"language":"fr"', 'null', '[]', '"text"']) {
        const directory = await mkdtemp(join(tmpdir(), 'episort-settings-'))
        try {
            await writeFile(join(directory, 'desktop-settings.json'), contents)
            assert.deepEqual(await loadStoredSettings(directory), defaultSettings())
            const names = await readdir(directory)
            const quarantined = names.filter(name => name.startsWith('desktop-settings.json.corrupt-'))
            assert.equal(quarantined.length, 1, JSON.stringify(contents))
            assert.equal(await readFile(join(directory, quarantined[0]!), 'utf8'), contents)
            assert(!names.includes('desktop-settings.json'))
        } finally { await rm(directory, { recursive: true, force: true }) }
    }
})

test('corrupt settings fall back to the legacy properties when they exist', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'episort-settings-'))
    try {
        await writeFile(join(directory, 'desktop-settings.json'), '{')
        await writeFile(join(directory, 'settings.properties'), 'language=fr\ntheme.preference=dark\n')
        const settings = await loadStoredSettings(directory)
        assert.equal(settings.language, 'fr')
        assert.equal(settings.theme, 'dark')
    } finally { await rm(directory, { recursive: true, force: true }) }
})

test('stored fields are merged over defaults and invalid fields are dropped', () => {
    const settings = normalizeSettings({
        language: 'fr', theme: 42, lastLocalFolder: 7, workspace: 'sftp',
        remote: { host: 'example.invalid', port: 'x', username: 'user', root: '/media', auth: 'key', keyFile: 'id' },
        window: { x: 1, y: 2, width: -5, height: 10, maximized: true }, secret: { format: 'electron', value: 'abc' },
    })
    assert.equal(settings.language, 'fr')
    assert.equal(settings.theme, 'system')
    assert.equal(settings.lastLocalFolder, null)
    assert.equal(settings.workspace, 'sftp')
    assert.deepEqual(settings.remote, { host: 'example.invalid', port: 22, username: 'user', root: '/media', auth: 'key', keyFile: 'id' })
    assert.equal(settings.window, null)
    assert.deepEqual(settings.secret, { format: 'electron', value: 'abc' })
    assert.deepEqual(normalizeSettings({ remote: { host: 5 }, secret: { format: 'plain', value: 'x' } }), defaultSettings())
    assert.deepEqual(normalizeSettings({}), defaultSettings())
})
