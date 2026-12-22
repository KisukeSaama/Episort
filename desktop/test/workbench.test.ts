import assert from 'node:assert/strict'
import test from 'node:test'
import type { Candidate, GroupChoice, MediaRow } from '../shared/model.ts'
import { fileChoiceKey } from '../domain/episode-match.ts'
import { parseFilename, groupFor } from '../domain/filename.ts'
import { attentionOrder, attentionRanks, computePreviews, filterRows, patchRows } from '../renderer/model/rows.ts'
import type { MatchState } from '../renderer/model/rows.ts'
import { emptyFilter } from '../renderer/store/state.ts'
import { activeCounter, computeCounters, counterFilter, counterIds, editTargets, mixedKinds, restoreCarried } from '../renderer/model/workbench.ts'

function row(path: string, patch: Partial<MediaRow> = {}): MediaRow {
    const parsed = parseFilename(path.split('/').at(-1)!)
    const base = { path, extension: '.mkv', size: 1, modified: 0, ignored: false, ...parsed, ...patch } as unknown as MediaRow
    return { ...base, group: groupFor(base) }
}
const film: Candidate = { id: 7, kind: 'movie', title: 'Some Film', original: '', overview: '', year: 2019, poster: null }
const choice = (group: string, identity: Candidate): GroupChoice => ({ group, identity, order: 'aired', episodeGroup: '' })

const rows = [row('In/Zeta.S01E02.mkv'), row('In/Alpha.S01E01.mkv'), row('In/Zeta.S01E01.mkv'), row('In/Some.Film.2019.mkv'), row('In/Alpha.S01E02.mkv', { ignored: true })]
const choices = new Map([[rows[3]!.group, choice(rows[3]!.group, film)]])
const previews = computePreviews(rows, choices, new Map(), new Map(rows.map(item => [item.group, { status: 'none', candidates: [], confidence: null } as unknown as MatchState])))

test('every counter shows exactly the files it counts', () => {
    const counts = computeCounters(rows, previews, choices)
    assert.equal(counts.total, 5)
    assert.equal(counts.series, 3)
    assert.equal(counts.movie, 1)
    assert.equal(counts.ignored, 1)
    for (const id of counterIds) {
        assert.equal(filterRows(rows, previews, choices, { ...emptyFilter, ...counterFilter(id) }).length, counts[id], id)
        assert.equal(activeCounter(counterFilter(id)), id)
    }
})

test('the table keeps a series together, what needs something first and ignored files last', () => {
    const ranks = attentionRanks(rows, previews)!
    assert.deepEqual(attentionOrder(rows, ranks).map(item => item.path), [
        'In/Alpha.S01E01.mkv', 'In/Zeta.S01E01.mkv', 'In/Zeta.S01E02.mkv', 'In/Some.Film.2019.mkv', 'In/Alpha.S01E02.mkv',
    ])
})

test('an edit follows the checked files only when its own row is checked, and never an ignored one', () => {
    const checked = new Set([rows[0]!.path, rows[2]!.path, rows[4]!.path])
    assert.deepEqual(editTargets(rows, checked, rows[0]!.path), [rows[0]!.path, rows[2]!.path])
    assert.deepEqual(editTargets(rows, checked, rows[1]!.path), [rows[1]!.path])
    assert.deepEqual(editTargets(rows, new Set(), rows[1]!.path), [rows[1]!.path])
})

test('series and films together are noticed, ignored files aside', () => {
    assert.equal(mixedKinds(rows, choices)?.movie.length, 1)
    assert.equal(mixedKinds(rows, choices)?.series.length, 3)
    assert.equal(mixedKinds(rows.filter(item => item.kind !== 'movie'), choices), null)
    assert.equal(mixedKinds(rows.map(item => item.kind === 'movie' ? { ...item, ignored: true } : item), choices), null)
})

test('corrections survive a selection that grows and moves the analysed folder up', () => {
    const edited = patchRows(rows, new Map(), new Map([['In/Zeta.S01E02.mkv', { title: 'Omega' }], ['In/Alpha.S01E01.mkv', { ignored: true }]]))
    const own = fileChoiceKey('In/Some.Film.2019.mkv')
    const omega = edited.rows[0]!.group
    const kept = new Map([[omega, choice(omega, { ...film, kind: 'series' })], [own, choice(own, film)], ['gone', choice('gone', film)]])
    // Read again from one folder up, with one more file and one gone.
    const fresh = [...rows.filter(item => item.path !== 'In/Alpha.S01E01.mkv').map(item => row('Media/' + item.path, { ignored: false })), row('Other/New.S01E01.mkv')]
    const next = restoreCarried(fresh, 'D:/', { folder: 'D:\\Media', edits: edited.edits, choices: kept, details: new Map() })
    assert.equal(next.rows.find(item => item.path === 'Media/In/Zeta.S01E02.mkv')?.title, 'Omega')
    assert.equal(next.rows.find(item => item.path === 'Media/In/Zeta.S01E01.mkv')?.title, 'Zeta')
    assert.equal(next.rows.length, 5)
    assert.equal(next.edits.size, 1)
    assert.deepEqual([...next.choices.keys()].sort(), [omega, fileChoiceKey('Media/In/Some.Film.2019.mkv')].sort())
    // Every choice names the group it is filed under.
    for (const [key, item] of next.choices) assert.equal(item.group, key)
})
