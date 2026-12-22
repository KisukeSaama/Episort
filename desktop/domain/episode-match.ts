import type { Episode, GroupChoice, MediaRow, SeriesDetails } from '../shared/model.ts'

export function fileChoiceKey(path: string): string {
    return JSON.stringify(['file', path])
}

export function choiceForRow(choices: ReadonlyMap<string, GroupChoice>, row: MediaRow): GroupChoice | undefined {
    return choices.get(fileChoiceKey(row.path)) ?? choices.get(row.group)
}

export { nameDestination, relativeTarget, sanitizeComponent } from './naming.ts'

export interface EpisodeIndex {
    byPosition: Map<string, Episode>
    byDate: Map<string, Episode>
    byId: Map<number, Episode>
    /** Episodes by their aired season/number, when the order came from an episode group. */
    byAired: Map<string, Episode>
}

export function indexEpisodes(episodes: Episode[]): EpisodeIndex {
    const byPosition = new Map<string, Episode>()
    const byDate = new Map<string, Episode>()
    const duplicateDates = new Set<string>()
    const byId = new Map<number, Episode>()
    const byAired = new Map<string, Episode>()
    for (const episode of episodes) {
        byPosition.set(`${episode.season}:${episode.number}`, episode)
        byId.set(episode.id, episode)
        if (episode.aired) byAired.set(`${episode.aired.season}:${episode.aired.number}`, episode)
        if (episode.date) {
            if (byDate.has(episode.date) || duplicateDates.has(episode.date)) {
                duplicateDates.add(episode.date)
                byDate.delete(episode.date)
            } else byDate.set(episode.date, episode)
        }
    }
    return { byPosition, byDate, byId, byAired }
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
    if (choice.order === 'absolute' && row.season !== 0) {
        if (row.absolute !== null) return lookup(index.byPosition, 1, [row.absolute])
        // A name such as S02E01 is an aired position: translate it, never read its 01 as absolute episode 1.
        if (index.byAired.size && row.season !== null) return lookup(index.byAired, row.season, row.episodes)
        return row.season === null || row.season === 1 ? lookup(index.byPosition, 1, row.episodes) : []
    }
    return lookup(index.byPosition, row.season, row.episodes)
}

function lookup(map: Map<string, Episode>, season: number | null, numbers: number[]): Episode[] {
    const found = numbers.map(number => map.get(`${season}:${number}`))
    return found.length && found.every(episode => episode !== undefined) ? found : []
}
