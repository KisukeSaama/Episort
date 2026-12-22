/// <reference types="vite/client" />
import type { DesktopApi } from '../shared/model.ts'

declare global {
    interface Window { episort: DesktopApi }
}
