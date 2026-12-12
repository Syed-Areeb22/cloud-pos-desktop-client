const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('posAPI', {
  get: (key) => ipcRenderer.invoke('store:get', key),
  set: (key, value) => ipcRenderer.invoke('store:set', key, value),
  request: (opts) => ipcRenderer.invoke('api:request', opts),
  printReceipt: (html, opts) => ipcRenderer.invoke('print:receipt', html, opts || {}),
  printers: () => ipcRenderer.invoke('print:printers'),
  getPrintCfg: () => ipcRenderer.invoke('print:getCfg'),
  setPrintCfg: (c) => ipcRenderer.invoke('print:setCfg', c),
  // The print preview asks for a bill's cloud invoice link; cb(invoiceNo) returns it (or '').
  onResolveInvoice: (cb) => ipcRenderer.on('print:resolve', async (_e, { id, invoiceNo }) => {
    let url = '';
    try { url = (await cb(invoiceNo)) || ''; } catch {}
    ipcRenderer.send('print:resolved', { id, url });
  })
});
