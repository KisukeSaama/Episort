import { readPanelView, shortcutSections, shortcutsTitle } from './content.ts'
import './panel.css'

const view = readPanelView(location.hash)
const title = shortcutsTitle(view.language)
document.documentElement.lang = view.language
document.title = title
document.querySelector('.panel-bar span')!.textContent = title

const list = document.querySelector('.shortcuts')!
const fragment = document.createDocumentFragment()
for (const section of shortcutSections(view.language)) {
    const heading = document.createElement('h2')
    heading.className = 'shortcut-group'
    heading.textContent = section.title
    const lines = document.createElement('dl')
    for (const line of section.lines) {
        const row = document.createElement('div')
        row.className = 'shortcut-line'
        const label = document.createElement('dt')
        label.textContent = line.label
        const keys = document.createElement('dd')
        for (const value of line.keys) {
            const key = document.createElement('kbd')
            key.textContent = value
            keys.append(key)
        }
        row.append(label, keys)
        lines.append(row)
    }
    fragment.append(heading, lines)
}
list.append(fragment)

// Escape closes the window (main also catches the key before the page, see desktop/main/panels.ts).
document.addEventListener('keydown', event => { if (event.key === 'Escape' && !event.defaultPrevented) window.close() })
