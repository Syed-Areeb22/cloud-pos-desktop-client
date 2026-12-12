const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('path');
const fs = require('fs');

app.setName('SBS POS');

let dataFile;

function load() {
  try { return JSON.parse(fs.readFileSync(dataFile, 'utf8')); } catch { return {}; }
}

function save(d) {
  fs.writeFileSync(dataFile, JSON.stringify(d));
}

function getAppIcon() {
  const icoPath = path.join(__dirname, 'windows', 'icon.ico');
  const pngPath = path.join(__dirname, 'icon.png');
  if (process.platform === 'win32' && fs.existsSync(icoPath)) {
    return icoPath;
  }
  if (fs.existsSync(pngPath)) {
    return pngPath;
  }
  return undefined;
}

function createWindow() {
  const icon = getAppIcon();
  const win = new BrowserWindow({
    title: 'SBS POS',
    icon,
    width: 1366,
    height: 820,
    minWidth: 1100,
    minHeight: 650,
    backgroundColor: '#f4f5f7',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

app.whenReady().then(() => {
  dataFile = path.join(app.getPath('userData'), 'pos-data.json');

  ipcMain.handle('store:get', (_e, key) => load()[key]);
  ipcMain.handle('store:set', (_e, key, value) => {
    const d = load();
    d[key] = value;
    save(d);
    return true;
  });

  // Cloud API calls run here (Node), so the renderer never hits CORS problems.
  ipcMain.handle('api:request', async (_e, { method, url, headers, body }) => {
    try {
      const res = await fetch(url, {
        method,
        headers,
        body: body != null ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30000)
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch {}
      return { ok: res.ok, status: res.status, json, text: json ? undefined : text.slice(0, 300) };
    } catch (e) {
      return { ok: false, status: 0, network: true, error: String(e.message || e) };
    }
  });

  // ---------- Receipt printing ----------
  // print_cfg: { preview: true, printer: '', copies: 1 }. Preview is our own window, because the
  // Windows system print dialog that webContents.print() opens has no preview.
  const printCfg = () => ({ preview: true, printer: '', copies: 1, source: 'local', ...(load().print_cfg || {}) });

  // The cloud invoice page (UltimatePOS /invoice/{token}) is fetched here and printed like our own receipt.
  // A <base> keeps its stylesheets and logo loading from the cloud; scripts never run.
  async function fetchCloudInvoice(url) {
    if (!/^https?:\/\//i.test(url || '')) throw new Error('No cloud invoice for this bill yet');
    const res = await fetch(url, { signal: AbortSignal.timeout(20000), headers: { Accept: 'text/html' } });
    if (!res.ok) throw new Error('Cloud invoice HTTP ' + res.status);
    let html = await res.text();
    const base = `<base href="${new URL(url).origin}/">`;
    html = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => m + base) : base + html;
    return html;
  }
  const savePrintCfg = (c) => { const d = load(); d.print_cfg = { ...printCfg(), ...c }; save(d); };

  // Renders the receipt off screen and sends it to a printer without another dialog.
  async function printSilently(html, { printer, copies }) {
    const w = new BrowserWindow({ show: false, webPreferences: { javascript: false } });
    try {
      await w.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
      return await new Promise((resolve) => {
        w.webContents.print(
          { silent: true, printBackground: true, deviceName: printer || undefined, copies: Math.max(1, +copies || 1), margins: { marginType: 'none' } },
          (ok, reason) => resolve({ ok, error: ok ? '' : String(reason || 'Print failed') })
        );
      });
    } finally {
      if (!w.isDestroyed()) w.close();
    }
  }

  async function receiptPdf(html) {
    const w = new BrowserWindow({ show: false, webPreferences: { javascript: false } });
    try {
      await w.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
      const hPx = await w.webContents.executeJavaScript('document.documentElement.scrollHeight', true).catch(() => 1000);
      // 80 mm roll, as long as the receipt
      return await w.webContents.printToPDF({ printBackground: true, margins: { marginType: 'none' }, pageSize: { width: 3.15, height: Math.max(3, hPx / 96 + 0.3) } });
    } finally {
      if (!w.isDestroyed()) w.close();
    }
  }

  // Cloud invoices follow the business's layout, which may be a roll or a full page: let Chromium paginate.
  async function cloudPdf(html) {
    const w = new BrowserWindow({ show: false, webPreferences: { javascript: false } });
    try {
      await w.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
      return await w.webContents.printToPDF({ printBackground: true });
    } finally {
      if (!w.isDestroyed()) w.close();
    }
  }

  let preview = null; // { win, html, invoiceUrl, cloudHtml, resolve }

  // A bill printed straight after the sale is not on the cloud yet, so it has no invoice link.
  // The POS window sends it to the cloud and looks the link up when the cashier asks for the cloud invoice.
  const pendingUrls = new Map();
  ipcMain.on('print:resolved', (_e, { id, url }) => { const f = pendingUrls.get(id); if (f) { pendingUrls.delete(id); f(url || ''); } });
  function resolveInvoiceUrl(owner, invoiceNo) {
    return new Promise((resolve) => {
      if (!owner || owner.isDestroyed() || !invoiceNo) return resolve('');
      const id = Date.now() + '-' + Math.random();
      pendingUrls.set(id, resolve);
      owner.send('print:resolve', { id, invoiceNo });
      setTimeout(() => { if (pendingUrls.has(id)) { pendingUrls.delete(id); resolve(''); } }, 45000);
    });
  }

  function openPreview(parent, html, invoiceUrl, invoiceNo) {
    return new Promise((resolve) => {
      if (preview && !preview.win.isDestroyed()) { preview.resolve({ ok: false, error: 'replaced' }); preview.win.close(); }
      const win = new BrowserWindow({
        parent, modal: true, width: 520, height: 820, minWidth: 460, minHeight: 500,
        title: 'Print preview', icon: getAppIcon(), backgroundColor: '#e9ecf0', show: false,
        webPreferences: { preload: path.join(__dirname, 'preview-preload.js'), contextIsolation: true, nodeIntegration: false }
      });
      win.setMenuBarVisibility(false);
      preview = { win, html, invoiceUrl, invoiceNo, owner: parent && parent.webContents, cloudHtml: null, resolve };
      win.once('ready-to-show', () => win.show());
      win.on('closed', () => { if (preview && preview.win === win) { preview.resolve({ ok: false, cancelled: true }); preview = null; } });
      win.loadFile(path.join(__dirname, 'renderer', 'preview.html'));
    });
  }

  ipcMain.handle('print:receipt', async (e, html, opts = {}) => {
    const cfg = printCfg();
    if (!cfg.preview) {
      if (cfg.source === 'cloud' && (opts.invoiceUrl || opts.invoiceNo)) {
        try {
          const url = opts.invoiceUrl || (await resolveInvoiceUrl(e.sender, opts.invoiceNo));
          if (url) return await printSilently(await fetchCloudInvoice(url), cfg);
        } catch {} // fall back to the POS receipt
      }
      return printSilently(html, cfg);
    }
    return openPreview(BrowserWindow.fromWebContents(e.sender), html, opts.invoiceUrl || '', opts.invoiceNo || '');
  });

  ipcMain.handle('print:printers', async (e) => {
    try {
      const list = await e.sender.getPrintersAsync();
      return list.map((p) => ({ name: p.name, label: p.displayName || p.name, isDefault: !!p.isDefault }));
    } catch { return []; }
  });
  ipcMain.handle('print:getCfg', () => printCfg());
  ipcMain.handle('print:setCfg', (_e, c) => { savePrintCfg(c || {}); return printCfg(); });

  ipcMain.handle('preview:data', () => (preview ? { html: preview.html, hasCloud: !!(preview.invoiceUrl || preview.invoiceNo), cfg: printCfg() } : null));
  ipcMain.handle('preview:cloud', async () => {
    if (!preview) return { ok: false, error: 'No receipt' };
    try {
      if (!preview.invoiceUrl) {
        const p = preview;
        p.invoiceUrl = await resolveInvoiceUrl(p.owner, p.invoiceNo);
        if (!p.invoiceUrl) throw new Error('This bill is not on the cloud yet. Check the internet and Pending bills, then try again');
      }
      if (!preview.cloudHtml) preview.cloudHtml = await fetchCloudInvoice(preview.invoiceUrl);
      return { ok: true, html: preview.cloudHtml };
    } catch (e) {
      return { ok: false, error: String(e.message || e) };
    }
  });
  ipcMain.handle('preview:print', async (_e, opts) => {
    if (!preview) return { ok: false, error: 'No receipt' };
    const cloud = opts.source === 'cloud' && preview.cloudHtml;
    savePrintCfg({ printer: opts.printer || '', copies: opts.copies || 1, preview: opts.skipNext ? false : true, source: cloud ? 'cloud' : 'local' });
    const r = await printSilently(cloud ? preview.cloudHtml : preview.html, opts);
    if (r.ok && preview) { const p = preview; preview = null; p.resolve(r); p.win.close(); }
    return r;
  });
  ipcMain.handle('preview:pdf', async (_e, source) => {
    if (!preview) return { ok: false };
    const cloud = source === 'cloud' && preview.cloudHtml;
    const pdf = cloud ? await cloudPdf(preview.cloudHtml) : await receiptPdf(preview.html);
    const { canceled, filePath } = await dialog.showSaveDialog(preview.win, {
      title: 'Save receipt as PDF', defaultPath: 'receipt.pdf', filters: [{ name: 'PDF', extensions: ['pdf'] }]
    });
    if (canceled || !filePath) return { ok: false, cancelled: true };
    fs.writeFileSync(filePath, pdf);
    return { ok: true, path: filePath };
  });
  ipcMain.handle('preview:close', () => { if (preview) preview.win.close(); return true; });

  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
