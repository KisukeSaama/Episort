import { locale } from '../i18n/index.ts'
import type { Locale } from '../i18n/index.ts'
import { useSlice } from './hooks.ts'
import { app } from './state.ts'

export function useLocale(): Locale {
    return locale(useSlice(app, state => state.preferences?.language ?? 'en'))
}

export function useApp<Value>(selector: (state: ReturnType<typeof app.get>) => Value): Value {
    return useSlice(app, selector)
}
