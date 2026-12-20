import english from '../../assets/i18n/messages.properties?raw'
import french from '../../assets/i18n/messages_fr.properties?raw'
import type { Preferences } from '../shared/model.ts'

function dictionary(source: string): Map<string, string> {
    return new Map(source.split(/\r?\n/u).flatMap(line => {
        const index = line.indexOf('=')
        if (index < 0 || line.trimStart().startsWith('#')) return []
        return [[line.slice(0, index).trim(), line.slice(index + 1).replace(/\\u([\da-f]{4})/giu, (_, raw: string) => String.fromCharCode(parseInt(raw, 16)))]]
    }))
}

const dictionaries = { en: dictionary(english), fr: dictionary(french) }
export type Translate = (key: string, ...args: string[]) => string

export function translator(language: Preferences['language']): Translate {
    return (key, ...args) => (dictionaries[language].get(key) ?? dictionaries.en.get(key) ?? key)
        .replace(/\{(\d+)\}/gu, (token, index: string) => args[Number(index)] ?? token)
}

export type Localize = (en: string, fr: string) => string

const messages: Record<string, readonly [string, string]> = {
    WORKSPACE_UNAVAILABLE: ['Choose an available workspace.', 'Choisissez un espace de travail accessible.'],
    INPUT_FOLDER_REQUIRED: ['Load a folder or some files from the workspace.', 'Chargez un dossier ou des fichiers depuis l’espace de travail.'],
    FOLDER_UNAVAILABLE: ['The folder is unavailable.', 'Le dossier est inaccessible.'],
    LINK_INVALID: ['The Episort link is invalid.', 'Le lien Episort est invalide.'],
    LINK_SELECTION_UNAVAILABLE: ['A file named in the link is unavailable.', 'Un fichier indiqué dans le lien est inaccessible.'],
    WORKSPACE_BUSY: ['Wait for the current operation to finish.', 'Attendez la fin de l’opération en cours.'],
    SFTP_DISCONNECTED: ['SFTP disconnected.', 'Connexion SFTP fermée.'],
    SFTP_CONNECTION_FAILED: ['SFTP connection failed.', 'La connexion SFTP a échoué.'],
    SFTP_HOST_KEY_CHANGED: ['The server host key differs from the saved key.', 'La clé du serveur diffère de la clé enregistrée.'],
    SFTP_PROFILE_INVALID: ['Check the SFTP profile fields.', 'Vérifiez les champs du profil SFTP.'],
    CREDENTIAL_PROTECTION_UNAVAILABLE: ['Windows credential protection is unavailable.', 'La protection des identifiants Windows est indisponible.'],
    SCAN_CANCELLED: ['Scan cancelled.', 'Analyse annulée.'],
    STALE_SCAN: ['Run the scan again.', 'Relancez l’analyse.'],
    PATTERN_INVALID: ['Check the values in the pattern.', 'Vérifiez les valeurs du motif.'],
    PATTERN_NOT_VALIDATED: ['Validate the pattern first.', 'Validez d’abord le motif.'],
    PLAN_NOT_VALIDATED: ['Review the exact plan again.', 'Revoyez le plan exact.'],
    PLAN_BLOCKED: ['The plan has no executable operations or contains conflicts.', 'Le plan est vide ou comporte des conflits.'],
    STALE_PLAN: ['The workspace or review has changed.', 'L’espace de travail ou la revue a changé.'],
    FILE_CONFLICT: ['A source or destination changed after review.', 'Une source ou une destination a changé après la revue.'],
    FOLDER_CONTENTS_CHANGED: ['The contents of the folder changed after review.', 'Le contenu du dossier a changé après la revue.'],
    FILE_UNAVAILABLE: ['The file is unavailable.', 'Le fichier est inaccessible.'],
    SOURCE_CHANGED: ['Source changed', 'Source modifiée'],
    DUPLICATE_DESTINATION: ['Duplicate destination', 'Destination en double'],
    DUPLICATE_MEDIA: ['Duplicate media', 'Média en double'],
    DESTINATION_FILE_EXISTS: ['Destination exists', 'La destination existe'],
    MEDIA_ALREADY_IN_LIBRARY: ['Already in library', 'Déjà dans la bibliothèque'],
    PATH_TOO_LONG: ['Path too long', 'Chemin trop long'],
    UNSAFE_PATH: ['Unsafe or blocked path', 'Chemin interdit ou bloqué'],
    SKIPPED: ['Skipped', 'Ignoré'],
    TMDB_UNASSIGNED: ['TMDB identity missing', 'Identité TMDB manquante'],
    EPISODE_UNASSIGNED: ['Episode unmatched', 'Épisode sans correspondance'],
    ALREADY_SORTED: ['Already in place', 'Déjà en place'],
    ROLLBACK_UNAVAILABLE: ['Restore is unavailable for this run and workspace.', 'La restauration est indisponible pour cette opération et cet espace de travail.'],
    RECOVERY_REQUIRED: ['The interrupted move could not be reconciled.', 'Le déplacement interrompu requiert une vérification manuelle.'],
    RESUME_UNAVAILABLE: ['There is no resumable plan for this run and workspace.', 'Aucun plan à reprendre pour cette opération et cet espace de travail.'],
    JANUS_NOT_CONFIGURED: ['Janus is not configured.', 'Janus n’est pas configuré.'],
    JANUS_UNAVAILABLE: ['Janus is unreachable.', 'Janus est inaccessible.'],
    TMDB_CONNECTED: ['TMDB connection verified.', 'Connexion à TMDB vérifiée.'],
    TMDB_RESPONSE_INVALID: ['TMDB returned an invalid response.', 'TMDB a renvoyé une réponse invalide.'],
    OPERATION_FAILED: ['The operation failed.', 'L’opération a échoué.'],
    FOLDER_TITLE_MISMATCH: ['File and folder titles differ', 'Titres du fichier et du dossier différents'],
    MISSING_TITLE: ['Missing title', 'Titre manquant'],
    ASSUMED_SEASON: ['Assumed season', 'Saison supposée'],
    SEASON_FROM_FOLDER: ['Season from folder', 'Saison déduite du dossier'],
    SPECIAL_EPISODE: ['Special episode', 'Épisode spécial'],
    MULTI_EPISODE: ['Multiple episodes', 'Plusieurs épisodes'],
    EXTRA_MATERIAL: ['Extra material', 'Bonus'],
    DATE_BASED_EPISODE: ['Date-based episode', 'Épisode daté'],
    AMBIGUOUS_ABSOLUTE_NUMBER: ['Ambiguous absolute number', 'Numéro absolu ambigu'],
    CONFLICTING_MARKERS: ['Conflicting episode markers', 'Marqueurs d’épisode contradictoires'],
    IMPLAUSIBLE_YEAR: ['Implausible year', 'Année improbable'],
    AMBIGUOUS_YEAR: ['Ambiguous year', 'Année ambiguë'],
    MULTI_PART_FILE: ['Multi-part file', 'Fichier en plusieurs parties'],
    OUT_OF_RANGE_NUMBER: ['Number out of range', 'Numéro hors limites'],
    NUMERIC_TITLE: ['Numeric title', 'Titre numérique'],
    NO_EPISODE_TITLE: ['Missing episode title', 'Titre d’épisode manquant'],
    UNUSABLE_NAME: ['Unusable filename', 'Nom de fichier inutilisable'],
}

export function errorMessage(error: unknown, localize: Localize): string {
    const raw = typeof error === 'string' ? error : error instanceof Error ? error.message.replace(/^.*?Error:\s+/u, '') : ''
    const message = messages[raw]
    if (message) return localize(...message)
    if (/^TMDB_HTTP_429(?:$| \()/u.test(raw)) return localize(
        'The TMDB request limit was reached. Some matches may be missing. Try again after the gateway cooldown.',
        'La limite de requêtes TMDB a été atteinte. Certaines correspondances restent à rechercher. Réessaie après la période d’attente.')
    if (raw.startsWith('TMDB_HTTP_')) return localize('TMDB gateway response ', 'Réponse de la passerelle TMDB ') + raw.slice(10)
    return localize('The operation failed.', 'L’opération a échoué.')
}
