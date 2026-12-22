import type { SplashView } from '../main/splash-state.ts'
import { parseView, splashText } from './text.ts'
import './splash.css'

const root = document.documentElement
const statusBox = document.querySelector<HTMLElement>('.status')!
const detail = document.querySelector<HTMLElement>('.detail')!
const progress = document.querySelector<HTMLElement>('.progress')!

let shown: SplashView | null = null

function readHash(): SplashView | null {
    try {
        return parseView(JSON.parse(decodeURIComponent(location.hash.slice(1))))
    } catch {
        return null
    }
}

/** A new phase cross-fades the status line; a new percentage only changes its text. */
function setStatus(text: string, phaseChanged: boolean): void {
    const current = statusBox.querySelector<HTMLElement>('.line:not(.leaving)')
    if (current && !phaseChanged) { current.textContent = text; return }
    if (current?.textContent === text) return
    const line = document.createElement('span')
    line.className = 'line'
    line.textContent = text
    if (current) {
        current.classList.add('leaving')
        current.addEventListener('animationend', () => current.remove(), { once: true })
        // Reduced motion has no animation to end.
        setTimeout(() => current.remove(), 400)
    }
    statusBox.append(line)
}

function render(view: SplashView): void {
    const phaseChanged = shown?.phase !== view.phase
    root.lang = view.language
    root.dataset.phase = view.phase
    root.dataset.motion = view.reducedMotion ? 'reduce' : 'full'
    const text = splashText(view)
    setStatus(text.status, phaseChanged)
    detail.textContent = text.detail
    const determinate = view.percent !== null
    progress.dataset.mode = determinate ? 'determinate' : 'indeterminate'
    progress.style.setProperty('--progress', determinate ? String(Math.min(100, Math.max(0, view.percent!)) / 100) : '0')
    if (determinate) progress.setAttribute('aria-valuenow', String(Math.round(view.percent!)))
    else progress.removeAttribute('aria-valuenow')
    shown = view
}

const initial = readHash()
if (initial) render(initial)
window.addEventListener('episort-splash', event => {
    const view = parseView((event as CustomEvent<unknown>).detail)
    if (view) render(view)
})
window.addEventListener('episort-splash-exit', () => { root.dataset.leaving = 'true' })
