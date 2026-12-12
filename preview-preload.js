const { contextBridge, ipcRenderer } = require('electron');

// Only what the print preview window needs.
contextBridge.exposeInMainWorld('previewAPI', {
  data: () => ipcRenderer.invoke('preview:data'),
  printers: () => ipcRenderer.invoke('print:printers'),
  print: (opts) => ipcRenderer.invoke('preview:print', opts),
  pdf: (source) => ipcRenderer.invoke('preview:pdf', source),
  cloud: () => ipcRenderer.invoke('preview:cloud'),
  close: () => ipcRenderer.invoke('preview:close')
});
