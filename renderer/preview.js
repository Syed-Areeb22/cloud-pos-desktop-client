// Receipt print preview: shows the receipt at its real 80 mm width, then prints straight to the chosen printer.
const $ = (id) => document.getElementById(id);
let zoom = 1;
let source = 'local';
let localHtml = '';
const CLOUD_W = 760; // cloud invoice pages lay out at a page width, then scale to fit

function setMsg(t, ok) {
  $('msg').textContent = t || '';
  $('msg').className = 'pv-msg' + (ok ? ' ok' : '');
}

function fit() {
  const f = $('rc');
  const doc = f.contentDocument;
  if (!doc || !doc.documentElement) return;
  doc.documentElement.style.overflow = 'hidden'; // the paper itself grows to fit, no inner scrollbars
  if (source === 'cloud') f.style.width = CLOUD_W + 'px';
  const w = source === 'cloud' ? CLOUD_W : Math.max(doc.documentElement.scrollWidth, 302);
  const h = doc.documentElement.scrollHeight + 2;
  f.style.width = w + 'px';
  f.style.height = h + 'px';
  $('paper').style.width = w * zoom + 'px';
  $('paper').style.height = h * zoom + 'px';
  f.style.transform = `scale(${zoom})`;
  $('zVal').textContent = Math.round(zoom * 100) + '%';
}

function setZoom(z) {
  zoom = Math.min(2, Math.max(0.5, Math.round(z * 10) / 10));
  fit();
}

async function init() {
  const d = await window.previewAPI.data();
  if (!d) { setMsg('Nothing to print'); return; }
  $('rc').addEventListener('load', fit);
  localHtml = d.html;
  $('srcCloud').disabled = !d.hasCloud;
  $('srcCloud').title = d.hasCloud ? 'Invoice in the layout set on the cloud POS' : 'Available once this bill is on the cloud';
  if (d.hasCloud && d.cfg.source === 'cloud') await setSource('cloud');
  else $('rc').srcdoc = localHtml;
  $('copies').value = d.cfg.copies || 1;

  const list = await window.previewAPI.printers();
  const sel = $('printer');
  if (!list.length) {
    sel.innerHTML = '<option value="">No printer found</option>';
    setMsg('No printer is installed on this PC. You can still save the receipt as PDF.');
  } else {
    const def = list.find((p) => p.isDefault);
    sel.innerHTML = list.map((p) => `<option value="${p.name.replace(/"/g, '&quot;')}">${p.label.replace(/</g, '&lt;')}${p.isDefault ? ' (default)' : ''}</option>`).join('');
    const want = list.some((p) => p.name === d.cfg.printer) ? d.cfg.printer : def ? def.name : list[0].name;
    sel.value = want;
  }
  $('print').focus();
}

async function setSource(src) {
  if (src === 'cloud') {
    setMsg('Loading cloud invoice...', true);
    $('srcCloud').disabled = true;
    const r = await window.previewAPI.cloud();
    $('srcCloud').disabled = false;
    if (!r.ok) { setMsg('Could not load the cloud invoice: ' + r.error + '. Showing the POS receipt.'); src = 'local'; }
    else {
      setMsg('');
      source = 'cloud';
      zoom = Math.min(1, ($('stage').clientWidth - 48) / CLOUD_W);
      $('pvSize').textContent = 'Cloud invoice layout';
      $('rc').srcdoc = r.html;
    }
  }
  if (src === 'local') {
    source = 'local';
    zoom = 1;
    $('pvSize').textContent = '80 mm receipt';
    $('rc').srcdoc = localHtml;
  }
  $('srcLocal').classList.toggle('on', source === 'local');
  $('srcCloud').classList.toggle('on', source === 'cloud');
  $('srcLocal').setAttribute('aria-selected', source === 'local');
  $('srcCloud').setAttribute('aria-selected', source === 'cloud');
}

async function doPrint() {
  const btn = $('print');
  if (btn.disabled) return;
  btn.disabled = true;
  setMsg('Printing...', true);
  const r = await window.previewAPI.print({
    printer: $('printer').value,
    copies: Math.min(9, Math.max(1, +$('copies').value || 1)),
    skipNext: $('skip').checked,
    source
  });
  // On success the window closes; we only get here when printing failed.
  if (!r || !r.ok) {
    btn.disabled = false;
    setMsg('Could not print: ' + ((r && r.error) || 'unknown error') + '. Check that the printer is on and has paper.');
  }
}

async function doPdf() {
  setMsg('Saving PDF...', true);
  const r = await window.previewAPI.pdf(source);
  setMsg(r && r.ok ? 'Saved to ' + r.path : r && r.cancelled ? '' : 'Could not save the PDF', r && r.ok);
}

$('print').addEventListener('click', doPrint);
$('srcLocal').addEventListener('click', () => source !== 'local' && setSource('local'));
$('srcCloud').addEventListener('click', () => source !== 'cloud' && setSource('cloud'));
$('pdf').addEventListener('click', doPdf);
$('close').addEventListener('click', () => window.previewAPI.close());
$('zIn').addEventListener('click', () => setZoom(zoom + 0.1));
$('zOut').addEventListener('click', () => setZoom(zoom - 0.1));
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); window.previewAPI.close(); }
  else if (e.key === 'Enter' && !/^(SELECT|INPUT)$/.test(e.target.tagName) || (e.key === 'Enter' && e.target.id === 'copies')) { e.preventDefault(); doPrint(); }
  else if ((e.ctrlKey || e.metaKey) && (e.key === '=' || e.key === '+')) { e.preventDefault(); setZoom(zoom + 0.1); }
  else if ((e.ctrlKey || e.metaKey) && e.key === '-') { e.preventDefault(); setZoom(zoom - 0.1); }
});

init();
