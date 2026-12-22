import { aboutText, readPanelView } from './content.ts'
import './panel.css'
// Imported rather than named in about.html, so both the development server and the build resolve them.
import logo from '../../assets/branding/episort-logo.png'
import tmdbLogo from '../../assets/branding/tmdb-logo-dark.png'

declare global {
    interface Window { episortPanel: { open(target: 'notes' | 'logs' | 'tmdb'): void } }
}

const view = readPanelView(location.hash)
const text = aboutText(view.language, view.version)
document.documentElement.lang = view.language
document.title = text.title

document.querySelector<HTMLImageElement>('.about-logo')!.src = logo
document.querySelector<HTMLImageElement>('.about-tmdb-logo')!.src = tmdbLogo

const set = (selector: string, value: string) => { document.querySelector(selector)!.textContent = value }
set('.panel-bar span', text.title)
set('.about-version', text.version)
set('.about-description', text.description)
set('[data-open="notes"]', text.notes)
set('[data-open="logs"]', text.logs)
set('.about-tmdb p', text.tmdb)
set('.about-license', text.license)
document.querySelector('[data-open="tmdb"]')!.setAttribute('aria-label', text.tmdbLink)
document.querySelector('[data-open="tmdb"]')!.setAttribute('title', text.tmdbLink)

for (const button of document.querySelectorAll<HTMLButtonElement>('[data-open]')) {
    button.addEventListener('click', () => window.episortPanel.open(button.dataset.open as 'notes' | 'logs' | 'tmdb'))
}

// Escape closes the window (main also catches the key before the page, see desktop/main/panels.ts).
document.addEventListener('keydown', event => { if (event.key === 'Escape' && !event.defaultPrevented) window.close() })
