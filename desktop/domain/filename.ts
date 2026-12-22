import type { MediaRow, Pattern } from '../shared/model.ts'
import { maskTags, releaseTags } from './release-tags.ts'

export const videoExtension = /\.(?:avi|mp4|mkv)$/iu
const residualExtension = /\.(?:mkv|mp4|avi|m4v|mov|wmv|ts|m2ts|mpg|mpeg|flv|webm)$/iu
const seasonFolder = /^(?:season|saison|series|s|staffel|temporada)[\s._-]?(\d{1,3})$/iu
const seasonMarker = /(?<![a-z0-9])(?:s|season|saison|staffel|temporada)[\s._-]{0,2}(\d{1,3})(?!\d)/iu
const special = /^(?:specials?|saison[\s._-]?0+|season[\s._-]?0+|extras?|bonus)$/iu
const generic = new Set('media medias video videos movie movies film films serie series tv tvshows tv-shows shows anime animes download downloads torrent torrents complete incomplete new temp tmp input output desktop documents users public home data plex jellyfin emby'.split(' '))
const episodeOnly = /(?<![a-z0-9])(?:e|ep|eps|episode|episodio|épisode)[\s._-]{0,2}(\d{1,4})(?!\d)/giu
/** A number in brackets that opens a title: "(500) Days of Summer". */
const openingNumber = /^(\s*)[([{](\d{1,4})[)\]}](?=[\s._-]*\p{L})/u
const sequelGap = /^[\s._\-[(]*$/u
const yearPattern = /(?<!\d)(\d{4})(?!\d)/gu
const plausibleYear = (number: number) => number >= 1900 && number <= new Date().getFullYear() + 2
const formats = [
    ['SxxExx', /(?<![a-z0-9])s(\d{1,4})[\s._-]{0,2}(?:e|ep|x)(\d{1,4})(?!\d)/iu, .95],
    ['Season/Episode', /(?<![a-z0-9])(?:season|saison|staffel|temporada)[\s._-]{0,2}(\d{1,3})[\s._-]{0,3}(?:episode|episodio|épisode|ep|e)[\s._-]{0,2}(\d{1,4})(?!\d)/iu, .93],
    ['NxNN', /(?<![a-z0-9])(\d{1,3})x(\d{1,4})(?!\d)/iu, .9],
] as const

export function keyFor(title: string): string {
    return title.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
}

/** Keeps the bracketed number that opens a title, which cleaning would drop with the other brackets. */
export const keepOpeningNumber = (value: string) => value.replace(openingNumber, '$1 $2 ')

/** The name holds a lone number that may be an episode or part of a film title: the kind is only a guess. */
export function kindIsGuess(row: Pick<MediaRow, 'kind' | 'warnings'>): boolean {
    return row.kind === 'series' && (row.warnings.includes('AMBIGUOUS_ABSOLUTE_NUMBER') || row.warnings.includes('MULTI_PART_FILE'))
}

/**
 * Files of one title and kind. The year in the name is part of it, for series too: "Doctor.Who.1963" and
 * "Doctor.Who.2005" are two shows. Names without a year form their own group, which the groups list shows as one
 * title once TMDB gives both the same identity.
 */
export function groupFor(row: Pick<MediaRow, 'kind' | 'title' | 'year' | 'path'>): string {
    const title = keyFor(row.title)
    return title ? JSON.stringify([row.kind, title, row.kind === 'movie' || row.kind === 'series' ? row.year : null])
        : JSON.stringify([row.kind, row.path])
}

function clean(value: string): string {
    return value.replace(/[\[({][^\])}]*[\])}]/gu, ' ').replace(/[\[\](){}]/gu, ' ').replace(/[._]+/gu, ' ')
        .replace(/\s+-+\s+/gu, ' ').replace(/\s+/gu, ' ').replace(/^[\s\-–—,;:]+|[\s\-–—,;:]+$/gu, '')
}

function folderIdentity(value: string): { title: string; season: number | null } {
    if (!value) return { title: '', season: null }
    if (special.test(value)) return { title: '', season: 0 }
    const exact = seasonFolder.exec(value)
    if (exact) return { title: '', season: Number(exact[1]) }
    const masked = maskTags(value, releaseTags(value))
    const marker = seasonMarker.exec(masked)
    const title = clean(masked.slice(0, marker?.index ?? masked.length))
    return { title: generic.has(title.toLowerCase().replaceAll(' ', '-')) ? '' : title, season: marker ? Number(marker[1]) : null }
}

/**
 * Whether a folder belongs to the titles of the videos in it (keyFor keys): a season folder, a folder named after them,
 * or a release folder (tags, season or year in its name) holding one title. "Downloads" or "Anime" never do.
 */
export function holdsTitles(folder: string, titles: ReadonlySet<string>): boolean {
    if (!titles.size) return false
    if (seasonFolder.test(folder) || special.test(folder)) return true
    const { title, season } = folderIdentity(folder)
    const key = keyFor(title)
    if (!key) return false
    if ([...titles].every(item => key === item || (item.length >= 3 && key.startsWith(item)))) return true
    return titles.size === 1 && (season !== null || releaseTags(folder).length > 0
        || [...folder.matchAll(yearPattern)].some(match => plausibleYear(Number(match[1]))))
}

function compatible(left: string, right: string): boolean {
    const a = keyFor(left)
    const b = keyFor(right)
    if (!a || !b || a.includes(b) || b.includes(a)) return true
    const words = (value: string) => value.split(/[^\p{L}\p{N}]+/u).map(keyFor).filter(word => word.length >= 3)
    function contracts(short: string, long: string) {
        if (short[0] !== long[0] || short.length >= long.length) return false
        let cursor = 0
        for (const character of long) if (character === short[cursor]) cursor++
        return cursor === short.length
    }
    return words(left).some(x => words(right).some(y => x === y || contracts(x, y) || contracts(y, x)))
}

interface Marker {
    start: number
    end: number
    label: string
    season: number | null
    episodes: number[]
    absolute: number | null
    date: string | null
    confidence: number
    warnings: string[]
}

function marker(match: RegExpExecArray, label: string, confidence: number, patch: Partial<Marker>): Marker {
    return { start: match.index, end: match.index + match[0].length, label, season: null, episodes: [],
        absolute: null, date: null, confidence, warnings: [], ...patch }
}

function explicitMarkers(value: string): Marker[] {
    return formats.flatMap(([label, pattern, confidence]) => {
        const match = pattern.exec(value)
        if (!match) return []
        const result = marker(match, label, confidence, { season: Number(match[1]), episodes: [Number(match[2])] })
        if (label === 'SxxExx') {
            const continuation = /(?:([\s._-]{0,3})e(?:p)?(\d{1,4})|([-+&])(\d{1,4}))(?!\d)/iyu
            continuation.lastIndex = result.end
            for (let next = continuation.exec(value); next; next = continuation.exec(value)) {
                const episode = Number(next[2] ?? next[4])
                const previous = result.episodes.at(-1) ?? 0
                const gap = episode - previous
                if (gap <= 0 || gap > 24) break
                // A dash names a range, as media servers read it: S01E02-E04 holds 02, 03 and 04.
                const range = (next[1] ?? next[3] ?? '').trim() === '-'
                if (range) for (let between = previous + 1; between < episode; between++) result.episodes.push(between)
                result.episodes.push(episode)
                result.end = continuation.lastIndex
            }
        }
        return [result]
    })
}

function alternateMarker(value: string, base: string, folderSeason: number | null, firstTag: (start: number) => number): Marker | null {
    const dates = [
        [/(?<!\d)((?:19|20)\d\d)[. _-](\d{1,2})[. _-](\d{1,2})(?!\d)/u, true],
        [/(?<!\d)(\d{1,2})[. _-](\d{1,2})[. _-]((?:19|20)\d\d)(?!\d)/u, false],
    ] as const
    for (const [pattern, yearFirst] of dates) {
        const match = pattern.exec(value)
        if (!match) continue
        const year = Number(match[yearFirst ? 1 : 3])
        const month = Number(match[2])
        const day = Number(match[yearFirst ? 3 : 1])
        const date = new Date(Date.UTC(year, month - 1, day))
        if (date.getUTCMonth() === month - 1 && date.getUTCDate() === day && year <= new Date().getFullYear() + 1) {
            return marker(match, 'Air date', .88, { date: date.toISOString().slice(0, 10), warnings: ['DATE_BASED_EPISODE'] })
        }
    }
    const season = seasonMarker.exec(value)
    const allEpisodes = [...value.matchAll(episodeOnly)]
    const separateEpisode = season ? allEpisodes.find(item => item.index >= season.index + season[0].length) : undefined
    if (season && separateEpisode) {
        return marker(season, 'Sxx + Exx', .8, { end: separateEpisode.index + separateEpisode[0].length,
            season: Number(season[1]), episodes: [Number(separateEpisode[1])] })
    }
    const episode = allEpisodes[0]
    if (episode) return marker(episode, 'Exx', .7, { episodes: [Number(episode[1])] })
    const part = /(?<![a-z0-9])(?:part|pt|partie)[\s._-]{0,2}(\d{1,2})(?!\d)/iu.exec(value)
    if (part) return marker(part, 'Part', .4, { episodes: [Number(part[1])], warnings: ['MULTI_PART_FILE'] })
    const bare = [...value.matchAll(/(?<!\d)(\d{1,4})(?!\d)/gu)].findLast(match => match.index > 0 && Number(match[1]) > 0 && Number(match[1]) < 1900)
    if (!bare) return null
    const raw = bare[1]!
    const number = Number(raw)
    const end = bare.index + raw.length
    // "(500) Days of Summer (2009)" opens with a number of its title, as "12 Angry Men (1957)" does.
    if (folderSeason === null && bare.index === openingNumber.exec(base)?.[0].indexOf(raw)
        && [...value.slice(end).matchAll(yearPattern)].some(match => plausibleYear(Number(match[1])))) return null
    if (folderSeason === null && number <= 9) {
        const precedesYear = [...value.matchAll(yearPattern)].some(match => match.index >= end && plausibleYear(Number(match[1]))
            && sequelGap.test(base.slice(end, match.index)))
        const closesTitle = raw.length === 1 && bare.index >= 2 && base[bare.index - 1] === ' '
            && /[\p{L}\p{N}]/u.test(base[bare.index - 2] ?? '') && sequelGap.test(base.slice(end, firstTag(end)))
        if (precedesYear || closesTitle) return null
    }
    if (folderSeason !== null && raw.length >= 3 && raw.startsWith(String(folderSeason))) {
        return marker(bare, 'SEE (compact)', .6, { season: folderSeason, episodes: [Number(raw.slice(String(folderSeason).length))], warnings: ['SEASON_FROM_FOLDER'] })
    }
    return marker(bare, 'Absolute', .5, { episodes: [number], absolute: number, warnings: ['AMBIGUOUS_ABSOLUTE_NUMBER'] })
}

export interface FilenameContext { title: string; season: number | null; specials: boolean }

export function filenameContext(parent: string, grandparent: string): FilenameContext {
    const info = folderIdentity(parent)
    return {
        season: info.season, specials: special.test(parent),
        title: info.title || ((seasonFolder.test(parent) || special.test(parent)) ? folderIdentity(grandparent).title : ''),
    }
}

export function parseFilename(name: string, parent = '', grandparent = ''): Pattern {
    return parseInFolder(name, filenameContext(parent, grandparent))
}

export function parseInFolder(name: string, folder: FilenameContext): Pattern {
    const base = name.replace(/\.[a-z][a-z\d]{0,4}$/iu, '').replace(/[\u0000-\u001f\u007f]/gu, ' ')
        .replace(residualExtension, '').replace(residualExtension, '')
    if (!base.trim() || name.startsWith('.')) return {
        title: '', kind: 'unknown', season: null, episodes: [], absolute: null, airDate: null, year: null,
        episodeTitle: '', label: 'Unusable', warnings: ['UNUSABLE_NAME'], tags: [], confidence: 0,
    }
    const tags = releaseTags(base)
    const source = maskTags(base, tags)
    const tagBoundary = (start: number) => {
        const tag = tags.find(item => item.end > start)
        return tag ? Math.max(start, tag.start) : base.length
    }
    const explicit = explicitMarkers(source)
    const selected = explicit[0] ?? alternateMarker(source, base, folder.season, tagBoundary)
    const warnings = [...(selected?.warnings ?? [])]
    if (selected && explicit.slice(1).some(other => other.start !== selected.start
        && (other.season !== selected.season || String(other.episodes) !== String(selected.episodes)))) warnings.push('CONFLICTING_MARKERS')
    const allYears = [...source.matchAll(yearPattern)].filter(match => !selected || match.index >= selected.end || match.index + 4 <= selected.start)
    const years = allYears.filter(match => plausibleYear(Number(match[1])))
    if (!years.length && allYears.length) warnings.push('IMPLAUSIBLE_YEAR')
    if (years.length > 1) warnings.push('AMBIGUOUS_YEAR')
    const bracketed = [...source.matchAll(/[[(](\d{4})[\])]/gu)].findLast(match => plausibleYear(Number(match[1])))
    const yearPick = bracketed ? { value: Number(bracketed[1]), start: bracketed.index + 1 }
        : (selected ? years.findLast(match => match.index + 4 <= selected.start) : undefined) ?? years.at(-1)
    let year = yearPick ? 'value' in yearPick ? yearPick.value : Number(yearPick[1]) : null
    const yearStart = yearPick ? 'start' in yearPick ? yearPick.start : yearPick.index : null
    const titleEnd = selected?.start ?? yearStart ?? base.length
    const titleSource = yearStart !== null && yearStart < titleEnd ? source.slice(0, yearStart) + '    ' + source.slice(yearStart + 4) : source
    let title = clean(selected ? titleSource.slice(0, titleEnd) : keepOpeningNumber(titleSource.slice(0, titleEnd)))
    if (selected && folder.title && folder.season !== null) {
        if (compatible(title, folder.title)) title = folder.title
        else warnings.push('FOLDER_TITLE_MISMATCH')
    }
    // "1923.S01E01" and "1917.mkv": the only number is the title itself, not a year beside it.
    if (year !== null && years.length === 1 && (title || folder.title || String(year)) === String(year)) {
        title = String(year)
        year = null
    }
    if (!title) {
        title = folder.title
        if (!title) warnings.push('MISSING_TITLE')
    } else if (!/\p{L}/u.test(title)) warnings.push('NUMERIC_TITLE')
    let season = selected && !selected.date ? selected.season ?? folder.season ?? 1 : null
    if (selected?.date) warnings.push('DATE_BASED_EPISODE')
    if (selected && !selected.date && selected.season === null) warnings.push(folder.season === null ? 'ASSUMED_SEASON' : 'SEASON_FROM_FOLDER')
    if (season !== null && season > 99 && !plausibleYear(season)) { season = null; warnings.push('OUT_OF_RANGE_NUMBER') }
    const episodes = selected?.episodes ?? []
    if (episodes.length > 1) warnings.push('MULTI_EPISODE')
    const isSpecial = season === 0 || (selected && (folder.specials || /(?<![a-z0-9])(?:specials?|oav|ova|hors[\s._-]?serie)(?![a-z0-9])/iu.test(base)))
    if (isSpecial) warnings.push('SPECIAL_EPISODE')
    const kind = tags.some(tag => tag.kind === 'extra') ? 'extra' : selected ? 'series' : year !== null ? 'movie' : 'unknown'
    if (kind === 'extra') warnings.push('EXTRA_MATERIAL')
    const candidateTitle = selected ? clean(source.slice(selected.end, tagBoundary(selected.end))) : ''
    const episodeTitle = /\p{L}/u.test(candidateTitle) ? candidateTitle : ''
    if (selected && !episodeTitle) warnings.push('NO_EPISODE_TITLE')
    const penalties: Record<string, number> = {
        CONFLICTING_MARKERS: .25, MISSING_TITLE: .15, ASSUMED_SEASON: .10, SEASON_FROM_FOLDER: .05,
        MULTI_EPISODE: .05, AMBIGUOUS_YEAR: .05, OUT_OF_RANGE_NUMBER: .20,
    }
    const distinct = [...new Set(warnings)]
    const confidence = (kind === 'extra' ? .5 : selected?.confidence ?? (kind === 'movie' ? .85 : title ? .35 : .1))
        - distinct.reduce((total, warning) => total + (penalties[warning] ?? 0), 0)
    return { title, kind, season, episodes, absolute: selected?.absolute ?? null, airDate: selected?.date ?? null,
        year, episodeTitle, label: selected?.label ?? (kind === 'extra' ? '' : year ? 'Title.Year' : 'Title only'), warnings: distinct, tags, confidence: Math.max(.05, confidence) }
}
