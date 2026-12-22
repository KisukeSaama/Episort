import { releaseTags } from '../../domain/release-tags.ts'
import { fileName } from './paths.ts'

/** What a file name says about the picture: its height in lines and its source. */
export interface Quality {
    /** Lines of the picture (2160, 1080, 720…), null when the name does not say. */
    resolution: number | null
    /** Short label of the source (Remux, Blu-ray, WEB-DL…), null when the name does not say. */
    source: string | null
    /** Higher is better; 0 when unknown. */
    sourceRank: number
}

const sources: [RegExp, string, number][] = [
    [/remux|bdmv/iu, 'Remux', 9],
    [/blu-?ray|hd-?dvd/iu, 'Blu-ray', 8],
    [/bd-?rip|br-?rip/iu, 'BDRip', 7],
    [/web-?dl|webhd|amzn|dsnp|hmax|atvp|nf-?web|itunes|netflix/iu, 'WEB-DL', 6],
    [/web-?rip/iu, 'WEBRip', 5],
    [/hd-?tv|pd-?tv|hd-?rip/iu, 'HDTV', 4],
    [/dvd/iu, 'DVD', 3],
    [/tv-?rip|sat-?rip|dvb-?rip/iu, 'TV', 2],
    [/vhs/iu, 'VHS', 1],
    [/screener|cam|telesync|telecine/iu, 'CAM', 0],
]

function lines(raw: string): number | null {
    const value = raw.toLowerCase()
    if (value === '8k') return 4320
    if (value === '4k' || value === 'uhd') return 2160
    if (value === 'fhd') return 1080
    const size = /^\d{3,4}x(\d{3,4})$/u.exec(value)
    if (size) return Number(size[1])
    const height = /^(\d{3,4})[pi]$/u.exec(value)
    return height ? Number(height[1]) : null
}

export function qualityOf(path: string): Quality {
    const name = fileName(path).replace(/\.[^.]+$/u, '')
    let resolution: number | null = null
    let source: string | null = null
    let sourceRank = 0
    for (const tag of releaseTags(name)) {
        if (tag.kind === 'resolution') resolution = Math.max(resolution ?? 0, lines(tag.raw) ?? 0) || resolution
        if (tag.kind === 'source') {
            const known = sources.find(([pattern]) => pattern.test(tag.raw))
            if (known && (source === null || known[2] > sourceRank)) { source = known[1]; sourceRank = known[2] }
        }
    }
    return { resolution, source, sourceRank }
}

export interface Copy {
    path: string
    size: number | null | undefined
}

/**
 * 1 when the first copy is clearly better, -1 when the second is, 0 when the names and sizes do not tell.
 * Picture height decides first, then the source, then a size difference of at least 10 %. Dates never decide:
 * a newer file is not a better one.
 */
export function compareCopies(first: Copy, second: Copy): 1 | -1 | 0 {
    const a = qualityOf(first.path)
    const b = qualityOf(second.path)
    if (a.resolution !== null && b.resolution !== null && a.resolution !== b.resolution) return a.resolution > b.resolution ? 1 : -1
    if (a.source !== null && b.source !== null && a.sourceRank !== b.sourceRank) return a.sourceRank > b.sourceRank ? 1 : -1
    const sizeA = first.size ?? 0
    const sizeB = second.size ?? 0
    if (sizeA > 0 && sizeB > 0 && Math.max(sizeA, sizeB) >= Math.min(sizeA, sizeB) * 1.1) return sizeA > sizeB ? 1 : -1
    return 0
}

/** "1080p · WEB-DL", or null when the name says nothing about the picture. */
export function qualityLabel(quality: Quality): string | null {
    const parts = [quality.resolution ? `${quality.resolution}p` : null, quality.source].filter(Boolean)
    return parts.length ? parts.join(' · ') : null
}
