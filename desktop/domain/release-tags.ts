export type TagKind = 'checksum' | 'website' | 'resolution' | 'source' | 'codec' | 'audio'
    | 'dynamicRange' | 'edition' | 'language' | 'extra' | 'part' | 'group'

export interface ReleaseTag {
    kind: TagKind
    raw: string
    start: number
    end: number
}

const rules: [TagKind, RegExp][] = [
    ['checksum', /\[[0-9a-f]{8}\]|\{(?:tmdb|imdb)-[a-z0-9]+\}/giu],
    ['website', /(?:\[|\()?www\.[a-z0-9-]+\.[a-z]{2,6}(?:\]|\))?(?:\s*-\s*)?|\[[a-z0-9-]+\.(?:com|net|org|info|tv|me|cc|io|to|xyz)\]/giu],
    ['resolution', /(?<![a-z0-9])(?:(?:4320|2160|1440|1080|720|576|480|360)[pi]|3840x2160|1920x1080|1280x720|720x576|4k|8k|uhd|fhd)(?![a-z0-9])/giu],
    ['source', /(?<![a-z0-9])(?:blu-?ray|bd-?remux|bd-?rip|br-?rip|bdmv|remux|web-?dl|web-?rip|webhd|hd-?tv|pd-?tv|dvd-?rip|dvd-?scr|dvd-?[59r]|hd-?rip|hd-?dvd|vhs-?rip|tv-?rip|sat-?rip|dvb-?rip|screener|cam-?rip|telesync|telecine|amzn|dsnp|hmax|atvp|nf-?web|itunes|netflix)(?![a-z0-9])/giu],
    ['codec', /(?<![a-z0-9])(?:[xh]\.?26[456]|hevc|avc1?|xvid|divx|av1|vp9|vc-?1|mpeg-?[1245]|hi10p?|10-?bits?|8-?bits?)(?![a-z0-9])/giu],
    ['audio', /(?<![a-z0-9])(?:dts-?hd(?:-?ma)?|dts-?x|dts|true-?hd|atmos|e-?ac-?3|ac-?3|dd\+?p?[257]\.[01]|dd\+|ddp|aac(?:2\.0)?|flac|opus|mp3|lpcm|pcm|[257]\.[01]ch|(?<=[\s._-])[257]\.[01](?=[\s._-]|$))(?![a-z0-9])/giu],
    ['dynamicRange', /(?<![a-z0-9])(?:hdr10\+?|hdr|dolby[\s._-]?vision|dovi|hlg|sdr|imax)(?![a-z0-9])/giu],
    ['edition', /(?<![a-z0-9])(?:extended(?:[\s._-]?cut)?|uncut|unrated|remastered|restored|director'?s?[\s._-]?cut|final[\s._-]?cut|theatrical(?:[\s._-]?cut)?|special[\s._-]?edition|collector'?s?[\s._-]?edition|criterion|anniversary[\s._-]?edition|proper|repack|rerip|internal|limited|integrale|integral)(?![a-z0-9])/giu],
    ['language', /(?<![a-z0-9])(?:multi(?:lang|[\s._-]?vf[a-z]?)?|vostfr|vost|subfrench|subforced|truefrench|french|vff|vfq|vfi|vf2|vfstfr|english|japanese|spanish|german|italian|korean|dual[\s._-]?audio|dubbed|subbed)(?![a-z0-9])/giu],
    ['extra', /(?<![a-z0-9])(?:sample|trailer|teaser|featurette|extras?|bonus|making[\s._-]?of|behind[\s._-]?the[\s._-]?scenes|deleted[\s._-]?scenes?|interview|nc-?op\d*|nc-?ed\d*|preview|promo)(?![a-z0-9])/giu],
    ['part', /(?<![a-z0-9])(?:cd|disc|disk|dvd)[\s._-]?([1-9]\d?)(?![a-z0-9])/giu],
]

export function releaseTags(base: string): ReleaseTag[] {
    const tags: ReleaseTag[] = []
    const mask = new Uint8Array(base.length)
    const claim = (kind: TagKind, match: RegExpExecArray) => {
        const start = match.index
        const end = start + match[0].length
        for (let index = start; index < end; index++) if (mask[index]) return
        mask.fill(1, start, end)
        tags.push({ kind, raw: match[0], start, end })
    }
    for (const [kind, rule] of rules) for (const match of base.matchAll(rule)) claim(kind, match)
    for (const rule of [/^\[([^\]]{2,25})\]/u, /\[([a-z][a-z0-9_.-]{1,19})\]$/iu]) {
        const group = rule.exec(base)
        if (group && /^[a-z0-9][a-z0-9 _.@-]{1,24}$/iu.test(group[1]?.trim() ?? '')) claim('group', group)
    }
    const suffix = /-([a-z][a-z0-9_.@]{1,19})$/iu.exec(base)
    if (suffix && tags.some(tag => tag.end <= suffix.index && tag.kind !== 'group' && tag.kind !== 'part')) claim('group', suffix)
    return tags.sort((a, b) => a.start - b.start)
}

export function maskTags(base: string, tags: ReleaseTag[]): string {
    let result = ''
    let offset = 0
    for (const tag of tags) {
        result += base.slice(offset, tag.start) + ' '.repeat(tag.end - tag.start)
        offset = tag.end
    }
    return result + base.slice(offset)
}
