import type { SplashPhase, SplashView } from '../main/splash-state.ts'

const statusText: Record<'en' | 'fr', Record<SplashPhase, string>> = {
    fr: {
        welcome: 'Bienvenue',
        checking: 'Recherche de mises à jour…',
        downloading: 'Téléchargement de la mise à jour',
        installing: 'Installation…',
        restarting: 'Redémarrage…',
    },
    en: {
        welcome: 'Welcome',
        checking: 'Checking for updates…',
        downloading: 'Downloading the update',
        installing: 'Installing…',
        restarting: 'Restarting…',
    },
}

const locale = (language: 'en' | 'fr') => language === 'fr' ? 'fr-FR' : 'en-US'

/** "42 %" in French (narrow no-break space, whatever the ICU version), "42%" in English. */
export function percentText(language: 'en' | 'fr', percent: number): string {
    const value = Math.min(100, Math.max(0, Math.round(percent)))
    return language === 'fr' ? `${value}\u202f%` : `${value}%`
}

/** Megabytes with one decimal: "12,4 Mo" / "12.4 MB". */
export function sizeText(language: 'en' | 'fr', bytes: number): string {
    const value = new Intl.NumberFormat(locale(language), { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(bytes / 1_000_000)
    return value + '\u00a0' + (language === 'fr' ? 'Mo' : 'MB')
}

/** The two lines under the logo: what Episort is doing, then the version and, while downloading, the size. */
export function splashText(view: SplashView): { status: string; detail: string } {
    const words = statusText[view.language]
    const status = view.phase === 'downloading' && view.percent !== null
        ? `${words.downloading} · ${percentText(view.language, view.percent)}`
        : words[view.phase]
    const parts: string[] = []
    if (view.version) parts.push('Version ' + view.version)
    if (view.phase === 'downloading' && view.transferred !== null && view.total) {
        parts.push(`${sizeText(view.language, view.transferred)} ${view.language === 'fr' ? 'sur' : 'of'} ${sizeText(view.language, view.total)}`)
    }
    return { status, detail: parts.join(' · ') }
}

/** Reads a view sent by main; anything unexpected is refused (the page then keeps its current view). */
export function parseView(value: unknown): SplashView | null {
    if (!value || typeof value !== 'object') return null
    const view = value as Record<string, unknown>
    const phases: SplashPhase[] = ['welcome', 'checking', 'downloading', 'installing', 'restarting']
    const number = (n: unknown) => typeof n === 'number' && Number.isFinite(n) ? n : null
    if (!phases.includes(view.phase as SplashPhase) || (view.language !== 'en' && view.language !== 'fr')) return null
    return {
        phase: view.phase as SplashPhase,
        language: view.language,
        percent: number(view.percent),
        transferred: number(view.transferred),
        total: number(view.total),
        version: typeof view.version === 'string' && /^[\w.+-]{1,40}$/u.test(view.version) ? view.version : null,
        reducedMotion: view.reducedMotion === true,
    }
}
