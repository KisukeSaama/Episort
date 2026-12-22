import type { GroupChoice, MediaRow, SeriesDetails } from '../../shared/model.ts'
import { choiceForRow, fileChoiceKey } from '../../domain/episode-match.ts'

export interface ChoiceState {
    choices: ReadonlyMap<string, GroupChoice>
    details: ReadonlyMap<string, SeriesDetails>
}

export interface ChoiceChange {
    choices: Map<string, GroupChoice>
    details: Map<string, SeriesDetails>
    patches: Map<string, Partial<MediaRow>>
}

/**
 * Applies an identity and episode order to a group, or to some files of it. Manual episode picks are
 * kept when the identity and order stay the same, and cleared otherwise.
 */
export function applyChoice(
    rows: readonly MediaRow[], state: ChoiceState, choice: GroupChoice, details: SeriesDetails,
    paths?: readonly string[], assignments?: ReadonlyMap<string, number>,
): ChoiceChange {
    const keys = paths ? paths.map(fileChoiceKey) : [choice.group]
    const targets = paths && new Set(paths)
    const replaced: string[] = []
    const patches = new Map<string, Partial<MediaRow>>()
    for (const row of rows) {
        if (targets ? !targets.has(row.path) : row.group !== choice.group) continue
        const previous = choiceForRow(state.choices, row)
        const manualEpisode = assignments?.get(row.path)
        if (manualEpisode !== undefined) patches.set(row.path, { manualEpisode })
        else if (row.manualEpisode && (previous?.identity.id !== choice.identity.id || previous.identity.kind !== choice.identity.kind
            || previous.episodeGroup !== choice.episodeGroup || previous.order !== choice.order)) patches.set(row.path, { manualEpisode: 0 })
        if (!paths) replaced.push(fileChoiceKey(row.path))
    }
    const choices = new Map(state.choices)
    const nextDetails = new Map(state.details)
    for (const key of replaced) { choices.delete(key); nextDetails.delete(key) }
    for (const key of keys) { choices.set(key, { ...choice, group: key }); nextDetails.set(key, details) }
    return { choices, details: nextDetails, patches }
}

/** Removes the identity that applies to a row (its own or its group's). */
export function removeChoice(rows: readonly MediaRow[], state: ChoiceState, row: MediaRow): ChoiceChange {
    const own = fileChoiceKey(row.path)
    const key = state.choices.has(own) ? own : row.group
    const patches = new Map<string, Partial<MediaRow>>()
    for (const item of rows) {
        if (item.manualEpisode && choiceForRow(state.choices, item)?.group === key) patches.set(item.path, { manualEpisode: 0 })
    }
    const choices = new Map(state.choices)
    const details = new Map(state.details)
    choices.delete(key)
    details.delete(key)
    return { choices, details, patches }
}

export function removeGroupChoice(state: ChoiceState, group: string): Omit<ChoiceChange, 'patches'> {
    const choices = new Map(state.choices)
    const details = new Map(state.details)
    choices.delete(group)
    details.delete(group)
    return { choices, details }
}

/** Keeps only the choices whose group or file still exists after validation. */
export function retainChoices(rows: readonly MediaRow[], state: ChoiceState): Omit<ChoiceChange, 'patches'> {
    const keys = new Set(rows.flatMap(row => [row.group, fileChoiceKey(row.path)]))
    return {
        choices: new Map([...state.choices].filter(([key]) => keys.has(key))),
        details: new Map([...state.details].filter(([key]) => keys.has(key))),
    }
}
