import type { Operation, Plan } from '../shared/model.ts'

interface Inspector {
    inspect(relative: string): Promise<{ type: string; size: number; modified: number } | null>
}

/**
 * Adds the size and date of the other copy to every duplicate question whose other copy is not itself a step of
 * the plan (a file already in the library or at the destination), so the user can compare both copies before
 * choosing which one to keep. The plan kept by the workflow is not changed: the renderer gets a copy.
 */
export async function describeCompeting(workspace: Inspector, plan: Plan): Promise<Plan> {
    const sources = new Set(plan.operations.map(item => item.source))
    const wanted = [...new Set(plan.operations
        .filter(item => item.issue && item.competingPath && !sources.has(item.competingPath))
        .map(item => item.competingPath!))]
    if (!wanted.length) return plan
    const found = new Map<string, { size: number; modified: number }>()
    let next = 0
    const worker = async () => {
        while (next < wanted.length) {
            const path = wanted[next++]!
            const info = await workspace.inspect(path).catch(() => null)
            if (info?.type === 'file') found.set(path, { size: info.size, modified: info.modified })
        }
    }
    await Promise.all(Array.from({ length: Math.min(8, wanted.length) }, worker))
    const operations = plan.operations.map((item): Operation => {
        const competing = item.issue && item.competingPath ? found.get(item.competingPath) : undefined
        return competing ? { ...item, competing } : item
    })
    return { ...plan, operations }
}
