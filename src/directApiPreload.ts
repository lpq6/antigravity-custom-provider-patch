import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('directApi', {
  listModels: () => ipcRenderer.invoke('direct-api:list-models'),
  generate: (input: unknown) => ipcRenderer.invoke('direct-api:generate', input),
});
