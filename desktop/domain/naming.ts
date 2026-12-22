import type { Episode, Order, SeriesDetails } from '../shared/model.ts'

/**
 * Library names, guaranteed compatible with Plex and Jellyfin (see AGENTS.md, "Target layout"):
 *
 *   Title (Year)/Season 01/Title (Year) - S01E02-E03 - First Title.ext   (series mode)
 *   Title (Year)/Title (Year).ext                                          (films mode)
 *
 * Paths built here are relative to the destination folder of the analysis; the identity of each file decides its kind.
 */

type Identity = Pick<SeriesDetails['identity'], 'kind' | 'title' | 'year'>
type Named = Pick<Episode, 'season' | 'number' | 'title'>

const reservedDevice = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/iu

function finish(value: string): string {
    const name = value.replace(/^[. -]+/u, '').replace(/[. -]+$/u, '') || 'untitled'
    return reservedDevice.test(name) ? name.replace(/^[^.]+/u, device => device + '_') : name
}

/** Hearts, stars, music notes, emoji and their joiners. Signs that carry meaning (`×`, `°`, `♯`) are not matched. */
const decoration = String.raw`(?=[\p{So}\p{Sk}])[\u2300-\u23ff\u2500-\u27bf\u2b00-\u2bff\u{1f000}-\u{1faff}]`
const decorations = new RegExp(String.raw`${decoration}(?:${decoration}|[\u200d\u20e3\ufe0e\ufe0f\s])*`, 'gu')

/** Decorative symbols become a space, or nothing before closing punctuation: "Lucky☆Star" is "Lucky Star", "Love♡!" is "Love!". */
function withoutDecorations(value: string): string {
    return value.replace(new RegExp(String.raw`\s*${decorations.source}(?=[!?.,;:)\]…]|$)`, 'gu'), '').replace(decorations, ' ')
}

/**
 * One file or folder name. `:` and `|` become " - ", `"` becomes `'`, the other reserved characters go, and
 * leading or trailing dots, spaces and dashes are trimmed (Windows drops trailing dots). Decorative
 * symbols go. Accents stay, in NFC.
 */
export function sanitizeComponent(raw: string): string {
    const value = withoutDecorations(raw.normalize('NFC')).replace(/[\u0000-\u001f\u007f]/gu, '')
        .replace(/\s*[:|]\s*/gu, ' - ').replace(/[/\\]/gu, ' ').replace(/"/gu, "'").replace(/[<>?*]/gu, '')
        .replace(/\s+/gu, ' ').replace(/ -(?: -)+ /gu, ' - ').trim()
    return finish(value)
}

/** The name earlier versions wrote: accents removed, `:` `/` `\` as spaces. Only used to find files they sorted. */
export function legacyComponent(raw: string): string {
    const value = raw.normalize('NFD').replace(/\p{M}+/gu, '').replace(/[:/\\]/gu, ' ')
        .replace(/[<>"|?*\u0000-\u001f]/gu, '').replace(/\s+/gu, ' ').trim().replace(/[. ]+$/u, '')
        .replace(/^[. ]+/u, '') || 'untitled'
    return reservedDevice.test(value) ? value.replace(/^[^.]+/u, device => device + '_') : value
}

const pad = (value: number) => String(value).padStart(2, '0')

/** The season and number a name carries in `order`: absolute order is written with the aired position when TMDB gives it. */
function position(episode: Pick<Episode, 'season' | 'number' | 'aired'>, order: Order | undefined): { season: number; number: number } {
    return order === 'absolute' && episode.aired ? episode.aired : { season: episode.season, number: episode.number }
}

/**
 * The episodes a name carries, sorted. Several episodes must follow each other in one season to share a name;
 * otherwise only the first is named and `contiguous` is false, so the plan asks for a review.
 */
export function nameEpisodes(episodes: readonly Pick<Episode, 'season' | 'number' | 'title' | 'aired'>[], order?: Order): { episodes: Named[]; contiguous: boolean } {
    const seen = new Set<string>()
    const named = episodes.map(episode => ({ ...position(episode, order), title: episode.title }))
        .filter(episode => !seen.has(`${episode.season}:${episode.number}`) && !!seen.add(`${episode.season}:${episode.number}`))
        .sort((a, b) => a.season - b.season || a.number - b.number)
    const contiguous = named.every((episode, index) => index === 0
        || (episode.season === named[0]!.season && episode.number === named[index - 1]!.number + 1))
    return contiguous ? { episodes: named, contiguous } : { episodes: named.slice(0, 1), contiguous }
}

const partSuffix = /(?:\s*\((?:part\s*)?\d+\)|,?\s+part\s+\d+)$/iu

/** The first title, or the title all parts share once their "(1)", "(2)" or "Part 1" ending is removed. */
function episodeTitle(episodes: readonly Named[]): string {
    const first = episodes[0]?.title ?? ''
    if (episodes.length < 2) return first
    const stems = episodes.map(episode => episode.title.replace(partSuffix, '').trim())
    return stems[0] && stems.every(stem => stem === stems[0]) && episodes.every(episode => partSuffix.test(episode.title)) ? stems[0] : first
}

function titled(identity: Identity): string {
    return sanitizeComponent(identity.title + (identity.year ? ` (${identity.year})` : ''))
}

const seasonFolder = (season: number) => 'Season ' + pad(season)

/**
 * Path of a film or an episode file, relative to the series or films folder. When `fits` refuses it, the episode title
 * loses its last words, then goes entirely: media servers identify an episode by its series folder and SxxEyy. The
 * full path is returned when even that is refused.
 */
export function relativeTarget(
    identity: Identity, episodes: readonly Pick<Episode, 'season' | 'number' | 'title' | 'aired'>[], extension: string, order?: Order,
    fits: (target: string) => boolean = () => true,
): string {
    const folder = titled(identity)
    if (identity.kind === 'movie') return folder + '/' + folder + extension
    const named = nameEpisodes(episodes, order).episodes
    const first = named[0]
    if (!first) throw new Error('EPISODE_UNASSIGNED')
    const last = named.at(-1)!
    const numbers = `S${pad(first.season)}E${pad(first.number)}` + (last !== first ? `-E${pad(last.number)}` : '')
    const target = (title: string) => {
        const file = sanitizeComponent(`${folder} - ${numbers}${title ? ' - ' + sanitizeComponent(title) : ''}`)
        return [folder, seasonFolder(first.season), file + extension].join('/')
    }
    const title = episodeTitle(named)
    const full = target(title)
    if (fits(full)) return full
    const words = title.split(/\s+/u).filter(Boolean)
    while (words.length) {
        words.pop()
        const shorter = target(words.join(' ').replace(/[\s,;:&([{-]+$/u, ''))
        if (fits(shorter)) return shorter
    }
    return full
}

/** Former name of `relativeTarget`. */
export const nameDestination = relativeTarget

/** A folder of the destination where a copy of the same media may already sit, and the episode numbers it would carry there. */
export interface LibraryLookup {
    /** Relative to the workspace root. */
    directory: string
    season: number | null
    numbers: number[]
}

/**
 * Where to look for a copy already in the destination: the current layout first (the target folder), then the layout of
 * earlier versions (no year, "Specials", films loose in the destination, accents removed). Folders are relative to the
 * workspace root.
 */
export function libraryLookups(
    identity: Identity, episodes: readonly Pick<Episode, 'season' | 'number' | 'title' | 'aired'>[], order: Order | undefined, destination: string,
): LibraryLookup[] {
    const lookups: LibraryLookup[] = []
    const add = (directory: string, season: number | null, numbers: number[]) => {
        const key = directory.normalize('NFC').toLowerCase()
        if (!lookups.some(item => item.directory.normalize('NFC').toLowerCase() === key)) lookups.push({ directory, season, numbers })
    }
    const join = (...parts: string[]) => parts.filter(Boolean).join('/')
    const folder = titled(identity)
    if (identity.kind === 'movie') {
        add(join(destination, folder), null, [])
        add(destination, null, [])
        return lookups
    }
    const named = nameEpisodes(episodes, order)
    const first = named.episodes[0]
    if (!first) return lookups
    const numbers = named.contiguous ? named.episodes.map(item => item.number) : [first.number]
    add(join(destination, folder, seasonFolder(first.season)), first.season, numbers)
    // Earlier versions named every order with its own numbers and listed each episode: S01E02E03.
    const old = episodes[0]
    if (!old || episodes.some(item => item.season !== old.season)) return lookups
    const oldSeason = old.season === 0 ? 'Specials' : seasonFolder(old.season)
    const oldNumbers = [...new Set(episodes.map(item => item.number))].sort((a, b) => a - b)
    for (const title of [legacyComponent(identity.title), sanitizeComponent(identity.title)]) add(join(destination, title, oldSeason), old.season, oldNumbers)
    return lookups
}
