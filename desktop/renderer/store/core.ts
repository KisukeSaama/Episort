// A tiny external store: components subscribe to slices with useSyncExternalStore, so a
// change only re-renders the components whose selected value changed.

export interface Store<State> {
    get(): State
    set(update: Partial<State> | ((state: State) => Partial<State>)): void
    subscribe(listener: () => void): () => void
}

export function createStore<State extends object>(initial: State): Store<State> {
    let state = initial
    const listeners = new Set<() => void>()
    return {
        get: () => state,
        set(update) {
            const patch = typeof update === 'function' ? update(state) : update
            let changed = false
            for (const key in patch) {
                if (!Object.is(patch[key], state[key])) { changed = true; break }
            }
            if (!changed) return
            state = { ...state, ...patch }
            for (const listener of [...listeners]) listener()
        },
        subscribe(listener) {
            listeners.add(listener)
            return () => { listeners.delete(listener) }
        },
    }
}
