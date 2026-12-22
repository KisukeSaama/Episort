export interface LaunchRequest {
    volume: string
    folder: string[]
    files: string[]
}

export function safeName(name: string): boolean {
    return name.length > 0 && name !== '.' && name !== '..'
        && !/[\\/:\u0000-\u001f]/u.test(name)
}

export function parseLaunchRequest(link: string): LaunchRequest | null {
    try {
        const url = new URL(link.trim())
        if (url.protocol !== 'episort:' || url.host.toLowerCase() !== 'open'
            || url.username || url.password || (url.pathname !== '' && url.pathname !== '/') || url.hash) return null
        let volume = ''
        const folder: string[] = []
        const files: string[] = []
        for (const pair of url.search.slice(1).split('&')) {
            const separator = pair.indexOf('=')
            const decode = (value: string) => decodeURIComponent(value.replaceAll('+', ' '))
            const key = decode(separator < 0 ? pair : pair.slice(0, separator))
            const value = separator < 0 ? '' : decode(pair.slice(separator + 1))
            if (key === 'volume') volume = value
            if (key === 'path') {
                if (value.startsWith('/') || value.startsWith('\\')) return null
                folder.push(...value.split('/').filter(Boolean))
            }
            if (key === 'file') files.push(value)
        }
        if (files.length > 200 || ![...folder, ...files].every(safeName)) return null
        return { volume, folder, files: [...new Set(files)] }
    } catch {
        return null
    }
}
