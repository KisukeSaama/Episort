// Every application command, defined once: its menu, its label in both languages, its shortcut. The in-title-bar
// menubar, the sidebar, the keyboard and the native application menu all read this list.

export type Language = 'en' | 'fr'
export type Text = { readonly en: string; readonly fr: string }

export type MenuId = 'file' | 'edit' | 'view' | 'sort' | 'help'

export type CommandId =
    | 'file.addFolders' | 'file.addFiles' | 'file.chooseDestination' | 'file.connectServer' | 'file.reanalyse' | 'file.quit'
    | 'edit.undoAnswer' | 'edit.cut' | 'edit.copy' | 'edit.paste' | 'edit.selectAll' | 'edit.find'
    | 'view.sort' | 'view.history' | 'view.settings' | 'view.sidebar' | 'view.files' | 'view.zoomIn' | 'view.zoomOut' | 'view.zoomReset' | 'view.fullscreen'
    | 'sort.modeSeries' | 'sort.modeMovies' | 'sort.validate' | 'sort.run' | 'sort.restoreLast'
    | 'help.shortcuts' | 'help.docs' | 'help.issue' | 'help.notes' | 'help.logs' | 'help.updates' | 'help.about'

export interface Command {
    id: CommandId
    menu: MenuId
    label: Text
    /** Shortcuts in display form ("Ctrl+O"); the first one is shown in menus and tooltips. */
    keys?: readonly string[]
    /** Why the command is unavailable, shown in the tooltip of a disabled item. */
    unavailable?: Text
    /** Standard text editing: the platform runs it on the focused field (the native menu uses the role). */
    role?: 'cut' | 'copy' | 'paste' | 'selectAll'
    /** A rule is drawn above this item. */
    group?: boolean
}

/** Menus in menubar order. "&" marks the mnemonic letter (Alt+letter opens the menu). */
export const menus: readonly { id: MenuId; label: Text }[] = [
    { id: 'file', label: { en: '&File', fr: '&Fichier' } },
    { id: 'edit', label: { en: '&Edit', fr: 'É&dition' } },
    { id: 'view', label: { en: '&View', fr: '&Affichage' } },
    { id: 'sort', label: { en: '&Sort', fr: '&Tri' } },
    { id: 'help', label: { en: '&Help', fr: 'Aid&e' } },
]

export const commands: readonly Command[] = [
    { id: 'file.addFolders', menu: 'file', label: { en: 'Add folders…', fr: 'Ajouter des dossiers…' }, keys: ['Ctrl+O'],
        unavailable: { en: 'Unavailable during an analysis or a sort.', fr: 'Indisponible pendant une analyse ou un tri.' } },
    { id: 'file.addFiles', menu: 'file', label: { en: 'Add files…', fr: 'Ajouter des fichiers…' }, keys: ['Ctrl+Shift+O'],
        unavailable: { en: 'Unavailable during an analysis or a sort.', fr: 'Indisponible pendant une analyse ou un tri.' } },
    { id: 'file.chooseDestination', menu: 'file', label: { en: 'Choose where to sort…', fr: 'Choisir où ranger…' },
        unavailable: { en: 'Add folders or files first.', fr: 'Ajoutez d’abord des dossiers ou des fichiers.' } },
    { id: 'file.connectServer', menu: 'file', label: { en: 'Connect to a server…', fr: 'Se connecter à un serveur…' }, group: true },
    { id: 'file.reanalyse', menu: 'file', label: { en: 'Analyse again', fr: 'Relancer l’analyse' }, keys: ['F5', 'Ctrl+R'], group: true,
        unavailable: { en: 'Choose a folder first, and wait for the current step to end.', fr: 'Choisissez d’abord un dossier et attendez la fin de l’étape en cours.' } },
    { id: 'file.quit', menu: 'file', label: { en: 'Quit', fr: 'Quitter' }, keys: ['Ctrl+Q'], group: true },

    { id: 'edit.undoAnswer', menu: 'edit', label: { en: 'Undo last answer', fr: 'Annuler la dernière réponse' }, keys: ['Ctrl+Z'],
        unavailable: { en: 'No answer to take back in this plan.', fr: 'Aucune réponse à reprendre dans ce plan.' } },
    { id: 'edit.cut', menu: 'edit', label: { en: 'Cut', fr: 'Couper' }, keys: ['Ctrl+X'], role: 'cut', group: true },
    { id: 'edit.copy', menu: 'edit', label: { en: 'Copy', fr: 'Copier' }, keys: ['Ctrl+C'], role: 'copy' },
    { id: 'edit.paste', menu: 'edit', label: { en: 'Paste', fr: 'Coller' }, keys: ['Ctrl+V'], role: 'paste' },
    { id: 'edit.selectAll', menu: 'edit', label: { en: 'Select all', fr: 'Tout sélectionner' }, keys: ['Ctrl+A'], role: 'selectAll' },
    { id: 'edit.find', menu: 'edit', label: { en: 'Find', fr: 'Rechercher' }, keys: ['Ctrl+F'], group: true,
        unavailable: { en: 'This screen has no search field.', fr: 'Cet écran n’a pas de champ de recherche.' } },

    { id: 'view.sort', menu: 'view', label: { en: 'Sort', fr: 'Trier' }, keys: ['Ctrl+Shift+1'] },
    { id: 'view.history', menu: 'view', label: { en: 'History', fr: 'Historique' }, keys: ['Ctrl+Shift+2', 'Ctrl+H'] },
    { id: 'view.settings', menu: 'view', label: { en: 'Settings', fr: 'Paramètres' }, keys: ['Ctrl+,', 'Ctrl+Shift+3'] },
    { id: 'view.sidebar', menu: 'view', label: { en: 'Show or hide the sidebar', fr: 'Afficher ou masquer la barre latérale' }, keys: ['Ctrl+B'], group: true,
        unavailable: { en: 'The window is too narrow: the sidebar stays as icons.', fr: 'La fenêtre est trop étroite : la barre reste en icônes.' } },
    { id: 'view.files', menu: 'view', label: { en: 'File details', fr: 'Détail des fichiers' },
        unavailable: { en: 'Available once a folder is analysed.', fr: 'Disponible une fois un dossier analysé.' } },
    { id: 'view.zoomIn', menu: 'view', label: { en: 'Zoom in', fr: 'Zoom avant' }, keys: ['Ctrl+=', 'Ctrl++'], group: true },
    { id: 'view.zoomOut', menu: 'view', label: { en: 'Zoom out', fr: 'Zoom arrière' }, keys: ['Ctrl+-'] },
    { id: 'view.zoomReset', menu: 'view', label: { en: 'Actual size', fr: 'Taille réelle' }, keys: ['Ctrl+0'] },
    { id: 'view.fullscreen', menu: 'view', label: { en: 'Full screen', fr: 'Plein écran' }, keys: ['F11'], group: true },

    { id: 'sort.modeSeries', menu: 'sort', label: { en: 'Series mode', fr: 'Mode Séries' }, keys: ['Ctrl+1'],
        unavailable: { en: 'Unavailable during an analysis or a sort.', fr: 'Indisponible pendant une analyse ou un tri.' } },
    { id: 'sort.modeMovies', menu: 'sort', label: { en: 'Films mode', fr: 'Mode Films' }, keys: ['Ctrl+2'],
        unavailable: { en: 'Unavailable during an analysis or a sort.', fr: 'Indisponible pendant une analyse ou un tri.' } },
    { id: 'sort.validate', menu: 'sort', group: true, label: { en: 'Confirm the groups', fr: 'Valider les groupes' },
        unavailable: { en: 'Available on the series and films found, once every question is answered or skipped.', fr: 'Disponible sur les séries et films trouvés, une fois les questions traitées.' } },
    { id: 'sort.run', menu: 'sort', label: { en: 'Start sorting…', fr: 'Lancer le tri…' },
        unavailable: { en: 'Available on the exact plan, once nothing blocks it.', fr: 'Disponible sur le plan exact, quand rien ne le bloque.' } },
    { id: 'sort.restoreLast', menu: 'sort', label: { en: 'Restore the last sort…', fr: 'Restaurer le dernier tri…' }, group: true,
        unavailable: { en: 'No sort can be restored.', fr: 'Aucun tri ne peut être restauré.' } },

    { id: 'help.shortcuts', menu: 'help', label: { en: 'Keyboard shortcuts', fr: 'Raccourcis clavier' }, keys: ['F1', 'Ctrl+/'] },
    { id: 'help.docs', menu: 'help', label: { en: 'Documentation', fr: 'Documentation' } },
    { id: 'help.issue', menu: 'help', label: { en: 'Report a problem', fr: 'Signaler un problème' } },
    { id: 'help.notes', menu: 'help', label: { en: 'Release notes', fr: 'Notes de version' } },
    { id: 'help.logs', menu: 'help', label: { en: 'Open the logs folder', fr: 'Ouvrir le dossier des journaux' } },
    { id: 'help.updates', menu: 'help', label: { en: 'Check for updates', fr: 'Rechercher les mises à jour' }, group: true },
    { id: 'help.about', menu: 'help', label: { en: 'About Episort', fr: 'À propos d’Episort' } },
]

/**
 * Keys of every table (files, plan, history, results), handled by the table itself rather than as commands. Listed in
 * the keyboard shortcuts window.
 */
export const tableKeys: readonly { keys: readonly string[]; label: Text }[] = [
    { keys: ['Up', 'Down', 'PageUp', 'PageDown', 'Home', 'End'], label: { en: 'Move between rows', fr: 'Aller d’une ligne à l’autre' } },
    { keys: ['Space', 'Ctrl+Click'], label: { en: 'Select or unselect a row', fr: 'Sélectionner ou désélectionner une ligne' } },
    { keys: ['Shift+Up', 'Shift+Click'], label: { en: 'Select a range', fr: 'Sélectionner une plage' } },
    { keys: ['Ctrl+A', 'Esc'], label: { en: 'Select every visible row, clear the selection', fr: 'Sélectionner les lignes visibles, effacer la sélection' } },
    { keys: ['Enter'], label: { en: 'Open the row', fr: 'Ouvrir la ligne' } },
    { keys: ['Ctrl+C'], label: { en: 'Copy the paths of the selection', fr: 'Copier les chemins de la sélection' } },
    { keys: ['Delete'], label: { en: 'Leave out or ignore the selection', fr: 'Laisser de côté ou ignorer la sélection' } },
    { keys: ['Shift+F10'], label: { en: 'Menu of the selection', fr: 'Menu de la sélection' } },
    { keys: ['Ctrl+F'], label: { en: 'Search the table', fr: 'Rechercher dans le tableau' } },
    { keys: ['Up', 'Ctrl+Left', 'Ctrl+Right'], label: { en: 'From the first row, reach the headers; widen or narrow a column', fr: 'Depuis la première ligne, atteindre les en-têtes ; élargir ou réduire une colonne' } },
]

/** The only pages the Help menu opens in the browser. Main refuses any other address. */
export const externalLinks = {
    'help.docs': 'https://github.com/KisukeSaama/Episort#readme',
    'help.issue': 'https://github.com/KisukeSaama/Episort/issues',
    'help.notes': 'https://github.com/KisukeSaama/Episort/releases',
} as const satisfies Partial<Record<CommandId, string>>

/** The one other request main accepts from window.open: open the folder of Episort's settings and logs. */
export const openLogsUrl = 'episort-command:open-logs'

export function command(id: CommandId): Command {
    const found = commands.find(item => item.id === id)
    if (!found) throw new Error(`Unknown command ${id}`)
    return found
}

/** A menu label without its "&" marker, and the letter it marks (lower case). */
export function mnemonic(label: string): { text: string; letter: string | null; index: number } {
    const index = label.indexOf('&')
    if (index < 0 || index === label.length - 1) return { text: label, letter: null, index: -1 }
    return { text: label.slice(0, index) + label.slice(index + 1), letter: label[index + 1]!.toLocaleLowerCase(), index }
}

export interface KeyCombo { key: string; ctrl: boolean; shift: boolean; alt: boolean }

const named: Record<string, string> = { Left: 'ArrowLeft', Right: 'ArrowRight', Up: 'ArrowUp', Down: 'ArrowDown', Enter: 'Enter', Esc: 'Escape' }

/** "Ctrl+Shift+O" as a combo matched against KeyboardEvent.key. "Ctrl++" is Ctrl and the plus key. */
export function parseKeys(keys: string): KeyCombo {
    const parts = keys.endsWith('++') ? [...keys.slice(0, -2).split('+'), '+'] : keys.split('+')
    const key = parts.pop()!
    return { key: named[key] ?? (key.length === 1 ? key.toLowerCase() : key), ctrl: parts.includes('Ctrl'), shift: parts.includes('Shift'), alt: parts.includes('Alt') }
}

/** Electron accelerator of a display shortcut: Ctrl becomes CmdOrCtrl, "+" and "=" keep their names. */
export function accelerator(keys: string): string {
    const combo = parseKeys(keys)
    const key = combo.key === '+' ? 'Plus' : combo.key.length === 1 ? combo.key.toUpperCase() : combo.key.replace('Arrow', '')
    return [combo.ctrl ? 'CmdOrCtrl' : '', combo.alt ? 'Alt' : '', combo.shift ? 'Shift' : '', key].filter(Boolean).join('+')
}

/** Shortcut as shown to the reader of a language. */
export function displayKeys(keys: string, language: Language): string {
    if (language !== 'fr') return keys
    return keys.replace('Enter', 'Entrée').replace('Esc', 'Échap').replace('Shift', 'Maj').replace('Space', 'Espace').replace('Delete', 'Suppr')
        .replace('PageUp', 'Pg préc').replace('PageDown', 'Pg suiv').replace('Home', 'Début').replace('End', 'Fin').replace('Click', 'clic')
        .replace(/\bUp\b/u, 'Haut').replace(/\bDown\b/u, 'Bas').replace(/\bLeft\b/u, 'Gauche').replace(/\bRight\b/u, 'Droite')
}

/** What the enabled state of a command depends on, read from the application state. */
export interface CommandContext {
    page: 'workflow' | 'history' | 'settings'
    step: 'files' | 'plan' | 'result'
    connected: boolean
    inputSelected: boolean
    scanning: boolean
    analysed: boolean
    busy: boolean
    running: boolean
    narrow: boolean
    /** The plan has answers that "Undo last answer" can take back. */
    answers: number
    /** A screen registered a handler for this command and says it can run now (validate, run). */
    handled: ReadonlySet<CommandId>
    restorable: boolean
    /** The screen shows a search field. */
    search: boolean
    /** What the analysis sorts. */
    mode: 'series' | 'movies'
}

/** Whether a command can run now. Commands that act on a screen are enabled by that screen only. */
export function enabled(id: CommandId, context: CommandContext): boolean {
    switch (id) {
        case 'file.addFolders': case 'file.addFiles': return !context.running && !context.scanning
        case 'file.chooseDestination': return context.connected && context.inputSelected && !context.running && !context.scanning
        case 'sort.modeSeries': case 'sort.modeMovies': return !context.running && !context.scanning && !context.busy
        case 'file.reanalyse': return context.connected && context.inputSelected && !context.scanning && !context.busy && !context.running
        case 'edit.undoAnswer': return context.step === 'plan' && context.answers > 0 && !context.busy && !context.running
        case 'view.sidebar': return !context.narrow
        case 'view.files': return context.analysed && !context.running
        case 'sort.restoreLast': return context.restorable && !context.busy && !context.running
        case 'edit.find': return context.search
        case 'sort.validate': case 'sort.run': return context.handled.has(id)
        default: return true
    }
}

/** The state of a command shown as a choice (the two modes): checked or not; null for ordinary commands. */
export function checked(id: CommandId, context: Pick<CommandContext, 'mode'>): boolean | null {
    if (id === 'sort.modeSeries') return context.mode === 'series'
    if (id === 'sort.modeMovies') return context.mode === 'movies'
    return null
}
