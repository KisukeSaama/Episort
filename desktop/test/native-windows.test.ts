import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { confirmBox, confirmKinds, nameLimit, shortName, testResponse } from '../main/confirm.ts'
import { pathLines } from '../main/copy-paths.ts'
import { aboutText, parsePanelView, readPanelView, shortcutSections } from '../panels/content.ts'
import { commands, tableKeys } from '../shared/commands.ts'
import { localFileSystem, Workspace } from '../filesystem/workspace.ts'

const languages = ['en', 'fr'] as const

test('every confirmation has a message, a cancel button and safe defaults, in both languages', () => {
    for (const language of languages) {
        for (const kind of confirmKinds) {
            const box = confirmBox(kind, { count: 3, all: true, group: true, name: 'Show' }, language)
            assert.ok(box, kind)
            assert.equal(box.title, 'Episort')
            assert.equal(box.noLink, true)
            assert.equal(box.buttons.length, box.answers.length)
            assert.ok(box.cancelId >= 0 && box.answers[box.cancelId] === 'cancel', kind)
            assert.ok(box.defaultId >= 0 && box.defaultId < box.buttons.length)
            // A destructive box is a warning whose default keeps things as they are.
            if (box.type === 'warning') assert.equal(box.defaultId, box.cancelId, kind)
            for (const text of [box.message, box.detail, ...box.buttons]) {
                assert.ok(text.trim(), `${kind} ${language}`)
                assert.ok(!text.includes('\u2014'), text)
                if (language === 'fr') assert.ok(!/[a-z]'[a-z]/iu.test(text), `straight apostrophe in ${text}`)
            }
        }
    }
    assert.equal(confirmBox('restart-analysis', null, 'fr')!.message, 'Recommencer l’analyse ?')
    assert.deepEqual(confirmBox('restart-analysis', null, 'fr')!.buttons, ['Recommencer', 'Rester ici'])
    assert.equal(confirmBox('clear-history', null, 'en')!.type, 'warning')
    assert.equal(confirmBox('apply-scope', { group: true }, 'en')!.type, 'question')
})

test('a confirmation refuses unknown kinds and keeps only valid values from the page', () => {
    assert.equal(confirmBox('format-disk', {}, 'en'), null)
    assert.equal(confirmBox(42, {}, 'en'), null)
    const deletions = (details: unknown) => confirmBox('run-deletions', details, 'en')!.message
    assert.equal(deletions({ count: 2 }), 'Remove 2 files and start sorting?')
    assert.equal(deletions({ count: 1 }), 'Remove 1 file and start sorting?')
    assert.equal(deletions({ count: -4 }), 'Remove 0 files and start sorting?')
    assert.equal(deletions({ count: 1.5 }), 'Remove 0 files and start sorting?')
    assert.equal(deletions({ count: '9' }), 'Remove 0 files and start sorting?')
    assert.equal(confirmBox('run-deletions', { count: 1200 }, 'fr')!.message, 'Retirer 1\u202f200 fichiers et lancer le tri ?')
    assert.match(confirmBox('run-deletions', { count: 2, remote: true }, 'en')!.detail, /deleted for good from the server/u)
    assert.match(confirmBox('run-deletions', { count: 2, remote: 'yes' }, 'en')!.detail, /trash/u)
})

test('names in a confirmation are one line and cut to the limit', () => {
    assert.equal(shortName('  Two\nlines\u202eevil  '), 'Two lines evil')
    assert.equal(shortName(7), '')
    const long = 'A'.repeat(200)
    assert.equal([...shortName(long)].length, nameLimit)
    assert.ok(shortName(long).endsWith('…'))
    assert.equal(confirmBox('disconnect', { name: 'nas.local' }, 'fr')!.message, 'Se déconnecter de nas.local ?')
    assert.equal(confirmBox('disconnect', {}, 'en')!.message, 'Disconnect from the server?')
    assert.ok(confirmBox('apply-scope', { sequence: true, name: long, group: true }, 'en')!.detail.includes('A'.repeat(nameLimit - 1) + '…'))
})

test('the scope question offers only the answers that apply, the group first by default', () => {
    const both = confirmBox('apply-scope', { count: 3, all: true, group: true }, 'en')!
    assert.deepEqual(both.answers, ['all', 'group', 'cancel'])
    assert.deepEqual(both.buttons, ['Apply to all 3 files', 'Only this group', 'Cancel'])
    assert.equal(both.answers[both.defaultId], 'group')
    const groupOnly = confirmBox('apply-scope', { count: 3, all: false, group: true }, 'fr')!
    assert.deepEqual(groupOnly.answers, ['group', 'cancel'])
    assert.deepEqual(groupOnly.buttons, ['Seulement ce groupe', 'Annuler'])
})

test('the test seam presses the button a user would mean', () => {
    const restart = confirmBox('restart-analysis', null, 'en')!
    assert.equal(restart.answers[testResponse(restart, 'confirm')!], 'confirm')
    assert.equal(restart.answers[testResponse(restart, 'cancel')!], 'cancel')
    const scope = confirmBox('apply-scope', { all: true, group: true }, 'en')!
    assert.equal(scope.answers[testResponse(scope, 'confirm')!], 'group')
    const closing = confirmBox('close-during-sort', null, 'en')!
    assert.equal(closing.answers[testResponse(closing, 'confirm')!], 'confirm')
    assert.equal(testResponse(restart, 'maybe'), null)
})

test('copied paths are absolute and kept to the selected items and the destination', async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'episort-copy-')))
    try {
        await mkdir(path.join(root, 'Incoming'))
        await mkdir(path.join(root, 'Library'))
        await mkdir(path.join(root, 'Other'))
        await writeFile(path.join(root, 'Incoming', 'Example.Show.S01E01.mkv'), 'fixture')
        await writeFile(path.join(root, 'Single.S01E02.mkv'), 'fixture')
        const workspace = (await Workspace.open(root, localFileSystem)).withBounds({
            library: 'Library', items: [{ path: 'Incoming', folder: true }, { path: 'Single.S01E02.mkv', folder: false }],
        })
        const source = 'Incoming/Example.Show.S01E01.mkv'
        const destination = 'Library/Example Show (2020)/Season 01/Example Show (2020) - S01E01 - Pilot.mkv'
        assert.deepEqual(pathLines(workspace, [source]), [path.join(root, 'Incoming', 'Example.Show.S01E01.mkv')])
        assert.deepEqual(pathLines(workspace, [{ source, destination }]),
            [`${path.join(root, 'Incoming', 'Example.Show.S01E01.mkv')} → ${path.join(root, 'Library', 'Example Show (2020)', 'Season 01', 'Example Show (2020) - S01E01 - Pilot.mkv')}`])
        assert.deepEqual(pathLines(workspace, ['Single.S01E02.mkv']), [path.join(root, 'Single.S01E02.mkv')])
        // Outside the selection, escaping the folder, absolute or malformed: left out.
        assert.deepEqual(pathLines(workspace, [source, 'Other/x.mkv', 'Incoming/../../secret', '/etc/passwd', 'C:/Windows', 'a\\b', 12, null, { source: 'Other/x.mkv', destination }]),
            [path.join(root, 'Incoming', 'Example.Show.S01E01.mkv')])
        // A destination outside the bounds is not shown.
        assert.deepEqual(pathLines(workspace, [{ source, destination: 'Other/y.mkv' }]), [path.join(root, 'Incoming', 'Example.Show.S01E01.mkv')])
        assert.throws(() => pathLines(workspace, ['Other/x.mkv']), /FILE_UNAVAILABLE/u)
        assert.throws(() => pathLines(workspace, []), /FILE_UNAVAILABLE/u)
        assert.throws(() => pathLines(workspace, 'Incoming'), /FILE_UNAVAILABLE/u)
    } finally { await rm(root, { recursive: true, force: true }) }
})

test('the About window reads in both languages and accepts only a plain version', () => {
    assert.deepEqual(parsePanelView({ language: 'fr', version: '0.4.0' }), { language: 'fr', version: '0.4.0' })
    assert.deepEqual(parsePanelView({ language: 'de', version: '<img src=x>' }), { language: 'en', version: '-' })
    assert.deepEqual(readPanelView('#' + encodeURIComponent(JSON.stringify({ language: 'fr', version: '1.2.3-beta.1' }))), { language: 'fr', version: '1.2.3-beta.1' })
    assert.deepEqual(readPanelView('#not json'), { language: 'en', version: '-' })
    const fr = aboutText('fr', '0.4.0')
    assert.equal(fr.title, 'À propos d’Episort')
    assert.equal(fr.notes, 'Notes de version')
    assert.equal(fr.logs, 'Ouvrir le dossier des journaux')
    for (const language of languages) {
        for (const text of Object.values(aboutText(language, '1.0.0'))) {
            assert.ok(!text.includes('\u2014'), text)
            if (language === 'fr') assert.ok(!/[a-z]'[a-z]/iu.test(text), text)
        }
    }
})

test('the shortcuts window lists every command shortcut and the table keys, from the registry', () => {
    for (const language of languages) {
        const sections = shortcutSections(language)
        const lines = sections.flatMap(section => section.lines)
        assert.equal(lines.length, commands.filter(item => item.keys?.length).length + tableKeys.length)
        assert.equal(sections.at(-1)!.title, language === 'fr' ? 'Dans les tableaux' : 'In tables')
        assert.ok(sections.every(section => section.lines.length && !section.title.includes('&')))
    }
    const help = shortcutSections('fr').find(section => section.title === 'Aide')!
    assert.deepEqual(help.lines.find(line => line.label === 'Raccourcis clavier')!.keys, ['F1', 'Ctrl+/'])
    assert.ok(shortcutSections('fr').flatMap(section => section.lines).some(line => line.keys.includes('Échap')))
})

test('the title bar overlay leaves the bottom rule of the top bar visible and matches the canvas in both themes', async () => {
    const { chrome, titleBarHeight } = await import('../main/chrome.ts')
    const { readFile } = await import('node:fs/promises')
    const css = await readFile(path.join(import.meta.dirname, '../renderer/app.css'), 'utf8')
    const panel = await readFile(path.join(import.meta.dirname, '../panels/panel.css'), 'utf8')
    for (const sheet of [css, panel]) assert.match(sheet, new RegExp(`--titlebar: ${titleBarHeight}px;`, 'u'))
    const light = /:root \{[^}]*?--canvas: (#[0-9a-f]+);/u.exec(css)![1]
    const dark = /\[data-theme="dark"\] \{[^}]*?--canvas: (#[0-9a-f]+);/u.exec(css)![1]
    for (const [isDark, canvas] of [[false, light], [true, dark]] as const) {
        const colors = chrome(isDark)
        assert.equal(colors.overlay.height, titleBarHeight - 1)
        assert.equal(colors.overlay.color, canvas)
        assert.equal(colors.canvas, canvas)
    }
})
