import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('launcher', {
  list: () => ipcRenderer.invoke('list'),
  connect: (id: string) => ipcRenderer.invoke('connect', id),
  remove: (id: string) => ipcRenderer.invoke('remove', id),
  save: (url: string, label: string, token: string) => ipcRenderer.invoke('save', url, label, token),
  find: (query: string) => ipcRenderer.send('find', query),
})
