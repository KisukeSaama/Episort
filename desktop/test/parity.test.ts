import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { parseFilename } from '../domain/filename.ts'

interface LegacyCase {
    name: string
    parent: string
    grandparent: string
    expected: string
}

test('filename fields and diagnostics match 55 Java reference cases', async () => {
    const source = await readFile(new URL('./fixtures/filename-parity.json', import.meta.url), 'utf8')
    const cases = JSON.parse(source) as LegacyCase[]
    assert.equal(cases.length, 55)
    for (const { name, parent, grandparent, expected } of cases) {
        const parsed = parseFilename(name, parent, grandparent)
        const actual = [parsed.title, parsed.kind, parsed.season, parsed.episodes.join(','), parsed.absolute,
            parsed.airDate, parsed.year, parsed.episodeTitle, parsed.label, [...parsed.warnings].sort().join(',')].join('\t')
        assert.equal(actual, expected, JSON.stringify(name))
    }
})
