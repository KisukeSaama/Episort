import type { Episode, GroupChoice, MediaRow, SeriesDetails } from '../shared/model.ts'

export function fileChoiceKey(path: string): string {
    return JSON.stringify(['file', path])
}

export function choiceForRow(choices: ReadonlyMap<string, GroupChoice>, row: MediaRow): GroupChoice | undefined {
    return choices.get(fileChoiceKey(row.path)) ?? choices.get(row.group)
}

export function sanitizeComponent(raw: string): string {
    const value = raw.normalize('NFD').replace(/\p{M}+/gu, '').replace(/[:/\\]/gu, ' ')
        .replace(/[<>"|?*\u0000-\u001f]/gu, '').replace(/\s+/gu, ' ').trim().replace(/[. ]+$/u, '') || 'untitled'
    return /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/iu.test(value)
        ? value.replace(/^[^.]+/u, name => name + '_') : value
}

const pad = (value: number) => String(value).padStart(2, '0')

export function nameDestination(identity: Pick<SeriesDetails['identity'], 'kind' | 'title' | 'year'>, episodes: Pick<Episode, 'season' | 'number' | 'title'>[], extension: string): string {
    if (identity.kind === 'movie') return sanitizeComponent(identity.title + (identity.year ? ` (${identity.year})` : '')) + extension
    const first = episodes[0]
    if (!first) throw new Error('EPISODE_UNASSIGNED')
    const numbers = episodes.map(episode => 'E' + pad(episode.number)).join('')
    const titles = episodes.map(episode => episode.title).filter(Boolean).join(' + ')
    const file = sanitizeComponent(`${identity.title} - S${pad(first.season)}${numbers}${titles ? ' - ' + titles : ''}`)
    const folder = first.season === 0 ? 'Specials' : 'Season ' + pad(first.season)
    return [sanitizeComponent(identity.title), folder, file + extension].join('/')
}

export interface EpisodeIndex {
    byPosition: Map<string, Episode>
    byDate: Map<string, Episode>
    byId: Map<number, Episode>
}

export function indexEpisodes(episodes: Episode[]): EpisodeIndex {
    const byPosition = new Map<string, Episode>()
    const byDate = new Map<string, Episode>()
    const duplicateDates = new Set<string>()
    const byId = new Map<number, Episode>()
    for (const episode of episodes) {
        byPosition.set(`${episode.season}:${episode.number}`, episode)
        byId.set(episode.id, episode)
        if (episode.date) {
            if (byDate.has(episode.date) || duplicateDates.has(episode.date)) {
                duplicateDates.add(episode.date)
                byDate.delete(episode.date)
            } else byDate.set(episode.date, episode)
        }
    }
    return { byPosition, byDate, byId }
}

export function matchEpisodes(row: MediaRow, choice: GroupChoice, index: EpisodeIndex): Episode[] {
    if (row.manualEpisode) {
        const episode = index.byId.get(row.manualEpisode)
        return episode ? [episode] : []
    }
    if (row.airDate) {
        const episode = index.byDate.get(row.airDate)
        return episode ? [episode] : []
    }
    const season = choice.order === 'absolute' && row.season !== 0 ? 1 : row.season
    const numbers = choice.order === 'absolute' && row.absolute !== null ? [row.absolute] : row.episodes
    const found = numbers.map(number => index.byPosition.get(`${season}:${number}`))
    return found.every(episode => episode !== undefined) ? found : []
}
