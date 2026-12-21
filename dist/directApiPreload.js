"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const electron_1 = require("electron");
electron_1.contextBridge.exposeInMainWorld('directApi', {
    listModels: () => electron_1.ipcRenderer.invoke('direct-api:list-models'),
    generate: (input) => electron_1.ipcRenderer.invoke('direct-api:generate', input),
});
//# sourceMappingURL=directApiPreload.js.map