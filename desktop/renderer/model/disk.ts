const lowBytes = 20 * 1024 ** 3

/** Free space of the volume holding the analysed folder: low under 10 % or under 20 GB. Null when it is not known. */
export function diskState(available: number | null, total: number | null): { used: number; low: boolean } | null {
    if (available === null || !total || available < 0 || available > total) return null
    return { used: (total - available) / total, low: available < total * 0.1 || available < lowBytes }
}
