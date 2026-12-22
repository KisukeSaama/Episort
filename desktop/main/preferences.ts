import type { Preferences, RemoteProfile } from '../shared/model.ts'

/** Settings the workspace host may change through main. */
export interface SettingsChange {
    workspace?: Preferences['workspace']
    lastLocalFolder?: string | null
    remote?: RemoteProfile | null
}

/** Strips what the renderer never needs (the retired theme). */
export function publicPreferences(preferences: Preferences): Preferences {
    const { theme: _theme, ...rest } = preferences
    return rest
}
