import { contextBridge, ipcRenderer } from 'electron'

/**
 * Preload of the About and keyboard shortcuts windows (desktop/main/panels.ts): one call, for the few links the About
 * window offers. Main checks the sender and the target against its own list.
 */
contextBridge.exposeInMainWorld('episortPanel', {
    open: (target: 'notes' | 'logs' | 'tmdb'): void => { void ipcRenderer.invoke('episort-panel:open', target).catch(() => {}) },
})
