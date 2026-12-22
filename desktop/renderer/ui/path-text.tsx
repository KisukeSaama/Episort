import { displayPath, splitPath } from '../model/paths.ts'
import { Highlight } from './data-grid.tsx'

/** Characters of the file name that never shrink: enough for "S01E02.mkv" or "(2024).mkv". */
const keep = 12

/**
 * A workspace-relative path on one line. The folder part shrinks first and loses its beginning (the end of a folder
 * says more), then the file name loses its middle, never its end. The full path is in the tooltip. Inside a table, the
 * words searched are marked.
 */
export function PathText({ path, separator }: { path: string; separator: string }) {
    const parts = splitPath(path, separator)
    const cut = Math.max(0, parts.name.length - keep)
    return <span className="path" title={displayPath(path, separator)}>
        {parts.folder && <span className="folder"><span dir="ltr"><Highlight text={parts.folder} /></span></span>}
        <span className="name"><span className="head"><Highlight text={parts.name.slice(0, cut)} /></span><span className="tail"><Highlight text={parts.name.slice(cut)} /></span></span>
    </span>
}
