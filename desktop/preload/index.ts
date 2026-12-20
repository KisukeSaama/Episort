import { contextBridge, ipcRenderer } from 'electron'
import type { DesktopApi } from '../shared/model.ts'

function invoke<Key extends keyof DesktopApi>(key: Key): DesktopApi[Key] {
    return ((...args: unknown[]) => ipcRenderer.invoke('episort:' + key, ...args)) as DesktopApi[Key]
}

function listen<Value>(channel: string, callback: (value: Value) => void): () => void {
    const handler = (_event: Electron.IpcRendererEvent, value: Value) => callback(value)
    ipcRenderer.on(channel, handler)
    return () => ipcRenderer.off(channel, handler)
}

const api: DesktopApi = {
    preferences: invoke('preferences'), appearance: invoke('appearance'), workspace: invoke('workspace'),
    chooseLocal: invoke('chooseLocal'), chooseKey: invoke('chooseKey'), connectRemote: invoke('connectRemote'),
    disconnectRemote: invoke('disconnectRemote'), remoteFolders: invoke('remoteFolders'), remoteRoot: invoke('remoteRoot'),
    folders: invoke('folders'), mediaFiles: invoke('mediaFiles'), selectFolder: invoke('selectFolder'), selectInputs: invoke('selectInputs'),
    chooseLocalInputs: invoke('chooseLocalInputs'),
    clearInputs: invoke('clearInputs'),
    scan: invoke('scan'), cancelScan: invoke('cancelScan'),
    fileTags: invoke('fileTags'),
    validatePattern: invoke('validatePattern'), search: invoke('search'), details: invoke('details'), gateway: invoke('gateway'),
    plan: invoke('plan'), resolveConflict: invoke('resolveConflict'), execute: invoke('execute'), history: invoke('history'),
    clearHistory: invoke('clearHistory'),
    rollbackPlan: invoke('rollbackPlan'), resumePlan: invoke('resumePlan'), rollback: invoke('rollback'), reveal: invoke('reveal'), openTmdb: invoke('openTmdb'),
    onScanProgress: callback => listen('episort:scan-progress', callback),
    onWorkspace: callback => listen('episort:workspace-change', callback),
    openVideo: invoke('openVideo'), copyMediaPath: invoke('copyMediaPath'), quit: invoke('quit'),
    onExecution: callback => listen('episort:execution-progress', callback),
}
contextBridge.exposeInMainWorld('episort', api)
