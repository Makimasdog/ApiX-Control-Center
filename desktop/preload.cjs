const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('apixDesktop', {
  installUpdate: async (version, useGh, progress) => {
    const listener = (_event, text) => progress(text);
    ipcRenderer.on('apix:update-progress', listener);
    try { return await ipcRenderer.invoke('apix:install-update', version, useGh); }
    finally { ipcRenderer.removeListener('apix:update-progress', listener); }
  },
  onWorkerRequest: callback => {
    ipcRenderer.on('apix:worker-request', (_event, target) => callback(target));
  },
});
