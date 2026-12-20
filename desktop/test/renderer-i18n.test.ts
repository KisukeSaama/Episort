import assert from 'node:assert/strict'
import { test } from 'node:test'
import { errorCode, errorKey, formatBytes, locale } from '../renderer/i18n/index.ts'
import { en, fr } from '../renderer/i18n/messages.ts'

const values = (dictionary: Record<string, unknown>) => Object.entries(dictionary).flatMap(([key, value]) =>
    typeof value === 'string' ? [[key, value] as const] : Object.values(value as Record<string, string>).map(text => [key, text] as const))

test('every key exists in both languages with the same plural shape', () => {
    assert.deepEqual(Object.keys(fr).sort(), Object.keys(en).sort())
    for (const key of Object.keys(en) as (keyof typeof en)[]) {
        assert.equal(typeof fr[key], typeof en[key], key)
        const placeholders = (text: unknown) => JSON.stringify(text).match(/\{\w+\}/gu)?.sort() ?? []
        assert.deepEqual([...new Set(placeholders(fr[key]))], [...new Set(placeholders(en[key]))], key)
    }
})

test('wording carries no em dash and no infrastructure names', () => {
    for (const [key, text] of [...values(en), ...values(fr)]) {
        assert.ok(!text.includes('\u2014'), `em dash in ${key}`)
        assert.ok(!/janus|gateway|HTTP \d|\b[45]\d\d\b|this build/iu.test(text), `infrastructure wording in ${key}: ${text}`)
    }
    for (const [key, text] of values(fr)) {
        assert.ok(!/workspace|\bscan\b/iu.test(text.replace(/\{\w+\}/gu, '')), `English term in French ${key}: ${text}`)
        assert.ok(!/[a-z]'[a-z]/iu.test(text), `straight apostrophe in French ${key}: ${text}`)
    }
})

test('main-process errors become plain sentences, unknown codes a generic one', () => {
    const remote = new Error("Error invoking remote method 'episort:scan': Error: SFTP_DISCONNECTED")
    assert.equal(errorCode(remote), 'SFTP_DISCONNECTED')
    assert.equal(errorKey('TMDB_HTTP_429'), 'error.TMDB_QUOTA')
    assert.equal(errorKey('TMDB_HTTP_401'), 'error.TMDB_REFUSED')
    assert.equal(errorKey('TMDB_HTTP_502'), 'error.TMDB_DOWN')
    assert.equal(errorKey('SOMETHING_NEW_HAPPENED'), 'error.generic')
    assert.equal(errorKey(new Error('plain text')), 'error.generic')
    for (const language of ['en', 'fr'] as const) {
        const message = locale(language).error(remote)
        assert.ok(message.length > 10 && !message.includes('SFTP_DISCONNECTED'), message)
        assert.ok(!locale(language).error('JANUS_UNAVAILABLE').toLowerCase().includes('janus'))
    }
})

test('numbers, plurals and sizes follow the interface language', () => {
    assert.equal(formatBytes(1_500_000_000, 'fr-FR', 'fr'), '1,5\u00a0Go')
    assert.equal(formatBytes(1_500_000_000, 'en-GB', 'en'), '1.5\u00a0GB')
    assert.equal(formatBytes(null, 'en-GB', 'en'), '-')
    const french = locale('fr')
    assert.equal(french.t('identities.files', { count: 1 }), '1 fichier')
    assert.equal(french.t('identities.files', { count: 2 }), '2 fichiers')
    assert.equal(locale('en').t('identities.files', { count: 1200 }), '1,200 files')
})

test('every error and issue code main can send has a sentence in both languages', async () => {
    const { readFile, readdir } = await import('node:fs/promises')
    const path = await import('node:path')
    const root = path.join(import.meta.dirname, '..')
    const sources = [path.join(root, 'shared', 'model.ts')]
    for (const folder of ['main', 'domain', 'filesystem', 'persistence', 'tmdb']) {
        for (const name of await readdir(path.join(root, folder))) {
            // The updater's codes stay in its log: they never reach the window.
            if (name.endsWith('.ts') && !/update/u.test(name)) sources.push(path.join(root, folder, name))
        }
    }
    // Constants that are not codes the window shows: configuration names, journal markers, history summaries.
    const notShown = new Set(['JANUS_URL', 'JANUS_APPLICATION_ID', 'JANUS_API_KEY', 'EPISORT_ROLLBACK_V2', 'SCAN_COMPLETED', 'TMDB_CONNECTED', 'ALREADY_RESTORED'])
    const codes = new Set<string>()
    for (const file of sources) {
        const text = await readFile(file, 'utf8')
        const pattern = path.basename(file) === 'model.ts' ? /\b[A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+\b/gu : /'([A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+)'/gu
        for (const match of text.matchAll(pattern)) codes.add(match[1] ?? match[0])
    }
    assert.ok(codes.has('OTHER_KIND') && codes.has('CROSS_VOLUME') && codes.has('DESTINATION_REQUIRED') && codes.has('ITEMS_CONNECTION_MIXED'))
    const missing = [...codes].filter(code => !notShown.has(code)).filter(code => !['error.', 'issue.', 'warning.'].some(prefix => Object.hasOwn(en, prefix + code))
        && errorKey(code) === 'error.generic')
    assert.deepEqual(missing, [])
    for (const code of ['ITEM_UNAVAILABLE', 'ITEM_OTHER_VOLUME', 'ITEMS_CONNECTION_MIXED', 'FILE_UNSUPPORTED', 'DESTINATION_REQUIRED', 'DESTINATION_UNAVAILABLE',
        'DESTINATION_READ_ONLY', 'OUTSIDE_SELECTION', 'CROSS_VOLUME']) {
        for (const language of ['en', 'fr'] as const) assert.notEqual(locale(language).error(code), locale(language).t('error.generic'), `${language} ${code}`)
    }
    for (const code of ['OTHER_KIND', 'CROSS_VOLUME', 'OUTSIDE_SELECTION', 'EPISODES_NOT_CONTIGUOUS']) {
        for (const language of ['en', 'fr'] as const) assert.notEqual(locale(language).issue(code), locale(language).t('issue.generic'), `${language} ${code}`)
    }
    assert.equal(locale('fr').issueHelp('CROSS_VOLUME'), 'Sur un autre disque que la destination : laissez ce fichier de côté ou choisissez une autre destination.')
})
