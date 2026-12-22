import { dictionaries } from './messages.ts'
import type { MessageKey, Plural } from './messages.ts'

export type Language = 'en' | 'fr'
export type Params = Readonly<Record<string, string | number>>
export type Translate = (key: MessageKey, params?: Params) => string

export interface Locale {
    language: Language
    t: Translate
    number: (value: number) => string
    bytes: (value: number | null | undefined) => string
    date: (value: string | number) => string
    /** "Today, 14:32", "Yesterday, 09:10", then the date: how a timeline reads. */
    day: (value: string | number, now?: number) => string
    percent: (value: number) => string
    error: (cause: unknown) => string
    issue: (code: string) => string
    /** One sentence on what to do about an issue, for the few issues the user must fix outside Episort; null otherwise. */
    issueHelp: (code: string) => string | null
    warning: (code: string) => string
}

const cache = new Map<Language, Locale>()

export function locale(language: Language): Locale {
    const existing = cache.get(language)
    if (existing) return existing
    const tag = language === 'fr' ? 'fr-FR' : 'en-GB'
    const numbers = new Intl.NumberFormat(tag)
    const plural = new Intl.PluralRules(tag)
    const dates = new Intl.DateTimeFormat(tag, { dateStyle: 'medium', timeStyle: 'short' })
    const percents = new Intl.NumberFormat(tag, { style: 'percent', maximumFractionDigits: 0 })
    const times = new Intl.DateTimeFormat(tag, { timeStyle: 'short' })
    const days = new Intl.DateTimeFormat(tag, { dateStyle: 'medium' })
    const relative = new Intl.RelativeTimeFormat(tag, { numeric: 'auto' })
    const dictionary = dictionaries[language]
    const t: Translate = (key, params) => {
        const entry: string | Plural = dictionary[key]
        const template = typeof entry === 'string' ? entry
            : plural.select(Number(params?.count ?? 0)) === 'one' ? entry.one : entry.other
        if (!params) return template
        return template.replace(/\{(\w+)\}/gu, (token, name: string) => {
            const value = params[name]
            return value === undefined ? token : typeof value === 'number' ? numbers.format(value) : value
        })
    }
    const value: Locale = {
        language, t,
        number: count => numbers.format(count),
        bytes: size => formatBytes(size, tag, language),
        date: input => {
            const date = new Date(input)
            return Number.isNaN(date.getTime()) ? t('common.empty') : dates.format(date)
        },
        day: (input, now = Date.now()) => {
            const date = new Date(input)
            if (Number.isNaN(date.getTime())) return t('common.empty')
            const midnight = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime()
            const ago = Math.round((midnight(new Date(now)) - midnight(date)) / 86_400_000)
            const label = ago === 0 || ago === 1 ? relative.format(-ago, 'day') : days.format(date)
            return `${label.charAt(0).toLocaleUpperCase(tag) + label.slice(1)}, ${times.format(date)}`
        },
        percent: fraction => percents.format(fraction),
        error: cause => t(errorKey(cause)),
        issue: code => t(code.startsWith('TMDB_HTTP_') ? 'issue.TMDB_DETAILS_FAILED' : has(`issue.${code}`) ? `issue.${code}` as MessageKey : 'issue.generic'),
        issueHelp: code => has(`issue.${code}.help`) ? t(`issue.${code}.help` as MessageKey) : null,
        warning: code => t(has(`warning.${code}`) ? `warning.${code}` as MessageKey : 'warning.generic'),
    }
    cache.set(language, value)
    return value
}

function has(key: string): key is MessageKey {
    return Object.hasOwn(dictionaries.en, key)
}

const units = { en: ['B', 'kB', 'MB', 'GB', 'TB', 'PB'], fr: ['o', 'ko', 'Mo', 'Go', 'To', 'Po'] } as const

/** Decimal units, as the operating systems show them, in the UI locale. */
export function formatBytes(size: number | null | undefined, tag: string, language: Language): string {
    if (size === null || size === undefined || !Number.isFinite(size) || size < 0) return '-'
    const exponent = size < 1000 ? 0 : Math.min(5, Math.floor(Math.log10(size) / 3))
    const value = size / 1000 ** exponent
    const digits = exponent === 0 || value >= 100 ? 0 : 1
    const text = new Intl.NumberFormat(tag, { maximumFractionDigits: digits, minimumFractionDigits: digits }).format(value)
    return `${text}\u00a0${units[language][exponent]}`
}

/** The raw code an error carries across the IPC boundary. */
export function errorCode(cause: unknown): string {
    const raw = typeof cause === 'string' ? cause : cause instanceof Error ? cause.message : ''
    // Electron prefixes rejected invokes with "Error invoking remote method 'x': Error: CODE".
    const message = raw.replace(/^Error invoking remote method '[^']*':\s*/u, '').replace(/^(?:\w*Error:\s*)+/u, '')
    return /^([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)(?=$|[\s(:])/u.exec(message)?.[1] ?? ''
}

/** Maps every code the main process sends to a sentence; unknown codes get the generic one. */
export function errorKey(cause: unknown): MessageKey {
    const code = errorCode(cause)
    if (/^TMDB_HTTP_429$/u.test(code)) return 'error.TMDB_QUOTA'
    if (/^TMDB_HTTP_40[13]$/u.test(code)) return 'error.TMDB_REFUSED'
    if (code === 'TMDB_HTTP_404') return 'error.TMDB_NOT_FOUND'
    if (code.startsWith('TMDB_HTTP_')) return 'error.TMDB_DOWN'
    if (code.startsWith('SFTP_HOST_KEY') && code !== 'SFTP_HOST_KEY_INVALID') return 'error.SFTP_HOST_KEY_CHANGED'
    const key = `error.${code}`
    return has(key) ? key : 'error.generic'
}

/** The fingerprint a host key error may carry, e.g. "SFTP_HOST_KEY_CHANGED SHA256:abc". */
export function hostKeyFingerprint(cause: unknown): string | null {
    const raw = typeof cause === 'string' ? cause : cause instanceof Error ? cause.message : ''
    return /SFTP_HOST_KEY_[A-Z_]+[\s:(]+((?:SHA256|MD5):[\w+/=:-]+)/u.exec(raw)?.[1] ?? null
}
