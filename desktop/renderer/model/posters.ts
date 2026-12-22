import type { GroupChoice, RunEntry } from '../../shared/model.ts'
import { relativeTarget } from '../../domain/naming.ts'

/** Posters of the chosen series and films, by the folder they sort into ("Title (Year)"). */
export function posterIndex(choices: ReadonlyMap<string, GroupChoice>): Map<string, { poster: string | null; kind: 'series' | 'movie'; title: string }> {
    const index = new Map<string, { poster: string | null; kind: 'series' | 'movie'; title: string }>()
    for (const { identity } of choices.values()) {
        const key = relativeTarget(identity, [{ season: 1, number: 1, title: '' }], '').split('/')[0]!
        index.set(key.normalize('NFC').toLowerCase(), { poster: identity.poster, kind: identity.kind, title: identity.title })
    }
    return index
}

export function posterFor(index: ReturnType<typeof posterIndex>, destination: string) {
    // The series or film folder may sit anywhere in the destination; films sorted by earlier versions are loose files.
    const parts = destination.split('/')
    const names = [...parts.slice(0, -1).reverse(), parts.at(-1)!.replace(/\.[^.]+$/u, '')]
    for (const name of names) {
        const found = index.get(name.normalize('NFC').toLowerCase())
        if (found) return found
    }
    return null
}


export interface LibraryTile { title: string; poster: string | null; kind: 'series' | 'movie'; files: number }

/**
 * What a run added to the library: one tile per series or film folder ("Title (Year)"), so two series of the same
 * name and different years are two tiles, most files first.
 */
export function libraryTiles(run: RunEntry, choices: ReadonlyMap<string, GroupChoice>): LibraryTile[] {
    const index = posterIndex(choices)
    const done = new Set(run.completed)
    const tiles = new Map<string, LibraryTile>()
    for (const operation of run.operations) {
        if (!done.has(operation.source) || operation.action || !operation.destination) continue
        const parts = operation.destination.split('/')
        const file = parts.at(-1)!.replace(/\.[^.]+$/u, '')
        const film = parts.length === 1 || parts.at(-2) === file
        const found = posterFor(index, operation.destination)
        // The series or film folder wherever the destination puts it: the chosen title's, or the one above "Season 01".
        const folder = parts.slice(0, -1).reverse().find(part => index.has(part.normalize('NFC').toLowerCase()))
            ?? (film ? file : /^Season \d+$/u.test(parts.at(-2) ?? '') && parts.length > 2 ? parts.at(-3)! : parts[0]!)
        const tile = tiles.get(folder) ?? { title: folder, poster: found?.poster ?? null, kind: found?.kind ?? (film ? 'movie' : 'series'), files: 0 }
        tile.files++
        tiles.set(folder, tile)
    }
    return [...tiles.values()].sort((a, b) => b.files - a.files || a.title.localeCompare(b.title))
}

export type PosterSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl' | 'preview' | 'fill'

/** CSS width of each poster box, as the --poster-* tokens of app.css set it (the `sizes` the browser picks from). */
export const posterBox: Readonly<Record<Exclude<PosterSize, 'fill'>, number>> = { xs: 32, sm: 48, md: 72, lg: 120, xl: 144, preview: 160 }

/** TMDB widths offered to each box: the smallest that is sharp at 1x first, then the one for HiDPI and zoom. */
const widths: Readonly<Record<PosterSize, readonly number[]>> = {
    xs: [92, 154], sm: [92, 154], md: [154, 342], lg: [154, 342], xl: [342, 500], preview: [342, 500], fill: [154, 342],
}

const sizePattern = /\/t\/p\/w\d+\//u

/**
 * The URLs of a TMDB poster for a box: `src` for the fallback, `srcSet` with width descriptors so the browser takes
 * the smallest that is sharp at the screen's density and zoom. Only image.tmdb.org paths reach here (main checks them).
 */
export function posterSources(src: string, size: PosterSize, fillWidth = posterBox.lg): { src: string; srcSet: string; sizes: string } {
    if (!sizePattern.test(src)) return { src, srcSet: '', sizes: '' }
    const at = (width: number) => src.replace(sizePattern, `/t/p/w${width}/`)
    const list = widths[size]
    return { src: at(list[0]!), srcSet: list.map(width => `${at(width)} ${width}w`).join(', '), sizes: `${size === 'fill' ? fillWidth : posterBox[size]}px` }
}

export interface Box { left: number; top: number; right: number; bottom: number }

/**
 * Where the larger poster of a hovered or focused line goes: beside the list frame, right then left, never over the
 * line being read; with no room on either side, under the line, or above it near the bottom of the window. Vertically
 * centred on the line and kept inside the window.
 */
export function previewPlacement(line: Box, frame: Box, viewport: { width: number; height: number }, size: { width: number; height: number }, gap: number): { left: number; top: number } {
    const clampTop = (top: number) => Math.max(gap, Math.min(viewport.height - size.height - gap, top))
    const centred = clampTop((line.top + line.bottom) / 2 - size.height / 2)
    if (frame.right + gap + size.width + gap <= viewport.width) return { left: frame.right + gap, top: centred }
    if (frame.left - gap - size.width >= gap) return { left: frame.left - gap - size.width, top: centred }
    const left = Math.max(gap, Math.min(viewport.width - size.width - gap, frame.right - size.width - gap))
    const below = line.bottom + gap
    return { left, top: below + size.height + gap <= viewport.height ? below : Math.max(gap, line.top - gap - size.height) }
}
