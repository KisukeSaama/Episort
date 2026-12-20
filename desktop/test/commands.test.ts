import assert from 'node:assert/strict'
import { test } from 'node:test'
import { accelerator, checked, command, commands, displayKeys, enabled, externalLinks, menus, mnemonic, parseKeys } from '../shared/commands.ts'
import type { CommandContext } from '../shared/commands.ts'

test('every command and menu has a label in both languages, French accented and without em dash', () => {
    for (const item of [...commands.map(command => command.label), ...menus.map(menu => menu.label)]) {
        assert.ok(item.en.trim() && item.fr.trim())
        for (const text of [item.en, item.fr]) assert.ok(!text.includes('\u2014'), text)
        assert.ok(!/[a-z]'[a-z]/iu.test(item.fr), `straight apostrophe in ${item.fr}`)
    }
    for (const item of commands) if (item.unavailable) assert.ok(item.unavailable.en && item.unavailable.fr, item.id)
    assert.equal(new Set(commands.map(item => item.id)).size, commands.length)
    for (const menu of menus) assert.ok(commands.some(item => item.menu === menu.id), `empty menu ${menu.id}`)
})

test('shortcuts are unique across commands and menu mnemonics unique per language', () => {
    const keys = commands.flatMap(item => item.keys ?? []).map(value => JSON.stringify(parseKeys(value)))
    assert.equal(new Set(keys).size, keys.length)
    for (const language of ['en', 'fr'] as const) {
        const letters = menus.map(menu => mnemonic(menu.label[language]).letter)
        assert.ok(letters.every(Boolean))
        assert.equal(new Set(letters).size, letters.length, language)
    }
    assert.deepEqual(mnemonic('É&dition'), { text: 'Édition', letter: 'd', index: 1 })
})

test('shortcuts parse into key combos and Electron accelerators', () => {
    assert.deepEqual(parseKeys('Ctrl+O'), { key: 'o', ctrl: true, shift: false, alt: false })
    assert.deepEqual(parseKeys('Ctrl++'), { key: '+', ctrl: true, shift: false, alt: false })
    assert.deepEqual(parseKeys('F5'), { key: 'F5', ctrl: false, shift: false, alt: false })
    assert.deepEqual(parseKeys('Alt+Left'), { key: 'ArrowLeft', ctrl: false, shift: false, alt: true })
    assert.equal(accelerator('Ctrl+,'), 'CmdOrCtrl+,')
    assert.equal(accelerator('Ctrl++'), 'CmdOrCtrl+Plus')
    assert.equal(accelerator('Ctrl+Shift+O'), 'CmdOrCtrl+Shift+O')
    assert.equal(displayKeys('Ctrl+Enter', 'fr'), 'Ctrl+Entrée')
    for (const url of Object.values(externalLinks)) assert.match(url, /^https:\/\/github\.com\//u)
})

const base: CommandContext = {
    page: 'workflow', step: 'files', connected: true, inputSelected: true, scanning: false, analysed: true, busy: false, running: false,
    narrow: false, answers: 0, handled: new Set(), restorable: false, search: false, mode: 'series',
}

test('commands are enabled only when they can act, and screen commands only when the screen offers them', () => {
    assert.equal(enabled('file.reanalyse', base), true)
    assert.equal(enabled('file.reanalyse', { ...base, scanning: true }), false)
    assert.equal(enabled('file.reanalyse', { ...base, inputSelected: false }), false)
    assert.equal(enabled('file.addFolders', { ...base, running: true }), false)
    assert.equal(enabled('file.addFiles', { ...base, scanning: true }), false)
    assert.equal(enabled('file.addFolders', { ...base, connected: false, inputSelected: false }), true)
    assert.equal(enabled('file.chooseDestination', { ...base, inputSelected: false }), false)
    assert.equal(enabled('file.chooseDestination', base), true)
    assert.equal(enabled('edit.undoAnswer', base), false)
    assert.equal(enabled('edit.undoAnswer', { ...base, step: 'plan', answers: 2 }), true)
    assert.equal(enabled('edit.undoAnswer', { ...base, step: 'plan', answers: 2, running: true }), false)
    // Validate and run never act from a menu unless their screen, with its confirmations, is on screen.
    assert.equal(enabled('sort.run', base), false)
    assert.equal(enabled('sort.run', { ...base, handled: new Set(['sort.run']) }), true)
    assert.equal(enabled('sort.validate', { ...base, handled: new Set(['sort.run']) }), false)
    assert.equal(enabled('sort.restoreLast', { ...base, restorable: true }), true)
    assert.equal(enabled('sort.restoreLast', { ...base, restorable: true, busy: true }), false)
    assert.equal(enabled('view.sidebar', { ...base, narrow: true }), false)
    assert.equal(enabled('view.files', { ...base, analysed: false }), false)
    assert.equal(enabled('edit.find', base), false)
    assert.equal(enabled('edit.find', { ...base, search: true }), true)
    assert.equal(enabled('help.about', { ...base, running: true }), true)
})

test('the two modes are one choice: Ctrl+1 and Ctrl+2 in the Sort menu, locked while files are read or moved', () => {
    assert.deepEqual(command('sort.modeSeries').keys, ['Ctrl+1'])
    assert.deepEqual(command('sort.modeMovies').keys, ['Ctrl+2'])
    assert.equal(command('sort.modeSeries').menu, 'sort')
    assert.equal(checked('sort.modeSeries', { mode: 'series' }), true)
    assert.equal(checked('sort.modeMovies', { mode: 'series' }), false)
    assert.equal(checked('sort.modeMovies', { mode: 'movies' }), true)
    assert.equal(checked('view.sort', { mode: 'movies' }), null)
    assert.equal(enabled('sort.modeMovies', base), true)
    assert.equal(enabled('sort.modeMovies', { ...base, scanning: true }), false)
    assert.equal(enabled('sort.modeMovies', { ...base, running: true }), false)
    assert.equal(enabled('sort.modeSeries', { ...base, busy: true }), false)
})
