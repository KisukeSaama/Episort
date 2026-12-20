import type { ConfirmAnswer, ConfirmKind, Preferences } from '../shared/model.ts'

type Language = Preferences['language']

/** The options of one native message box, and what each of its buttons answers. */
export interface ConfirmBox {
    type: 'question' | 'warning'
    title: string
    message: string
    detail: string
    buttons: string[]
    answers: ConfirmAnswer[]
    defaultId: number
    cancelId: number
    noLink: true
}

export const confirmKinds: readonly ConfirmKind[] = ['restart-analysis', 'run-deletions', 'clear-history', 'disconnect', 'apply-scope', 'close-during-sort']

/** Longest name a message box shows; a longer one is cut with an ellipsis. */
export const nameLimit = 60

/** The few values a renderer may give with a kind: checked here, the renderer being untrusted. */
interface Values { count: number; remote: boolean; name: string; all: boolean; group: boolean; sequence: boolean }

function valuesOf(input: unknown): Values {
    const raw = input && typeof input === 'object' ? input as Record<string, unknown> : {}
    const count = typeof raw.count === 'number' && Number.isSafeInteger(raw.count) && raw.count >= 0 ? Math.min(raw.count, 10_000_000) : 0
    const flag = (value: unknown) => value === true
    return { count, remote: flag(raw.remote), name: shortName(raw.name), all: flag(raw.all), group: flag(raw.group), sequence: flag(raw.sequence) }
}

/** A name for a sentence: one line, no control characters, at most nameLimit characters. */
export function shortName(value: unknown): string {
    if (typeof value !== 'string') return ''
    const line = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/gu, ' ').replace(/\s+/gu, ' ').trim()
    const characters = [...line]
    return characters.length > nameLimit ? characters.slice(0, nameLimit - 1).join('').trimEnd() + '…' : line
}

const numberIn = (language: Language, value: number) => new Intl.NumberFormat(language === 'fr' ? 'fr-FR' : 'en-GB').format(value)

/**
 * The text and buttons of a confirmation, built in main from a fixed kind so a page can never word a box itself.
 * Destructive kinds are warnings whose default button keeps things as they are; the others are questions.
 * Returns null for an unknown kind.
 */
export function confirmBox(kind: unknown, details: unknown, language: Language): ConfirmBox | null {
    if (typeof kind !== 'string' || !(confirmKinds as readonly string[]).includes(kind)) return null
    const fr = language === 'fr'
    const value = valuesOf(details)
    const count = numberIn(language, value.count)
    const one = value.count === 1
    const box = (type: ConfirmBox['type'], message: string, detail: string, buttons: [string, ConfirmAnswer][], defaultId: number): ConfirmBox => ({
        type, title: 'Episort', message, detail, buttons: buttons.map(([label]) => label), answers: buttons.map(([, answer]) => answer),
        defaultId, cancelId: buttons.findIndex(([, answer]) => answer === 'cancel'), noLink: true,
    })
    const lost = fr ? 'Vos corrections, vos réponses et le plan de l’analyse en cours seront perdus.'
        : 'Your corrections, your answers and the plan of the current analysis will be lost.'
    switch (kind as ConfirmKind) {
        case 'restart-analysis':
            return box('warning', fr ? 'Recommencer l’analyse ?' : 'Start the analysis again?', lost,
                [[fr ? 'Recommencer' : 'Start again', 'confirm'], [fr ? 'Rester ici' : 'Stay here', 'cancel']], 1)
        case 'run-deletions': {
            const message = fr ? (one ? 'Retirer 1 fichier et lancer le tri ?' : `Retirer ${count} fichiers et lancer le tri ?`)
                : (one ? 'Remove 1 file and start sorting?' : `Remove ${count} files and start sorting?`)
            const detail = value.remote
                ? (fr ? (one ? 'Ce fichier sera supprimé définitivement du serveur.' : 'Ces fichiers seront supprimés définitivement du serveur.')
                    : (one ? 'This file will be deleted for good from the server.' : 'These files will be deleted for good from the server.'))
                : (fr ? (one ? 'Ce fichier ira à la corbeille, d’où il peut encore être récupéré.' : 'Ces fichiers iront à la corbeille, d’où ils peuvent encore être récupérés.')
                    : (one ? 'This file goes to the trash, where it can still be recovered.' : 'These files go to the trash, where they can still be recovered.'))
            return box('warning', message, detail, [[fr ? 'Retirer et trier' : 'Remove and sort', 'confirm'], [fr ? 'Annuler' : 'Cancel', 'cancel']], 1)
        }
        case 'clear-history':
            return box('warning', fr ? 'Vider l’historique ?' : 'Clear the history?',
                fr ? 'Ces tris ne pourront plus être restaurés ni repris. Aucun fichier n’est modifié.'
                    : 'These sorts can no longer be restored or resumed. No file is changed.',
                [[fr ? 'Vider l’historique' : 'Clear history', 'confirm'], [fr ? 'Annuler' : 'Cancel', 'cancel']], 1)
        case 'disconnect': {
            const message = value.name ? (fr ? `Se déconnecter de ${value.name} ?` : `Disconnect from ${value.name}?`) : (fr ? 'Se déconnecter du serveur ?' : 'Disconnect from the server?')
            return box('warning', message, lost, [[fr ? 'Se déconnecter' : 'Disconnect', 'confirm'], [fr ? 'Rester connecté' : 'Stay connected', 'cancel']], 1)
        }
        case 'apply-scope': {
            const buttons: [string, ConfirmAnswer][] = []
            if (value.all) buttons.push([fr ? (one ? 'Appliquer à 1 fichier' : `Appliquer aux ${count} fichiers`) : (one ? 'Apply to 1 file' : `Apply to all ${count} files`), 'all'])
            if (value.group) buttons.push([fr ? 'Seulement ce groupe' : 'Only this group', 'group'])
            buttons.push([fr ? 'Annuler' : 'Cancel', 'cancel'])
            const detail = value.sequence
                ? (value.name
                    ? (fr ? `Attribuer les épisodes de ${value.name} à tous les fichiers sélectionnés, ou seulement à ceux de son groupe ?`
                        : `Assign the episodes of ${value.name} to every selected file, or only to the files of its group?`)
                    : (fr ? 'Attribuer ces épisodes à tous les fichiers sélectionnés, ou seulement à ceux de ce groupe ?'
                        : 'Assign these episodes to every selected file, or only to the files of this group?'))
                : (fr ? 'Appliquer cette identité et cet ordre à tous les fichiers sélectionnés, ou seulement à ceux de ce groupe ?'
                    : 'Apply this identity and episode order to every selected file, or only to the files of this group?')
            // The group is the narrower, expected answer: it leads when it is offered.
            const preferred = buttons.findIndex(([, answer]) => answer === 'group')
            return box('question', fr ? 'Les fichiers sélectionnés appartiennent à plusieurs groupes' : 'The selected files span several groups', detail,
                buttons, preferred >= 0 ? preferred : 0)
        }
        case 'close-during-sort':
            return box('question', fr ? 'Episort déplace encore des fichiers.' : 'Episort is still moving files.',
                fr ? 'Fermer maintenant laisserait le tri à moitié fait. Episort peut se fermer tout seul dès que le tri est terminé.'
                    : 'Closing now would leave the sort half done. Episort can close by itself as soon as the sort ends.',
                [[fr ? 'Fermer à la fin du tri' : 'Close when the sort ends', 'confirm'], [fr ? 'Garder ouvert' : 'Keep open', 'cancel']], 0)
    }
}

/**
 * The button a test run presses instead of the user (EPISORT_TEST_DIALOG_ANSWER, development builds only): confirm
 * presses the default button, or the first one that does not cancel when the default cancels; cancel presses cancel.
 */
export function testResponse(box: ConfirmBox, answer: string): number | null {
    if (answer === 'cancel') return box.cancelId
    if (answer !== 'confirm') return null
    if (box.defaultId !== box.cancelId) return box.defaultId
    const first = box.answers.findIndex(value => value !== 'cancel')
    return first >= 0 ? first : box.cancelId
}
