import { app, BrowserWindow, Menu, shell } from 'electron'
import type { MenuItemConstructorOptions } from 'electron'
import { accelerator, commands, externalLinks, menus, mnemonic, openLogsUrl } from '../shared/commands.ts'
import type { Language } from '../shared/commands.ts'

/** Renderer requests main honours from window.open, and nothing else: the Help menu's pages and the logs folder. */
const allowed = new Set<string>(Object.values(externalLinks))

/**
 * The native application menu, built from the same command list as the in-title-bar menubar. On Windows and Linux the
 * window has no native menu bar (the renderer draws the menubar in the title bar, as VS Code does, and handles every
 * shortcut); macOS gets the native menu, whose items send their shortcut to the page so one handler runs them.
 */
export function installApplicationMenu(options: { config: string; language: () => Language; main: () => BrowserWindow | null }): void {
    const build = () => {
        const language = options.language()
        const template: MenuItemConstructorOptions[] = menus.map(menu => ({
            label: mnemonic(menu.label[language]).text,
            submenu: commands.filter(item => item.menu === menu.id).flatMap((item): MenuItemConstructorOptions[] => {
                const keys = item.keys?.[0]
                // macOS has its own About panel (set up in index.ts), opened by the standard role.
                const entry: MenuItemConstructorOptions = item.id === 'help.about' ? { role: 'about', label: item.label[language] }
                    : item.role ? { role: item.role, label: item.label[language] }
                    : {
                        label: item.label[language], ...(keys ? { accelerator: accelerator(keys) } : {}),
                        click: () => {
                            // The page of the main window owns every command, even when a small window has the focus.
                            const target = options.main()
                            if (!target || target.isDestroyed() || !keys) return
                            // The page owns the command: replay its shortcut there.
                            const combo = accelerator(keys).split('+')
                            const keyCode = combo.pop()!
                            const modifiers = combo.map(part => part === 'CmdOrCtrl' ? 'control' : part.toLowerCase()) as ('control' | 'alt' | 'shift')[]
                            target.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
                            target.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
                        },
                    }
                return item.group ? [{ type: 'separator' }, entry] : [entry]
            }),
        }))
        Menu.setApplicationMenu(process.platform === 'darwin' ? Menu.buildFromTemplate(template) : null)
    }
    void app.whenReady().then(() => {
        build()
        // The language may change in Settings: the menu follows when the window regains focus.
        if (process.platform === 'darwin') app.on('browser-window-focus', build)
    })
    app.on('browser-window-created', (_event, window) => {
        // After the window's own handler (which denies every new window) is installed: only the allow-listed requests pass.
        setImmediate(() => window.webContents.setWindowOpenHandler(({ url }) => {
            if (allowed.has(url)) void shell.openExternal(url)
            else if (url === openLogsUrl) void shell.openPath(options.config)
            return { action: 'deny' }
        }))
    })
}
