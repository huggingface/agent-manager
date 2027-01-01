import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('launcher', {
  run: (action: string, value?: string) => ipcRenderer.invoke('launcher', action, value),
  find: (query: string) => ipcRenderer.send('find', query),
})
