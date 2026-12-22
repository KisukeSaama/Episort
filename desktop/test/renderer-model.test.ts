import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Candidate, GroupChoice, MediaRow, Operation, Plan, RunEntry, RunSummary, SeriesDetails } from '../shared/model.ts'
import { canResume, counts, entryRemovals, entryStatus, entryTitle, filterHistory, historyMetrics, librarySubjects, restoreBlock } from '../renderer/model/history.ts'
import { changedSegments, displayPath, lastSegment, separatorFor, splitPath } from '../renderer/model/paths.ts'
import { libraryTiles, posterFor, posterIndex, posterSources, previewPlacement } from '../renderer/model/posters.ts'
import { answerOrder, copyPair, folderLabel, keepBest, networkBackupsNote, operationKind, planFolders, planLines, planShelf, questions, setAsideConsequence, summarize } from '../renderer/model/plan.ts'
import { compareCopies, qualityLabel, qualityOf } from '../renderer/model/quality.ts'
import { groupCards, leftOutGroups, offeredCandidates, questionQueue, seasonRanges } from '../renderer/model/groups.ts'
import type { GroupCard } from '../renderer/model/groups.ts'
import { locale } from '../renderer/i18n/index.ts'
import { frameSize } from '../renderer/model/layout.ts'
import { tallyRun } from '../shared/tally.ts'
import { computeMetrics, computePreviews, episodeCode, filterRows, orderText, parseEpisodes, patchRows } from '../renderer/model/rows.ts'
import { createStore } from '../renderer/store/core.ts'

function row(path: string, patch: Partial<MediaRow> = {}): MediaRow {
    return {
        path, size: 1000, modified: 1, fileId: null, extension: '.mkv', group: 'series:example show', ignored: false,
        title: 'Example Show', kind: 'series', season: 1, episodes: [1], absolute: null, airDate: null, year: null,
        episodeTitle: '', label: '', warnings: [], confidence: 0.9, ...patch,
    }
}

function operation(source: string, patch: Partial<Operation> = {}): Operation {
    return { source, destination: `Sorted/${source}`, size: 1, modified: 1, fileId: null, issue: null, ...patch }
}

const plan = (operations: Operation[], excluded: Plan['excluded'] = []): Plan => ({ id: 'plan', operations, excluded })

test('a duplicate pair asks one question, on the later copy, with the announced answers only', () => {
    const first = operation('a/One.mkv', { issue: 'DUPLICATE_DESTINATION', competingPath: 'b/One.mkv', answers: ['keep', 'delete', 'ignore'], modified: 10 })
    const second = operation('b/One.mkv', { issue: 'DUPLICATE_DESTINATION', competingPath: 'a/One.mkv', answers: ['keep', 'delete', 'ignore'], modified: 20 })
    const { list, waiting } = questions(plan([first, second]), true)
    assert.deepEqual(list.map(item => item.source), ['b/One.mkv'])
    assert.deepEqual(list[0]!.answers, ['keep', 'delete', 'ignore'])
    assert.ok(waiting.has('a/One.mkv'))
    // Same names and sizes: nothing tells the copies apart, so the question stays with the user.
    assert.deepEqual(keepBest(plan([first, second]), list), { decisions: [], undecided: 1 })
})

test('a same-file case change never offers keep or delete', () => {
    const only = operation('Show/one.mkv', { issue: 'DUPLICATE_DESTINATION', competingPath: 'show/One.mkv' })
    const { list } = questions(plan([only]), true)
    assert.deepEqual(list[0]!.answers, ['ignore'])
})

test('plan summary leaves folder cleanup out and counts removals apart', () => {
    const summary = summarize(plan([
        operation('a.mkv'), operation('b.mkv', { action: 'trash' }), operation('dir', { action: 'remove-folder' }),
        operation('c.mkv', { issue: 'FILE_MISSING' }),
    ], [{ path: 'x.txt', reason: 'NOT_MEDIA' }]), 1)
    assert.deepEqual(summary, { files: 1, questions: 1, excluded: 1, removals: 1 })
    assert.equal(operationKind(operation('Show/a.mkv', { destination: 'Show/b.mkv' })), 'rename')
    assert.equal(operationKind(operation('In/a.mkv', { destination: 'Show/a.mkv' })), 'move')
})

test('paths display relative to the workspace with the system separator', () => {
    assert.deepEqual(splitPath('Show/Season 01/a.mkv', '\\'), { folder: 'Show\\Season 01\\', name: 'a.mkv' })
    assert.equal(separatorFor('C:\\Media'), '\\')
    assert.equal(separatorFor('/srv/media'), '/')
    assert.equal(displayPath('a/b', '\\'), 'a\\b')
    assert.equal(lastSegment('C:\\Media\\Incoming\\'), 'Incoming')
    assert.deepEqual(changedSegments('In/a.mkv', 'Show/a.mkv').map(item => item.changed), [true, false])
})

test('previews resolve TMDB names, flag duplicate destinations and filter without copying', () => {
    const identity: Candidate = { id: 7, kind: 'series', title: 'Example Show', original: '', overview: '', year: 2020, poster: null }
    const details: SeriesDetails = { identity, groups: [], episodes: [{ id: 1, season: 1, number: 1, title: 'Pilot', date: null }] }
    const rows = [row('a.mkv'), row('b.mkv'), row('c.mkv', { ignored: true })]
    const choices = new Map<string, GroupChoice>([['series:example show', { group: 'series:example show', identity, order: 'aired', episodeGroup: '' }]])
    const previews = computePreviews(rows, choices, new Map([['series:example show', details]]), new Map())
    assert.equal(previews.get('a.mkv')!.status, 'conflict')
    assert.equal(previews.get('c.mkv')!.status, 'ignored')
    assert.match(previews.get('a.mkv')!.proposed, /^Example Show \(2020\) - S01E01 - Pilot\.mkv$/u)
    const metrics = computeMetrics(rows, previews)
    assert.equal(metrics.files, 3)
    assert.equal(metrics.ignored, 1)
    const filter = { query: '', kind: 'all', status: 'all' } as const
    assert.equal(filterRows(rows, previews, choices, filter), rows)
    assert.deepEqual(filterRows(rows, previews, choices, { ...filter, status: 'conflict' }).map(item => item.path), ['a.mkv', 'b.mkv'])
})

test('row patches recompute the group and keep untouched rows identical', () => {
    const rows = [row('a.mkv'), row('b.mkv')]
    const next = patchRows(rows, new Map(), new Map([['a.mkv', { title: 'Other Show' }]]))
    assert.notEqual(next.rows[0]!.group, rows[0]!.group)
    assert.equal(next.rows[1], rows[1])
    assert.equal(next.edits.size, 1)
    assert.equal(patchRows(rows, new Map(), new Map()).rows, rows)
    assert.deepEqual(parseEpisodes('1, 2 2'), [1, 2])
    assert.equal(parseEpisodes('one'), null)
    assert.equal(orderText(1, [2, 3]), 'S01E02-E03')
})

test('history works on summaries and whole runs alike', () => {
    const summary: RunSummary = {
        id: 'r1', date: '2026-01-01T10:00:00Z', workspace: 'Incoming', pending: 'a.mkv', status: 'failed', error: 'FILE_MISSING',
        subject: 'Media/Incoming', total: 3, done: 1, removals: 1, skipped: 0, placed: 0, trashed: 1,
    }
    const scan: RunSummary = { ...summary, id: 's1', summary: 'SCAN_COMPLETED', status: 'finished', total: 0, done: 0, removals: 0 }
    const run: RunEntry = { id: 'r2', date: '2026-01-02T10:00:00Z', workspace: 'Incoming', operations: [operation('a.mkv')], completed: ['a.mkv'], pending: null, status: 'finished', error: null }
    assert.deepEqual(counts(run), { total: 1, done: 1, removals: 0, skipped: 0, placed: 1, trashed: 0, deleted: 0 })
    assert.equal(entryStatus(scan), 'scan')
    assert.deepEqual(entryTitle(summary), { key: 'history.event.failed', params: { done: 1, count: 3 } })
    assert.equal(restoreBlock(summary, true, true), null)
    assert.equal(restoreBlock(summary, true, false), 'deletions')
    assert.equal(restoreBlock(summary, false, true), 'disconnected')
    assert.deepEqual(filterHistory([summary, scan], { query: '', status: 'all', analyses: false }).map(item => item.id), ['r1'])
    assert.deepEqual(filterHistory([summary, scan], { query: 'incoming', status: 'all', analyses: true }).length, 2)
    assert.deepEqual(historyMetrics([summary, scan, run]), { runs: 2, finished: 1, failed: 1, undone: 0 })
})

test('history shows restores, resumed sorts and partial restores for what they are', () => {
    const base: RunSummary = { id: 'r1', date: '2026-01-01T10:00:00Z', workspace: 'Incoming', pending: null, status: 'failed', error: 'FILE_CONFLICT',
        total: 4, done: 2, removals: 1, skipped: 0, placed: 1, trashed: 1 }
    const resumed: RunSummary = { ...base, resumedBy: 'r2' }
    assert.equal(entryStatus(resumed), 'resumed')
    assert.equal(canResume(resumed), false)
    assert.deepEqual(entryTitle(resumed), { key: 'history.event.run', params: { count: 1 } })
    const partly: RunSummary = { ...base, status: 'finished', error: null, done: 4, partiallyUndone: true }
    assert.equal(entryStatus(partly), 'partlyUndone')
    const restore: RunSummary = { ...base, id: 'r3', status: 'finished', error: null, undoes: 'r1', done: 3, total: 3, removals: 0 }
    assert.deepEqual(entryTitle(restore), { key: 'history.event.restore', params: { count: 3 } })
    assert.deepEqual(historyMetrics([resumed, partly, restore]), { runs: 3, finished: 3, failed: 0, undone: 0 })
})

test('a sort counts the files it placed, and its removed copies apart', () => {
    const operations = [
        operation('a.mkv'), operation('b.mkv'), operation('c.mkv'),
        operation('old.mkv', { action: 'trash', destination: '' }), operation('gone.mkv', { action: 'trash', destination: '' }),
        operation('Series/Season 01/x.mkv', { action: 'backup' }),
        operation('Downloads/Empty', { action: 'remove-folder', destination: '', children: [] }),
        operation('folder', { children: ['a.mkv'] }),
    ]
    const completed = operations.map(item => item.source).filter(source => source !== 'c.mkv')
    assert.deepEqual(tallyRun(operations, completed), { placed: 2, trashed: 2, deleted: 0 })
    assert.deepEqual(tallyRun([operation('d.mkv', { action: 'delete', destination: '' })], ['d.mkv']), { placed: 0, trashed: 0, deleted: 1 })
    const run: RunEntry = { id: 'r1', date: '2026-01-01T10:00:00Z', workspace: 'Incoming', operations, completed, pending: null, status: 'finished', error: null }
    assert.deepEqual(entryTitle(run), { key: 'history.event.run', params: { count: 2 } })
    assert.deepEqual(entryRemovals(run), { key: 'result.trashed', params: { count: 2 } })
    const summary: RunSummary = { id: 'r1', date: run.date, workspace: 'Incoming', pending: null, status: 'finished', error: null,
        total: 52 + 2 + 2, done: 56, removals: 2, skipped: 0, placed: 52, trashed: 2 }
    assert.deepEqual(entryTitle(summary), { key: 'history.event.run', params: { count: 52 } })
    const french = locale('fr')
    const removals = entryRemovals(summary)!
    assert.equal(`${french.t(entryTitle(summary).key, entryTitle(summary).params)} · ${french.t(removals.key, removals.params)}`, '52 fichiers rangés · 2 copies en trop à la corbeille')
    assert.deepEqual(entryRemovals({ ...summary, removals: 1, trashed: 0 }), { key: 'result.deleted', params: { count: 1 } })
    assert.equal(entryRemovals({ ...summary, removals: 0, trashed: 0 }), null)
    assert.equal(entryRemovals({ ...summary, undoes: 'r0' }), null)
})

test('a framed list is as tall as its lines, and shrinks no further than its floor', () => {
    assert.deepEqual(frameSize(Array(7).fill(64), 3 * 64), { height: 7 * 64 + 2, minHeight: 3 * 64 + 2 })
    assert.deepEqual(frameSize([64], 3 * 64), { height: 66, minHeight: 66 })
    assert.deepEqual(frameSize([64, 312], 3 * 64), { height: 378, minHeight: 194 })
    assert.deepEqual(frameSize([], 100), { height: 2, minHeight: 2 })
})

test('the store notifies only on real changes', () => {
    const store = createStore({ count: 0, label: 'a' })
    let calls = 0
    store.subscribe(() => calls++)
    store.set({ count: 0 })
    assert.equal(calls, 0)
    store.set(state => ({ count: state.count + 1 }))
    assert.equal(calls, 1)
    assert.equal(store.get().label, 'a')
})

test('the better copy wins on picture, then source, then size, never on date', () => {
    assert.deepEqual(qualityOf('In/Breaking.Bad.S01E03.720p.BluRay.x264-DEMAND.mkv'), { resolution: 720, source: 'Blu-ray', sourceRank: 8 })
    assert.equal(qualityLabel(qualityOf('Show.S01E01.2160p.ATVP.WEB-DL.mkv')), '2160p · WEB-DL')
    assert.equal(qualityLabel(qualityOf('VID_2024.mp4')), null)
    // The data-safety case: a newer HDTV .avi must not replace a 720p Blu-ray of the same date and size.
    const bluray = { path: 'In/Breaking.Bad.S01E03.720p.BluRay.x264-DEMAND.mkv', size: 1000 }
    const hdtv = { path: 'In/Breaking.Bad.S01E03.HDTV.x264-LOL.avi', size: 1000 }
    assert.equal(compareCopies(hdtv, bluray), -1)
    assert.equal(compareCopies({ path: 'a.1080p.HDTV.mkv', size: 1 }, { path: 'b.720p.BluRay.mkv', size: 1 }), 1)
    assert.equal(compareCopies({ path: 'a.mkv', size: 2000 }, { path: 'b.mkv', size: 1000 }), 1)
    assert.equal(compareCopies({ path: 'a.mkv', size: 1050 }, { path: 'b.mkv', size: 1000 }), 0)
    const extra = operation('In/Breaking.Bad.S01E03.HDTV.x264-LOL.avi', { issue: 'DUPLICATE_MEDIA', competingPath: bluray.path, answers: ['keep', 'delete', 'ignore'], size: 1000, modified: 99 })
    const kept = operation(bluray.path, { size: 1000, modified: 1 })
    const pair = plan([kept, extra])
    const { list } = questions(pair, true)
    assert.deepEqual(keepBest(pair, list), { decisions: [{ source: extra.source, answer: 'delete' }], undecided: 0 })
    // A copy already in the library is compared with the size main sent for it.
    const library = operation('In/Show.S01E01.1080p.WEB-DL.mkv', { issue: 'MEDIA_ALREADY_IN_LIBRARY', competingPath: 'Show/Season 01/Show - S01E01.avi', answers: ['keep', 'delete', 'ignore'], size: 5000, competing: { size: 10, modified: 5 } })
    const single = plan([library])
    const asked = questions(single, true).list
    assert.deepEqual(copyPair(single, asked[0]!)?.other, { path: 'Show/Season 01/Show - S01E01.avi', size: 10, modified: 5, inPlan: false })
    assert.deepEqual(keepBest(single, asked).decisions, [{ source: library.source, answer: 'keep' }])
})

test('the plan reads as the library after sorting, one folder per destination', () => {
    const folders = planFolders(plan([
        operation('In/b.mkv', { destination: 'Show/Season 01/Show - S01E02.mkv' }),
        operation('In/a.mkv', { destination: 'Show/Season 01/Show - S01E01.mkv' }),
        operation('In/c.mkv', { destination: 'Show/Season 01/Show - S01E03.mkv', issue: 'DUPLICATE_MEDIA' }),
        operation('In/Film.mkv', { destination: 'Film (2020).mkv' }),
        operation('In/old.avi', { destination: '', action: 'trash' }),
        operation('In', { destination: '', action: 'remove-folder' }),
    ]))
    assert.deepEqual(folders.map(folder => [folder.kind, folder.path, folder.operations.length, folder.questions]),
        [['folder', 'Show/Season 01', 3, 1], ['root', '', 1, 0], ['trash', '', 1, 0], ['cleanup', '', 1, 0]])
    assert.deepEqual(folders[0]!.operations.map(item => item.source), ['In/c.mkv', 'In/a.mkv', 'In/b.mkv'])
})

test('group cards put the groups that need the user first and count what is left to check', () => {
    const identity: Candidate = { id: 7, kind: 'series', title: 'Example Show', original: '', overview: '', year: 2020, poster: 'https://image.tmdb.org/t/p/w342/a.jpg' }
    const details: SeriesDetails = { identity, groups: [], episodes: [{ id: 1, season: 1, number: 1, title: 'Pilot', date: null }] }
    const rows = [row('a.mkv'), row('b.mkv', { episodes: [9] }), row('c.mkv', { title: 'Other', group: 'series:other' }), row('d.mkv', { ignored: true, group: 'x' })]
    const choices = new Map<string, GroupChoice>([['series:example show', { group: 'series:example show', identity, order: 'aired', episodeGroup: '' }]])
    const matches = new Map([['series:other', { status: 'choice' as const, candidate: null, candidates: [identity, { ...identity, id: 8 }], confidence: .5, error: null }]])
    const previews = computePreviews(rows, choices, new Map([['series:example show', details]]), matches)
    const { cards, needs, ignored } = groupCards(rows, previews, choices, matches, false)
    assert.deepEqual(cards.map(card => [card.title, card.state, card.files, card.review]), [['Other', 'choice', 1, 0], ['Example Show', 'review', 2, 1]])
    assert.equal(cards[1]!.poster, identity.poster)
    assert.equal(needs, 2)
    assert.equal(ignored, 1)
    assert.equal(seasonRanges([1, 2, 3, 5]), '1-3, 5')
    assert.deepEqual(filterRows(rows, previews, choices, { query: '', kind: 'all', status: 'all', group: 'series:other' }).map(item => item.path), ['c.mkv'])
})

test('a question shows both kinds when TMDB found both, and a guessed kind is flagged', () => {
    const candidate = (id: number, kind: Candidate['kind']): Candidate => ({ id, kind, title: 'T', original: '', overview: '', year: null, poster: null })
    const series = [1, 2, 3].map(id => candidate(id, 'series'))
    assert.deepEqual(offeredCandidates([...series, candidate(4, 'series'), candidate(5, 'movie')]).map(item => item.id), [1, 2, 5])
    assert.deepEqual(offeredCandidates(series).map(item => item.id), [1, 2, 3])
    const rows = [row('Movies/(7) (2009).mkv', { title: '', year: 2009, group: 'g', warnings: ['AMBIGUOUS_ABSOLUTE_NUMBER'] })]
    const { cards } = groupCards(rows, new Map(), new Map(), new Map(), false)
    assert.deepEqual([cards[0]!.title, cards[0]!.year, cards[0]!.guess], ['(7) (2009)', null, true])
})

test('questions come one at a time and keep their place in the count while they are answered', () => {
    const card = (id: string, state: GroupCard['state']): GroupCard => ({ id, title: id, kind: 'series', year: null, identity: null, poster: null, files: 1, review: 0,
        seasons: [], state, candidates: [], error: null, sample: id })
    const first = questionQueue([card('a', 'choice'), card('b', 'none'), card('c', 'ready')], [], new Set())
    assert.deepEqual([first.current?.id, first.index, first.total, first.order, first.open], ['a', 1, 2, ['a', 'b'], 2])
    // "a" answered: it leaves the queue, the count stays out of 2.
    const second = questionQueue([card('a', 'ready'), card('b', 'none')], first.order, new Set())
    assert.deepEqual([second.current?.id, second.index, second.total, second.open], ['b', 2, 2, 1])
    // "b" passed: no question left, "b" waits among the passed ones; a new question joins at the end.
    const passed = questionQueue([card('a', 'ready'), card('b', 'none'), card('d', 'error')], first.order, new Set(['b']))
    assert.deepEqual([passed.current?.id, passed.index, passed.total, passed.passed.map(item => item.id)], ['d', 3, 3, ['b']])
    const done = questionQueue([card('b', 'none')], ['a', 'b'], new Set(['b']))
    assert.equal(done.current, null)
    // A passed question still counts as open until it is answered.
    assert.equal(done.open, 1)
})

test('left-out groups list the files the user set aside, never the extras', () => {
    const rows = [row('a.mkv', { ignored: true, group: 'g', title: 'Fargo' }), row('b.mkv', { ignored: true, group: 'g', title: 'Fargo' }),
        row('sample.mkv', { ignored: true, kind: 'extra', group: 'x' }), row('c.mkv')]
    assert.deepEqual(leftOutGroups(rows), [{ id: 'g', title: 'Fargo', files: 2 }])
})

test('the plan summary reads one line per season or film', () => {
    assert.deepEqual(folderLabel('Breaking Bad/Season 01'), { title: 'Breaking Bad', season: 1, segments: ['Breaking Bad', 'Season 01'] })
    assert.equal(folderLabel('Breaking Bad/Specials').season, 0)
    assert.deepEqual(folderLabel('Downloads/Old'), { title: 'Downloads / Old', season: null, segments: ['Downloads', 'Old'] })
    assert.deepEqual(folderLabel('Library/Show (2020)/Season 00'), { title: 'Show (2020)', season: 0, segments: ['Library', 'Show (2020)', 'Season 00'] })
    const lines = planLines(plan([
        operation('In/a.mkv', { destination: 'Show (2020)/Season 01/Show (2020) - S01E01.mkv' }),
        operation('In/b.mkv', { destination: 'Show (2020)/Season 01/Show (2020) - S01E02.mkv' }),
        operation('In/Film.mkv', { destination: 'Film (2020)/Film (2020).mkv' }),
        operation('In/Old Film.mkv', { destination: 'Old Film (1990).mkv' }),
        operation('In/old.avi', { destination: '', action: 'trash' }),
    ]))
    assert.deepEqual(lines.map(line => [line.kind, line.title, line.season, line.operations.length]),
        [['movie', 'Film (2020)', null, 1], ['season', 'Show (2020)', 1, 2], ['movie', 'Old Film (1990)', null, 1], ['trash', '', null, 1]])
})

test('posters follow the series or film folder wherever the destination puts it', () => {
    const show: Candidate = { id: 1, kind: 'series', title: 'Shōgun', original: '', overview: '', year: 2024, poster: 'show.jpg' }
    const film: Candidate = { id: 2, kind: 'movie', title: 'Dune: Part Two', original: '', overview: '', year: 2024, poster: 'film.jpg' }
    const index = posterIndex(new Map([['a', { group: 'a', identity: show, order: 'aired', episodeGroup: '' }], ['b', { group: 'b', identity: film, order: 'aired', episodeGroup: '' }]]))
    assert.equal(posterFor(index, 'Library/Shōgun (2024)/Season 01/Shōgun (2024) - S01E01 - Anjin.mkv')?.poster, 'show.jpg')
    assert.equal(posterFor(index, 'Dune - Part Two (2024)/Dune - Part Two (2024).mkv')?.poster, 'film.jpg')
    assert.equal(posterFor(index, 'Other/Season 01/x.mkv'), null)
})

test('what was sorted shows one tile per library folder, so two series of the same name stay apart', () => {
    const show = (id: number, year: number, poster: string): Candidate => ({ id, kind: 'series', title: 'Doctor Who', original: '', overview: '', year, poster })
    const choices = new Map<string, GroupChoice>([
        ['a', { group: 'a', identity: show(121, 1963, 'classic.jpg'), order: 'aired', episodeGroup: '' }],
        ['b', { group: 'b', identity: show(57243, 2005, 'revival.jpg'), order: 'aired', episodeGroup: '' }],
    ])
    const run: RunEntry = { id: 'r', date: '2026-12-19T10:00:00Z', workspace: '', status: 'finished', error: null, pending: null,
        completed: ['a.mkv', 'b.mkv', 'c.mkv', 'd.mkv', 'e.mkv'], operations: [
            operation('a.mkv', { destination: 'Doctor Who (1963)/Season 01/Doctor Who (1963) - S01E01 - An Unearthly Child.mkv' }),
            operation('b.mkv', { destination: 'Doctor Who (2005)/Season 01/Doctor Who (2005) - S01E01 - Rose.mkv' }),
            operation('c.mkv', { destination: 'Doctor Who (2005)/Season 01/Doctor Who (2005) - S01E02 - The End of the World.mkv' }),
            operation('d.mkv', { destination: 'Lost Film (1999)/Lost Film (1999).mkv' }),
            operation('e.mkv', { destination: 'Inbox/Lost Show (2001)/Season 02/Lost Show (2001) - S02E01.mkv' }),
            operation('old', { destination: '', action: 'trash' }),
        ] } as RunEntry
    assert.deepEqual(libraryTiles(run, choices).map(tile => [tile.title, tile.poster, tile.kind, tile.files]), [
        ['Doctor Who (2005)', 'revival.jpg', 'series', 2], ['Doctor Who (1963)', 'classic.jpg', 'series', 1], ['Lost Film (1999)', null, 'movie', 1],
        ['Lost Show (2001)', null, 'series', 1],
    ])
})

test('history names what went into the library and reads days like a timeline', () => {
    const run: RunEntry = { id: 'r', date: '2026-12-19T10:00:00Z', workspace: '', status: 'finished', error: null, pending: null,
        completed: ['In/a.mkv', 'In/b.mkv', 'In/c.mkv'],
        operations: [operation('In/a.mkv', { destination: 'Show/Season 01/a.mkv' }), operation('In/b.mkv', { destination: 'Show/Season 01/b.mkv' }),
            operation('In/c.mkv', { destination: 'Film (2020).mkv' }), operation('In/d.mkv', { destination: 'Other/Season 01/d.mkv' })] }
    assert.deepEqual(librarySubjects(run), ['Show', 'Film (2020)'])
    assert.deepEqual(librarySubjects({ ...run, undoes: 'x', operations: run.operations.map(item => ({ ...item, source: item.destination, destination: item.source })),
        completed: ['Show/Season 01/a.mkv'] }), ['Show'])
    const now = new Date(2026, 11, 20, 18, 0).getTime()
    assert.match(locale('fr').day(new Date(2026, 11, 20, 9, 5).getTime(), now), /^Aujourd’hui, 09:05$/u)
    assert.match(locale('en').day(new Date(2026, 11, 19, 9, 5).getTime(), now), /^Yesterday, 09:05$/u)
    assert.match(locale('fr').day(new Date(2026, 10, 2, 9, 5).getTime(), now), /2 nov\. 2026, 09:05$/u)
})

test('the answer keeping the better copy leads, and keep both or leave out stays last', () => {
    assert.deepEqual(answerOrder(['keep', 'delete', 'ignore'], 'delete'), ['delete', 'keep', 'ignore'])
    assert.deepEqual(answerOrder(['keep', 'delete', 'ignore'], 'keep'), ['keep', 'delete', 'ignore'])
    assert.deepEqual(answerOrder(['keep', 'delete', 'ignore'], null), ['keep', 'delete', 'ignore'])
    // A winner the main process did not offer never appears.
    assert.deepEqual(answerOrder(['ignore'], 'keep'), ['ignore'])
})

test('the five numbered steps never change, and go back to the matches or the selection', async () => {
    const { sortStep, sortTrail } = await import('../renderer/model/steps.ts')
    assert.deepEqual(sortTrail(null), [])
    assert.deepEqual(sortTrail('matches').map(crumb => `${crumb.number}:${crumb.id}:${crumb.state}:${crumb.back}`),
        ['1:selection:done:true', '2:analysis:done:false', '3:matches:current:false', '4:plan:future:false', '5:sort:future:false'])
    assert.deepEqual(sortTrail('plan').map(crumb => `${crumb.id}:${crumb.state}:${crumb.back}`),
        ['selection:done:true', 'analysis:done:false', 'matches:done:true', 'plan:current:false', 'sort:future:false'])
    assert.ok(sortTrail('sort').every(crumb => !crumb.back))
    assert.ok(sortTrail('analysis').every(crumb => !crumb.back))
    assert.deepEqual(sortTrail('selection').map(crumb => crumb.state), ['current', 'future', 'future', 'future', 'future'])
    const base = { step: 'files' as const, scanStatus: 'done', rows: 3 }
    assert.equal(sortStep({ ...base, scanStatus: 'idle' }), null)
    assert.equal(sortStep({ ...base, scanStatus: 'idle', items: 2 }), 'selection')
    assert.equal(sortStep({ ...base, scanStatus: 'scanning' }), 'analysis')
    assert.equal(sortStep(base), 'matches')
    assert.equal(sortStep({ ...base, rows: 0 }), null)
    assert.equal(sortStep({ ...base, step: 'plan' }), 'plan')
    assert.equal(sortStep({ ...base, step: 'result' }), 'sort')
})

test('a drop adds every folder and file that carries a path, and refuses the rest in one sentence', async () => {
    const { dropVerdict } = await import('../renderer/model/drop.ts')
    const folder = { folder: true, path: 'C:\\Users\\someone\\Videos' }
    const file = { folder: false, path: 'C:\\Users\\someone\\a.mkv' }
    assert.deepEqual(dropVerdict({ busy: false, items: [folder] }), { kind: 'add', paths: [folder.path] })
    assert.deepEqual(dropVerdict({ busy: false, items: [folder, file, folder] }), { kind: 'add', paths: [folder.path, file.path] })
    assert.deepEqual(dropVerdict({ busy: true, items: [folder] }), { kind: 'busy' })
    assert.deepEqual(dropVerdict({ busy: false, items: [{ folder: true, path: '' }] }), { kind: 'refuse' })
    assert.deepEqual(dropVerdict({ busy: false, items: [] }), { kind: 'refuse' })
})

test('the selection reads in words, says what blocks the analysis and changes only with its items or destination', async () => {
    const { itemLocation, itemPlaces, refusedMessage, selectionBlock, selectionKey, selectionTitle } = await import('../renderer/model/selection.ts')
    const { locale } = await import('../renderer/i18n/index.ts')
    const fr = locale('fr')
    const folder = { path: 'D:\\Incoming', kind: 'folder' as const, name: 'Incoming', relative: 'Incoming', files: null, error: null }
    const file = { path: 'D:\\Other\\a.mkv', kind: 'file' as const, name: 'a.mkv', relative: 'Other/a.mkv', files: 1, error: null }
    assert.equal(selectionTitle([folder, folder, file], fr.t), '2 dossiers et 1 fichier à analyser')
    assert.equal(selectionTitle([file], locale('en').t), '1 file to analyse')
    assert.equal(itemLocation(file, '\\'), 'Other')
    assert.equal(itemLocation({ path: 'D:\\Other\\a.mkv', relative: null }, '\\'), 'D:\\Other')
    assert.equal(itemLocation({ path: '/srv/media/Show', relative: null }, '/'), '/srv/media')
    // Each row says where its item sits, from the analysed folder's name; items sharing one parent say nothing (a lone
    // item gives its full folder).
    const nested = { ...folder, path: 'D:\\Videos\\Downloads\\Show', relative: 'Downloads/Show' }
    const top = { ...folder, path: 'D:\\Videos\\Films', relative: 'Films' }
    const outside = { ...file, path: 'E:\\Other\\a.mkv', relative: null }
    assert.deepEqual(itemPlaces([nested, top, outside], 'D:\\Videos', '\\'), ['Videos\\Downloads', 'Videos', 'E:\\Other'])
    assert.deepEqual(itemPlaces([top, { ...top, path: 'D:\\Videos\\Series', relative: 'Series' }], 'D:\\Videos', '\\'), [null, null])
    assert.deepEqual(itemPlaces([top], 'D:\\Videos', '\\'), ['D:\\Videos'])
    assert.deepEqual(itemPlaces([{ ...folder, path: '/srv/a', relative: 'a' }, { ...folder, path: '/srv/b/c', relative: 'b/c' }], '/srv', '/'), ['srv', 'srv/b'])
    const destination = { path: 'D:\\', isDefault: true, error: null }
    assert.equal(selectionBlock({ items: [folder], destination, destinationRequired: false }), null)
    assert.equal(selectionBlock({ items: [folder], destination: null, destinationRequired: true })?.action, 'destination')
    assert.equal(selectionBlock({ items: [folder], destination: { ...destination, error: 'DESTINATION_READ_ONLY' }, destinationRequired: false })?.key, 'selection.block.destinationError')
    assert.equal(selectionBlock({ items: [{ ...folder, error: 'ITEM_OTHER_VOLUME' }], destination, destinationRequired: false })?.action, 'destination')
    assert.equal(selectionBlock({ items: [{ ...folder, error: 'ITEM_UNAVAILABLE' }], destination, destinationRequired: false })?.action, 'remove')
    assert.equal(selectionBlock({ items: [], destination: null, destinationRequired: false }), null)
    const state = { items: [folder], destination, connection: null, kind: 'local' as const }
    assert.equal(selectionKey(state), selectionKey({ ...state, connection: { host: 'nas.invalid', port: 22, username: 'me' } }), 'a session beside a local analysis')
    assert.equal(selectionKey(state), selectionKey({ ...state, items: [{ ...folder, files: 12 }] }))
    assert.notEqual(selectionKey(state), selectionKey({ ...state, destination: { ...destination, path: 'E:\\' } }))
    assert.notEqual(selectionKey(state), selectionKey({ ...state, items: [folder, file] }))
    assert.equal(refusedMessage([], fr), null)
    assert.match(refusedMessage([{ path: 'C:\\a.txt', error: 'FILE_UNSUPPORTED' }], fr)!, /^« a\.txt » n’a pas été ajouté\. Seuls les dossiers/u)
    assert.match(refusedMessage([{ path: 'C:\\a.txt', error: 'FILE_UNSUPPORTED' }, { path: 'C:\\b', error: 'ITEM_UNAVAILABLE' }], fr)!, /^2 éléments n’ont pas été ajoutés\./u)
})

test('groups resolved to the same TMDB title make one validation line; groups still asking are kept apart', async () => {
    const { mergeSameTitle } = await import('../renderer/model/groups.ts')
    const office = { id: 2316, kind: 'series', title: 'The Office', year: 2005 } as unknown as Candidate
    const card = (id: string, state: 'ready' | 'choice' | 'review', seasons: number[], files: number) => ({
        id, title: 'The Office', kind: 'series' as const, year: 2005, identity: state === 'choice' ? null : office, poster: null, files, review: state === 'review' ? 1 : 0,
        seasons, state, candidates: [], error: null, sample: `${id}.mkv`,
    })
    const merged = mergeSameTitle([card('us', 'ready', [2], 3), card('plain', 'review', [2, 3], 3), card('other', 'choice', [1], 2)])
    assert.equal(merged.length, 2)
    assert.deepEqual(merged[0]!.members, ['us', 'plain'])
    assert.equal(merged[0]!.files, 6)
    assert.deepEqual(merged[0]!.seasons, [2, 3])
    assert.equal(merged[0]!.state, 'review')
    assert.equal(merged[0]!.review, 1)
    assert.deepEqual(merged[1]!.members, ['other'])
})

test('free space reads as a used fraction and turns low under 10 % or 20 GB', async () => {
    const { diskState } = await import('../renderer/model/disk.ts')
    const gb = 1024 ** 3
    assert.equal(diskState(null, 100 * gb), null)
    assert.equal(diskState(10 * gb, null), null)
    assert.equal(diskState(200 * gb, 100 * gb), null)
    assert.deepEqual(diskState(386 * gb, 999 * gb), { used: (999 - 386) / 999, low: false })
    assert.equal(diskState(50 * gb, 999 * gb)!.low, true)
    assert.equal(diskState(15 * gb, 100 * gb)!.low, true)
    assert.equal(diskState(30 * gb, 100 * gb)!.low, false)
})

test('on a network share the set-aside copy goes to .episort-backups, never to the Recycle Bin', () => {
    assert.equal(setAsideConsequence('backup', false), 'plan.answer.consequence.network')
    assert.equal(setAsideConsequence('trash', false), 'plan.answer.consequence.trash')
    assert.equal(setAsideConsequence('delete', true), 'plan.answer.consequence.remote')
    // Plans from before `removal` follow the connection.
    assert.equal(setAsideConsequence(undefined, true), 'plan.answer.consequence.remote')
    assert.equal(setAsideConsequence(undefined, false), 'plan.answer.consequence.trash')
    const backups = { ...plan([operation('a.mkv'), operation('b.mkv', { action: 'backup', destination: 'Sorted/.episort-backups/plan/b.mkv' })]), removal: 'backup' as const }
    assert.equal(networkBackupsNote(backups), true)
    assert.equal(networkBackupsNote({ ...backups, removal: 'trash' }), false)
    assert.equal(networkBackupsNote({ ...backups, operations: [operation('a.mkv')] }), false)
    // Nothing set aside on a share is counted as sent to the trash, in the plan or once done.
    assert.equal(summarize(backups, 0).removals, 0)
    assert.equal(tallyRun(backups.operations, ['a.mkv', 'b.mkv']).trashed, 0)
    for (const language of ['fr', 'en'] as const) {
        assert.match(locale(language).t(setAsideConsequence('backup', false)), /\.episort-backups/u)
        assert.match(locale(language).t('plan.network.backups'), /\.episort-backups/u)
    }
})

test('posters offer TMDB widths sized to their box, sharp at HiDPI, and leave other URLs alone', () => {
    const src = 'https://image.tmdb.org/t/p/w342/abc.jpg'
    assert.deepEqual(posterSources(src, 'xs'), { src: 'https://image.tmdb.org/t/p/w92/abc.jpg',
        srcSet: 'https://image.tmdb.org/t/p/w92/abc.jpg 92w, https://image.tmdb.org/t/p/w154/abc.jpg 154w', sizes: '32px' })
    // An answer the user picks is never blurry: w342 even at 1x.
    assert.equal(posterSources(src, 'xl').src, 'https://image.tmdb.org/t/p/w342/abc.jpg')
    assert.equal(posterSources(src, 'xl').sizes, '144px')
    assert.match(posterSources(src, 'preview').srcSet, /w500\/abc\.jpg 500w$/u)
    assert.equal(posterSources(src, 'fill', 64).sizes, '64px')
    // No box ever asks for the wide backdrop size.
    for (const size of ['xs', 'sm', 'md', 'lg', 'xl', 'preview', 'fill'] as const) assert.doesNotMatch(posterSources(src, size).srcSet, /w780/u)
    assert.deepEqual(posterSources('data:image/png;base64,AA', 'sm'), { src: 'data:image/png;base64,AA', srcSet: '', sizes: '' })
})

test('the poster preview sits beside the list, never over the line being read', () => {
    const line = { left: 300, right: 1000, top: 400, bottom: 456 }
    const size = { width: 160, height: 240 }
    // Room on the right of the frame: there, centred on the line.
    assert.deepEqual(previewPlacement(line, line, { width: 1280, height: 800 }, size, 12), { left: 1012, top: 308 })
    // No room on the right: on the left.
    assert.deepEqual(previewPlacement(line, { ...line, right: 1200 }, { width: 1280, height: 800 }, size, 12), { left: 128, top: 308 })
    // No room on either side: under the line, or above it near the bottom of the window.
    const narrow = { left: 20, right: 880, top: 400, bottom: 456 }
    const under = previewPlacement(narrow, narrow, { width: 900, height: 800 }, size, 12)
    assert.equal(under.top, 468)
    const low = { ...narrow, top: 700, bottom: 756 }
    const above = previewPlacement(low, narrow, { width: 900, height: 800 }, size, 12)
    assert.ok(above.top + size.height <= low.top)
    // Kept inside the window.
    const top = previewPlacement({ ...line, top: 0, bottom: 40 }, line, { width: 1280, height: 800 }, size, 12)
    assert.equal(top.top, 12)
})

test('the plan shelf heads each series once, keeps the order and leaves films and removals as lines', () => {
    const lines = planLines(plan([
        operation('a', { destination: 'Show (2020)/Season 01/Show (2020) - S01E01 - A.mkv' }),
        operation('b', { destination: 'Show (2020)/Season 02/Show (2020) - S02E01 - B.mkv' }),
        operation('c', { destination: 'Show (2020)/Season 00/Show (2020) - S00E01 - C.mkv' }),
        operation('d', { destination: 'Film (2019)/Film (2019).mkv' }),
        operation('e', { destination: '', action: 'trash' }),
    ]))
    const shelf = planShelf(lines)
    assert.deepEqual(shelf.map(item => item.type === 'series' ? `head:${item.series.title}` : `${item.nested ? '  ' : ''}${item.line.kind}`),
        ['movie', 'head:Show (2020)', '  season', '  season', '  season', 'trash'])
    const head = shelf[1]!
    assert.ok(head.type === 'series')
    assert.deepEqual(head.series.seasons, [0, 1, 2])
    assert.equal(head.series.episodes, 3)
    assert.equal(head.series.path, 'Show (2020)')
})

test('an episode reads as the new file name writes it', () => {
    assert.equal(episodeCode([{ season: 1, number: 5 }]), 'S01E05')
    assert.equal(episodeCode([{ season: 0, number: 1 }, { season: 0, number: 2 }]), 'S00E01-E02')
    assert.equal(episodeCode([]), '')
})
