/** Border width, top and bottom together, of the framed lists (group list, plan lines, history timeline). */
export const frameBorder = 2

/**
 * Size of a framed virtual list: tall enough for every line, so a short list never shows a scrollbar or empty space.
 * The page lets the frame shrink to the room it has, never below `floor` (or the whole list when it is shorter);
 * past that the page itself scrolls.
 */
export function frameSize(heights: Iterable<number>, floor: number): { height: number; minHeight: number } {
    let total = 0
    for (const height of heights) total += Math.max(0, height)
    const height = total + frameBorder
    return { height, minHeight: Math.min(height, Math.max(0, floor) + frameBorder) }
}
