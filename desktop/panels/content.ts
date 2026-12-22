import { commands, displayKeys, menus, mnemonic, tableKeys } from '../shared/commands.ts'
import type { Language } from '../shared/commands.ts'

/** What main puts in the address of a panel page, so its first paint already reads right. */
export interface PanelView { language: Language; version: string }

export function parsePanelView(value: unknown): PanelView {
    const raw = value && typeof value === 'object' ? value as Record<string, unknown> : {}
    const version = typeof raw.version === 'string' && /^[\w.+-]{1,40}$/u.test(raw.version) ? raw.version : '-'
    return { language: raw.language === 'fr' ? 'fr' : 'en', version }
}

export function readPanelView(hash: string): PanelView {
    try { return parsePanelView(JSON.parse(decodeURIComponent(hash.replace(/^#/u, '')))) } catch { return parsePanelView(null) }
}

export function aboutText(language: Language, version: string) {
    const fr = language === 'fr'
    return {
        title: fr ? 'À propos d’Episort' : 'About Episort',
        version: `Version ${version}`,
        description: fr ? 'Triez séries et films avec TMDB, grâce à un plan exact que vous validez avant tout déplacement.'
            : 'Sort series and films with TMDB, through an exact plan you approve before any file moves.',
        notes: fr ? 'Notes de version' : 'Release notes',
        logs: fr ? 'Ouvrir le dossier des journaux' : 'Open the logs folder',
        tmdb: fr ? 'Ce produit utilise l’API de TMDB sans être approuvé ni certifié par TMDB.'
            : 'This product uses the TMDB API but is not endorsed or certified by TMDB.',
        tmdbLink: fr ? 'Ouvrir le site de TMDB' : 'Open the TMDB website',
        license: fr ? 'Logiciel libre sous licence MIT.' : 'Free software under the MIT License.',
    }
}

export interface ShortcutSection { title: string; lines: { label: string; keys: string[] }[] }

/**
 * The keyboard shortcuts window: the commands with a shortcut, menu by menu, then the keys every table handles. Built
 * from the command registry, so it never drifts from the menus.
 */
export function shortcutSections(language: Language): ShortcutSection[] {
    const sections: ShortcutSection[] = menus.map(menu => ({
        title: mnemonic(menu.label[language]).text,
        lines: commands.filter(item => item.menu === menu.id && item.keys?.length)
            .map(item => ({ label: item.label[language].replace(/…$/u, ''), keys: item.keys!.map(keys => displayKeys(keys, language)) })),
    })).filter(section => section.lines.length)
    sections.push({
        title: language === 'fr' ? 'Dans les tableaux' : 'In tables',
        lines: tableKeys.map(item => ({ label: item.label[language], keys: item.keys.map(keys => displayKeys(keys, language)) })),
    })
    return sections
}

export function shortcutsTitle(language: Language): string {
    return commands.find(item => item.id === 'help.shortcuts')!.label[language]
}
