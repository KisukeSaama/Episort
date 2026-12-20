import type { Operation, Plan } from '../../shared/model.ts'
import { compareCopies } from './quality.ts'

export type Resolution = 'replace' | 'delete' | 'ignore'
export type Answer = 'keep' | 'delete' | 'ignore'
export type QuestionKind = 'duplicate' | 'exists' | 'library' | 'other'

export interface Question {
    source: string
    /** True when the main process announced the answers (keep then removes the other copy). */
    announced: boolean
    kind: QuestionKind
    competing: string | null
    answers: Answer[]
}


const duplicateIssues = new Set(['DUPLICATE_DESTINATION', 'DUPLICATE_MEDIA', 'DESTINATION_FILE_EXISTS', 'MEDIA_ALREADY_IN_LIBRARY'])

function kindOf(issue: string): QuestionKind {
    if (issue === 'DUPLICATE_DESTINATION' || issue === 'DUPLICATE_MEDIA') return 'duplicate'
    if (issue === 'DESTINATION_FILE_EXISTS') return 'exists'
    if (issue === 'MEDIA_ALREADY_IN_LIBRARY') return 'library'
    return 'other'
}

const same = (left: string, right: string) => left.normalize('NFC').toLowerCase() === right.normalize('NFC').toLowerCase()

function accepted(operation: Operation, plan: Plan): Resolution[] {
    // The main process may announce the answers it accepts for this operation.
    if (operation.answers) {
        const announced = new Set(operation.answers.map(answer => answer === 'replace' ? 'keep' : answer))
        return [...(announced.has('keep') ? ['replace' as const] : []), ...(announced.has('delete') ? ['delete' as const] : [])]
    }
    const competing = operation.competingPath
    if (!operation.issue || !competing || !duplicateIssues.has(operation.issue)) return []
    const rival = plan.operations.find(item => item.source === competing)
    const result: Resolution[] = []
    if (operation.issue === 'DUPLICATE_DESTINATION' && rival?.issue === operation.issue) result.push('replace')
    if (operation.issue === 'DESTINATION_FILE_EXISTS' && !rival) result.push('replace')
    result.push('delete')
    return result
}

/**
 * One question per conflict. A duplicate pair asks once, on the later copy (the extra one); the
 * earlier copy waits for that answer. No answer is offered that would change nothing on disk:
 * a "duplicate" that is the same file under another case only offers to leave it out.
 */
export function questions(plan: Plan, canSkip: boolean): { list: Question[]; waiting: Set<string> } {
    const list: Question[] = []
    const waiting = new Set<string>()
    const index = new Map(plan.operations.map((operation, position) => [operation.source, position]))
    plan.operations.forEach((operation, position) => {
        if (!operation.issue) return
        const competing = operation.competingPath ?? null
        const rival = competing === null ? undefined : plan.operations[index.get(competing) ?? -1]
        if (rival?.issue && rival.competingPath === operation.source && (index.get(competing!) ?? -1) > position) {
            waiting.add(operation.source)
            return
        }
        const sameFile = competing !== null && same(competing, operation.source)
        const resolutions = sameFile ? [] : accepted(operation, plan)
        const answers: Answer[] = []
        if (resolutions.includes('replace')) answers.push('keep')
        if (resolutions.includes('delete')) answers.push('delete')
        if ((canSkip || operation.answers?.includes('ignore')) && operation.action !== 'backup' && operation.action !== 'remove-folder' && operation.action !== 'rename-folder') answers.push('ignore')
        list.push({ source: operation.source, announced: !!operation.answers, kind: kindOf(operation.issue), competing, answers })
    })
    return { list, waiting }
}

/**
 * Order of the answers on screen: the answer that keeps the clearly better copy comes first (it is the primary action),
 * the others keep their order, so "keep both" or "leave out" stays last. Without a clear winner nothing moves.
 */
export function answerOrder(answers: readonly Answer[], better: Answer | null): Answer[] {
    return better && answers.includes(better) ? [better, ...answers.filter(answer => answer !== better)] : [...answers]
}

export type BatchDecision = { source: string; answer: Exclude<Answer, 'ignore'> }

/** Both copies of a duplicate question: this file, and the other copy (another incoming file or one already in place). */
export interface CopyPair {
    self: { path: string; size: number | null; modified: number | null }
    other: { path: string; size: number | null; modified: number | null; inPlan: boolean } | null
}

export function copyPair(plan: Plan, question: Question): CopyPair | null {
    const self = plan.operations.find(item => item.source === question.source)
    if (!self) return null
    const known = (value: number | undefined) => value !== undefined && Number.isFinite(value) && value >= 0 ? value : null
    const rival = question.competing ? plan.operations.find(item => item.source === question.competing) : undefined
    const other = question.competing === null ? null : rival
        ? { path: rival.source, size: known(rival.size), modified: known(rival.modified), inPlan: true }
        : { path: question.competing, size: known(self.competing?.size), modified: known(self.competing?.modified), inPlan: false }
    return { self: { path: self.source, size: known(self.size), modified: known(self.modified) }, other }
}

/**
 * Keeps the better copy of every duplicate: picture height, then source, then a clear size difference.
 * Questions where the copies cannot be told apart stay open for the user; their number is returned.
 */
export function keepBest(plan: Plan, list: Question[]): { decisions: BatchDecision[]; undecided: number } {
    const decisions: BatchDecision[] = []
    let undecided = 0
    for (const question of list) {
        if (!question.answers.includes('keep') || !question.answers.includes('delete')) continue
        const pair = copyPair(plan, question)
        if (!pair?.other) { undecided++; continue }
        const verdict = compareCopies(pair.self, pair.other)
        if (verdict === 0) undecided++
        else decisions.push({ source: question.source, answer: verdict > 0 ? 'keep' : 'delete' })
    }
    return { decisions, undecided }
}

export function resolutionFor(answer: Exclude<Answer, 'ignore'>): Resolution {
    return answer === 'keep' ? 'replace' : 'delete'
}

export type OperationKind = 'move' | 'rename' | 'trash' | 'delete' | 'backup' | 'removeFolder' | 'renameFolder'

export function operationKind(operation: Operation): OperationKind {
    switch (operation.action) {
        case 'trash': return 'trash'
        case 'delete': return 'delete'
        case 'backup': return 'backup'
        case 'remove-folder': return 'removeFolder'
        case 'rename-folder': return 'renameFolder'
    }
    const folder = (path: string) => path.split('/').slice(0, -1).join('/')
    return folder(operation.source) === folder(operation.destination) ? 'rename' : 'move'
}

export interface PlanSummary {
    /** Files sorted into the library (moves and renames ready to run). The plan lists use the same count. */
    files: number
    questions: number
    excluded: number
    /** Files sent to the trash or deleted. */
    removals: number
}

/**
 * What happens to the copy a duplicate answer sets aside, as the plan's own removal says: the Recycle Bin, a deletion on
 * the server, or the .episort-backups folder on a network share (which has no Recycle Bin). Plans from before
 * `removal` fall back on the connection.
 */
export function setAsideConsequence(removal: Plan['removal'], remote: boolean)
    : 'plan.answer.consequence.network' | 'plan.answer.consequence.remote' | 'plan.answer.consequence.trash' {
    const how = removal ?? (remote ? 'delete' : 'trash')
    return how === 'backup' ? 'plan.answer.consequence.network' : how === 'delete' ? 'plan.answer.consequence.remote' : 'plan.answer.consequence.trash'
}

/** On a network share, the line under the plan headline that says where the extra copies go: only when the plan sets some aside. */
export function networkBackupsNote(plan: Plan): boolean {
    return plan.removal === 'backup' && plan.operations.some(operation => !operation.issue && operation.action === 'backup')
}

export function summarize(plan: Plan, open: number): PlanSummary {
    let files = 0
    let removals = 0
    for (const operation of plan.operations) {
        if (operation.issue) continue
        if (operation.action === 'trash' || operation.action === 'delete') removals++
        else if (!operation.action) files++
    }
    return { files, questions: open, excluded: plan.excluded.length, removals }
}

export type FolderKind = 'folder' | 'root' | 'trash' | 'delete' | 'backup' | 'cleanup'

/** A destination folder of the plan and the steps that land in it. */
export interface PlanFolder {
    key: string
    kind: FolderKind
    /** Workspace-relative folder ("" for the workspace root and for the buckets that are not folders). */
    path: string
    operations: Operation[]
    questions: number
}

const bucketOrder: Record<FolderKind, number> = { folder: 0, root: 1, backup: 2, trash: 3, delete: 4, cleanup: 5 }

/** The library after sorting: every step grouped by the folder it lands in, questions first inside each folder. */
export function planFolders(plan: Plan): PlanFolder[] {
    const folders = new Map<string, PlanFolder>()
    for (const operation of plan.operations) {
        const kind = operationKind(operation)
        const path = kind === 'move' || kind === 'rename' ? operation.destination.split('/').slice(0, -1).join('/') : ''
        const bucket: FolderKind = kind === 'trash' ? 'trash' : kind === 'delete' ? 'delete' : kind === 'backup' ? 'backup'
            : kind === 'removeFolder' || kind === 'renameFolder' ? 'cleanup' : path ? 'folder' : 'root'
        const key = bucket === 'folder' ? 'folder:' + path.normalize('NFC').toLowerCase() : bucket
        let folder = folders.get(key)
        if (!folder) { folder = { key, kind: bucket, path, operations: [], questions: 0 }; folders.set(key, folder) }
        folder.operations.push(operation)
        if (operation.issue) folder.questions++
    }
    const name = (operation: Operation) => (operation.destination || operation.source).split('/').at(-1) ?? ''
    const list = [...folders.values()]
    for (const folder of list) folder.operations.sort((a, b) => Number(!a.issue) - Number(!b.issue) || name(a).localeCompare(name(b), undefined, { numeric: true }))
    return list.sort((a, b) => bucketOrder[a.kind] - bucketOrder[b.kind] || a.path.localeCompare(b.path, undefined, { numeric: true }))
}

export type LineKind = 'season' | 'folder' | 'movie' | 'trash' | 'delete' | 'backup' | 'cleanup'

/** One line of the plan summary: a season of a series, a film, or a bucket of removals. Expands to its files. */
export interface PlanLine {
    key: string
    kind: LineKind
    /** Series or film title, or the folder names of a destination that is not a library folder. */
    title: string
    /** Season number of a season line; 0 for specials. */
    season: number | null
    /** Workspace-relative destination folder ("" for buckets and for films loose in the destination). */
    path: string
    operations: Operation[]
}

const seasonFolder = /^(?:season|saison)\s+(\d{1,4})$/iu

/** Reads ".../Series (Year)/Season 01" as a series and a season; other folders keep their names. */
export function folderLabel(path: string): { title: string; season: number | null; segments: string[] } {
    const segments = path.split('/').filter(Boolean)
    if (segments.length >= 2) {
        const last = segments.at(-1)!
        const title = segments.at(-2)!
        const match = seasonFolder.exec(last)
        if (match) return { title, season: Number(match[1]), segments }
        if (/^specials$/iu.test(last)) return { title, season: 0, segments }
    }
    return { title: segments.join(' / '), season: null, segments }
}

const fileStem = (path: string) => (path.split('/').at(-1) ?? '').replace(/\.[^.]+$/u, '')

/** The plan as a short summary: one line per season or film, removals and folder steps grouped apart. */
export function planLines(plan: Plan): PlanLine[] {
    const lines: PlanLine[] = []
    for (const folder of planFolders(plan)) {
        const name = folder.path.split('/').at(-1) ?? ''
        // A film sits alone in a folder of its own name: "Film (2020)/Film (2020).mkv".
        if (folder.kind === 'folder' && folder.operations.every(operation => fileStem(operation.destination) === name)) {
            for (const operation of folder.operations) {
                lines.push({ key: 'movie:' + operation.source, kind: 'movie', title: name, season: null, path: folder.path, operations: [operation] })
            }
        } else if (folder.kind === 'folder') {
            const label = folderLabel(folder.path)
            lines.push({ key: folder.key, kind: label.season === null ? 'folder' : 'season', title: label.title, season: label.season, path: folder.path, operations: folder.operations })
        } else if (folder.kind === 'root') {
            for (const operation of folder.operations) {
                lines.push({ key: 'movie:' + operation.source, kind: 'movie', title: (operation.destination || operation.source).replace(/\.[^.]+$/u, ''), season: null, path: '', operations: [operation] })
            }
        } else lines.push({ key: folder.key, kind: folder.kind, title: '', season: null, path: '', operations: folder.operations })
    }
    return lines
}

/** The head of a series on the plan shelf: its folder, title and what the plan files into it. */
export interface ShelfSeries {
    key: string
    /** Workspace-relative series folder ("Example Show (2020)"), where its posters are found. */
    path: string
    title: string
    seasons: number[]
    episodes: number
}

export type ShelfItem = { type: 'series'; series: ShelfSeries } | { type: 'line'; line: PlanLine; nested: boolean }

/**
 * The plan as a shelf: one head per series (title and the seasons it receives), its seasons under it as plain lines,
 * then films and the removal buckets as they were. The order of the lines is kept: they come sorted by destination,
 * so the seasons of one series follow each other.
 */
export function planShelf(lines: readonly PlanLine[]): ShelfItem[] {
    const items: ShelfItem[] = []
    let current: ShelfSeries | null = null
    for (const line of lines) {
        if (line.kind !== 'season') { current = null; items.push({ type: 'line', line, nested: false }); continue }
        const path = line.path.split('/').slice(0, -1).join('/')
        if (!current || current.path !== path) {
            current = { key: 'series:' + path.normalize('NFC').toLowerCase(), path, title: line.title, seasons: [], episodes: 0 }
            items.push({ type: 'series', series: current })
        }
        if (line.season !== null && !current.seasons.includes(line.season)) current.seasons.push(line.season)
        current.episodes += line.operations.filter(operation => !operation.action).length
        items.push({ type: 'line', line, nested: true })
    }
    return items
}
