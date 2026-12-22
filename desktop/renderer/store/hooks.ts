import { useCallback, useRef, useSyncExternalStore } from 'react'
import type { Store } from './core.ts'

/** Reads one slice of a store; re-renders only when that slice changes (Object.is). */
export function useSlice<State, Value>(store: Store<State>, selector: (state: State) => Value): Value {
    const latest = useRef(selector)
    latest.current = selector
    const read = useCallback(() => latest.current(store.get()), [store])
    return useSyncExternalStore(store.subscribe, read, read)
}
