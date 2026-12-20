/**
 * Test seams of main: scripted answers to native message boxes (EPISORT_TEST_DIALOG_ANSWER) and the measured open times
 * of the small windows. They are on in development runs, and in the packaged smoke twin only, which `npm run
 * package:smoke` marks with `episortSmokeBuild: true` in the package.json of its app.asar. A release build has no such
 * mark, and since its asar is covered by the integrity fuse and only loaded from the asar, no environment variable or
 * command-line switch can turn the seams on: they need a different build.
 */

export interface SeamInput {
    /** app.isPackaged. */
    packaged: boolean
    /** The parsed package.json of the app (inside app.asar when packaged), or anything else when it could not be read. */
    metadata: unknown
}

/** Whether this build honours test seams: every unpackaged run, and a packaged build only when it is the smoke twin. */
export function testSeamsEnabled({ packaged, metadata }: SeamInput): boolean {
    if (!packaged) return true
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return false
    const mark = (metadata as Record<string, unknown>).episortSmokeBuild
    // electron-builder's -c.extraMetadata may give the value as a string.
    return mark === true || mark === 'true'
}

/** The scripted answer to message boxes, or null: only when the seams are on, and only one of the two known answers. */
export function testDialogAnswer(enabled: boolean, env: Readonly<Record<string, string | undefined>>): 'confirm' | 'cancel' | null {
    if (!enabled) return null
    const answer = env.EPISORT_TEST_DIALOG_ANSWER
    return answer === 'confirm' || answer === 'cancel' ? answer : null
}
