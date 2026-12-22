import type { DesktopApi, ExecutionProgress, RunEntry } from '../shared/model.ts'

const bridge = window.episort

export const api: DesktopApi = bridge

/** The path of a file or folder dropped on the window, empty when it has none (dragged from a web page). */
export function droppedPath(file: File): string {
    const files = (window as unknown as { episortFiles?: { pathFor(file: File): string } }).episortFiles
    try { return files?.pathFor(file) ?? '' } catch { return '' }
}

/** True when the preload exposes the method (lets a renderer run against an older main process). */
export function supports(name: keyof DesktopApi): boolean {
    return typeof (bridge as unknown as Record<string, unknown>)[name] === 'function'
}

/** Normalizes a full run or a delta into the progress the result screen shows. */
export function executionProgress(value: RunEntry | ExecutionProgress): ExecutionProgress {
    if ('operations' in value) {
        return { id: value.id, completed: value.completed.length, total: value.operations.length, pending: value.pending, status: value.status }
    }
    return value
}
