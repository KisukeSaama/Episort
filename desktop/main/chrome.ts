import type { Preferences } from '../shared/model.ts'

/** The top bar of every window, --titlebar in app.css and panel.css: 38 px including its 1 px bottom rule. */
export const titleBarHeight = 38

/**
 * Window colors before the renderer paints, from DESIGN.md: --canvas behind the page and the top bar (the title bar
 * shares the page background) and --text for the caption buttons drawn by the title bar overlay. The overlay stops
 * 1 px above the bottom of the bar: the system paints it over the page, so a full-height overlay would hide the rule
 * under the caption buttons. The pixel row between them is the page's own canvas, the same colour: no seam at any scale.
 */
export function chrome(dark: boolean): { theme: 'dark' | 'light'; canvas: string; overlay: { color: string; symbolColor: string; height: number } } {
    const height = titleBarHeight - 1
    return dark
        ? { theme: 'dark', canvas: '#141519', overlay: { color: '#141519', symbolColor: '#eceef1', height } }
        : { theme: 'light', canvas: '#f7f8fa', overlay: { color: '#f7f8fa', symbolColor: '#14161a', height } }
}

type Language = Preferences['language']

export function dialogText(language: Language): { files: string; folder: string; folders: string; videos: string } {
    return language === 'fr'
        ? { files: 'Ajouter des fichiers', folder: 'Charger un dossier', folders: 'Ajouter des dossiers', videos: 'Fichiers vidéo' }
        : { files: 'Add files', folder: 'Load folder', folders: 'Add folders', videos: 'Video files' }
}

export function startupFailure(language: Language): string {
    return language === 'fr'
        ? 'Episort n’a pas pu démarrer. Vérifiez la configuration de l’application, puis réessayez.'
        : 'Episort could not start. Check the application configuration and try again.'
}
