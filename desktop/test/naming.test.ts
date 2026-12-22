import assert from 'node:assert/strict'
import { test } from 'node:test'
import { legacyComponent, libraryLookups, nameEpisodes, relativeTarget, sanitizeComponent } from '../domain/naming.ts'
import { groupFor, parseFilename } from '../domain/filename.ts'
import type { Episode } from '../shared/model.ts'

const series = { kind: 'series' as const, title: 'Example Show', year: 2020 }
const movie = { kind: 'movie' as const, title: 'Example Film', year: 2021 }
const episode = (season: number, number: number, title: string, aired?: { season: number; number: number }): Episode =>
    ({ id: season * 100 + number, season, number, title, date: null, ...(aired ? { aired } : {}) })

test('series follow "Title (Year)/Season 01/Title (Year) - S01E01 - Episode.ext"', () => {
    assert.equal(relativeTarget(series, [episode(1, 1, 'Pilot')], '.mkv'), 'Example Show (2020)/Season 01/Example Show (2020) - S01E01 - Pilot.mkv')
    assert.equal(relativeTarget(series, [episode(0, 3, 'Holiday Special')], '.avi'), 'Example Show (2020)/Season 00/Example Show (2020) - S00E03 - Holiday Special.avi')
    assert.equal(relativeTarget({ ...series, year: null }, [episode(2, 10, '')], '.mp4'), 'Example Show/Season 02/Example Show - S02E10.mp4')
})

test('an episode title too long for the system loses its last words, then goes', () => {
    const named = (title: string, limit: number) => relativeTarget(series, [episode(1, 2, title)], '.mkv', 'aired', target => target.length <= limit)
    const bare = 'Example Show (2020)/Season 01/Example Show (2020) - S01E02'
    assert.equal(named('One Two, Three', 500), bare + ' - One Two, Three.mkv')
    assert.equal(named('One Two, Three', (bare + ' - One Two,.mkv').length), bare + ' - One Two.mkv')
    assert.equal(named('One Two, Three', (bare + '.mkv').length), bare + '.mkv')
    assert.equal(named('One Two, Three', 10), bare + ' - One Two, Three.mkv', 'nothing fits: the full name is shown with the issue')
})

test('films get their own folder', () => {
    assert.equal(relativeTarget(movie, [], '.mkv'), 'Example Film (2021)/Example Film (2021).mkv')
    assert.equal(relativeTarget({ ...movie, year: null }, [], '.mkv'), 'Example Film/Example Film.mkv')
})

test('multi-episode files name the first and last episode and the first title', () => {
    assert.equal(relativeTarget(series, [episode(1, 2, 'Arrival'), episode(1, 3, 'Departure')], '.mkv'),
        'Example Show (2020)/Season 01/Example Show (2020) - S01E02-E03 - Arrival.mkv')
    assert.equal(relativeTarget(series, [episode(1, 4, 'Finale'), episode(1, 2, 'Start'), episode(1, 3, 'Middle')], '.mkv'),
        'Example Show (2020)/Season 01/Example Show (2020) - S01E02-E04 - Start.mkv')
    assert.equal(relativeTarget(series, [episode(1, 5, 'The Storm (1)'), episode(1, 6, 'The Storm (2)')], '.mkv'),
        'Example Show (2020)/Season 01/Example Show (2020) - S01E05-E06 - The Storm.mkv')
    assert.equal(relativeTarget(series, [episode(1, 5, 'The Storm, Part 1'), episode(1, 6, 'The Storm, Part 2')], '.mkv'),
        'Example Show (2020)/Season 01/Example Show (2020) - S01E05-E06 - The Storm.mkv')
})

test('episodes that do not follow each other keep the first one and are flagged', () => {
    const named = nameEpisodes([episode(1, 2, 'Two'), episode(1, 5, 'Five')], 'aired')
    assert.equal(named.contiguous, false)
    assert.deepEqual(named.episodes.map(item => item.number), [2])
    assert.equal(relativeTarget(series, [episode(1, 2, 'Two'), episode(1, 5, 'Five')], '.mkv'),
        'Example Show (2020)/Season 01/Example Show (2020) - S01E02 - Two.mkv')
    assert.equal(nameEpisodes([episode(1, 9, 'Last'), episode(2, 1, 'First')], 'aired').contiguous, false)
})

test('absolute order names the aired season and episode, so number and title always agree', () => {
    // Absolute episode 4 is aired S02E01: the name carries S02E01 and its title, never S01E04 with the S02E01 title.
    const fourth = episode(1, 4, 'New Season', { season: 2, number: 1 })
    assert.equal(relativeTarget(series, [fourth], '.mkv', 'absolute'), 'Example Show (2020)/Season 02/Example Show (2020) - S02E01 - New Season.mkv')
    assert.equal(relativeTarget(series, [episode(1, 4, 'Unmapped')], '.mkv', 'absolute'), 'Example Show (2020)/Season 01/Example Show (2020) - S01E04 - Unmapped.mkv')
    // Other orders keep their own numbering.
    assert.equal(relativeTarget(series, [fourth], '.mkv', 'dvd'), 'Example Show (2020)/Season 01/Example Show (2020) - S01E04 - New Season.mkv')
})

test('reserved characters are replaced, Unicode letters are kept', () => {
    assert.equal(sanitizeComponent('Dune: Part Two (2024)'), 'Dune - Part Two (2024)')
    assert.equal(sanitizeComponent('Re:Zero'), 'Re - Zero')
    assert.equal(sanitizeComponent('A - : B'), 'A - B')
    assert.equal(sanitizeComponent('Shōgun'), 'Shōgun')
    assert.equal(sanitizeComponent('Sho\u0304gun'), 'Shōgun')
    assert.equal(sanitizeComponent('Amélie'), 'Amélie')
    assert.equal(sanitizeComponent('Who? What* <Why> |Now|'), 'Who What Why - Now')
    assert.equal(sanitizeComponent('Say "Hi"'), "Say 'Hi'")
    assert.equal(sanitizeComponent('Face/Off'), 'Face Off')
    assert.equal(sanitizeComponent('S.H.I.E.L.D.'), 'S.H.I.E.L.D')
    assert.equal(sanitizeComponent('Title: '), 'Title')
    assert.equal(sanitizeComponent('CON'), 'CON_')
    assert.equal(relativeTarget({ kind: 'movie', title: 'Dune: Part Two', year: 2024 }, [], '.mkv'), 'Dune - Part Two (2024)/Dune - Part Two (2024).mkv')
})

test('two series of the same name and different years never share a folder', () => {
    const us = relativeTarget({ kind: 'series', title: 'The Office', year: 2005 }, [episode(1, 1, 'Pilot')], '.mkv')
    const uk = relativeTarget({ kind: 'series', title: 'The Office', year: 2001 }, [episode(1, 1, 'Downsize')], '.mkv')
    assert.equal(us, 'The Office (2005)/Season 01/The Office (2005) - S01E01 - Pilot.mkv')
    assert.equal(uk, 'The Office (2001)/Season 01/The Office (2001) - S01E01 - Downsize.mkv')
    assert.notEqual(us.split('/')[0], uk.split('/')[0])
})

test('library lookups cover the current layout and the layout of earlier versions', () => {
    assert.equal(legacyComponent('Shōgun: Rising'), 'Shogun Rising')
    const lookups = libraryLookups({ kind: 'series', title: 'Shōgun', year: 2024 }, [episode(0, 1, 'Making of')], 'aired', '')
    assert.deepEqual(lookups.map(item => item.directory), ['Shōgun (2024)/Season 00', 'Shogun/Specials', 'Shōgun/Specials'])
    const absolute = libraryLookups(series, [episode(1, 4, 'New Season', { season: 2, number: 1 })], 'absolute', 'Library')
    assert.deepEqual(absolute.map(item => [item.directory, item.season, item.numbers]), [
        ['Library/Example Show (2020)/Season 02', 2, [1]], ['Library/Example Show/Season 01', 1, [4]]])
    assert.deepEqual(libraryLookups(movie, [], 'aired', '').map(item => item.directory), ['Example Film (2021)', ''])
})

test('names written by Episort read back as the same media', () => {
    const read = (path: string) => {
        const parts = path.split('/')
        const parsed = parseFilename(parts.at(-1)!, parts.at(-2) ?? '', parts.at(-3) ?? '')
        return [parsed.title, parsed.kind, parsed.season, parsed.episodes.join(','), parsed.year]
    }
    assert.deepEqual(read(relativeTarget(series, [episode(1, 2, 'A'), episode(1, 3, 'B'), episode(1, 4, 'C')], '.mkv')), ['Example Show', 'series', 1, '2,3,4', 2020])
    assert.deepEqual(read(relativeTarget(series, [episode(0, 1, 'Holiday')], '.mkv')), ['Example Show', 'series', 0, '1', 2020])
    assert.deepEqual(read(relativeTarget(movie, [], '.mkv')), ['Example Film', 'movie', null, '', 2021])
    assert.deepEqual(read('Example Show/Season 01/Example Show - S01E02E04 - Old.mkv').slice(3, 4), ['2,4'])
})

test('a series year in the file name keeps remakes apart: Doctor Who 1963 and 2005 are two groups', () => {
    const group = (name: string) => groupFor({ ...parseFilename(name), path: name })
    assert.notEqual(group('Doctor.Who.1963.S01E01.An.Unearthly.Child.mkv'), group('Doctor.Who.2005.S01E01.Rose.720p.mkv'))
    assert.equal(group('Doctor.Who.2005.S01E01.Rose.mkv'), group('Doctor.Who.2005.S01E02.The.End.of.the.World.mkv'))
    assert.equal(group('Fargo.S01E01.mkv'), group('Fargo.S01E02.720p.mkv'))
})

test('decorative symbols are left out of names, meaningful signs and letters stay', () => {
    const cases: [string, string][] = [
        ['I Wanna Have an Offline Meeting ♡', 'I Wanna Have an Offline Meeting'],
        ['Lucky☆Star', 'Lucky Star'],
        ['Love ♡!', 'Love!'],
        ['I ❤️‍🔥 You 👍🏽', 'I You'],
        ['♪ Song ♪', 'Song'],
        ['Hunter × Hunter', 'Hunter × Hunter'],
        ['37°2 le matin', '37°2 le matin'],
        ['Fa♯ 進撃の巨人 Pokémon', 'Fa♯ 進撃の巨人 Pokémon'],
    ]
    for (const [raw, expected] of cases) assert.equal(sanitizeComponent(raw), expected)
})
