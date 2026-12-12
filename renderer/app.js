'use strict';

// ---------- Config ----------
let TERMINAL = 'T1';
let CASHIER = '';
// Cloud connection is set from the Settings button. Until connected, no catalog is loaded and sales stay queued.
const SYNC = { intervalMs: 15000 };

// Catalog is loaded from the cloud (Connector API) and cached locally.
let PRODUCTS = [];

// ---------- State ----------
const DEFAULT_PAYMENT_METHODS = [
  { id: 'cash', name: 'Cash' },
  { id: 'card', name: 'Card' },
  { id: 'bank_transfer', name: 'Bank Transfer' },
  { id: 'cheque', name: 'Cheque' },
  { id: 'other', name: 'Other' },
  { id: 'custom_pay_1', name: 'Custom Pay 1' }
];

const S = {
  cat: 'All',
  q: '',
  cart: [],
  held: [],
  queue: [],
  seq: 1,
  manualOffline: false,
  syncing: false,
  cfg: {},
  token: null,
  customers: [],
  paymentMethods: DEFAULT_PAYMENT_METHODS,
  register: null,
  recent: [],
  recentSearch: '',
  editingSale: null,
  taxes: [],
  orderTax: null, // { id, name, rate } applied to the current bill
  log: []
};

const $ = (id) => document.getElementById(id);
const fmt = (n) => 'Rs ' + (Math.round(n * 100) / 100).toLocaleString('en-US', { maximumFractionDigits: 2 });
const round3 = (n) => Math.round(n * 1000) / 1000;
const fmtQty = (q) => String(round3(q));

function isWalkInCustomer(id) {
  const c = S.customers.find((x) => String(x.id) === String(id));
  if (!c) {
    const selText = $('customer')?.selectedOptions[0]?.text || '';
    return /walk-?in/i.test(selText);
  }
  return Boolean(c.is_default || /walk-?in/i.test(c.name));
}

// ---------- Persistence ----------
async function loadState() {
  S.held = (await window.posAPI.get('held')) || [];
  S.queue = (await window.posAPI.get('queue')) || [];
  S.queue.forEach((q) => { if (q.error && q.explicit === undefined) q.hold = true; });
  S.seq = (await window.posAPI.get('seq')) || 1;
  S.cfg = (await window.posAPI.get('config')) || {};
  S.token = (await window.posAPI.get('token')) || null;
  S.customers = (await window.posAPI.get('customers')) || [];
  S.taxes = (await window.posAPI.get('taxes')) || [];
  S.lastSale = (await window.posAPI.get('last_sale')) || null;
  S.invoiceUrls = (await window.posAPI.get('invoice_urls')) || {};
  S.paymentMethods = (await window.posAPI.get('paymentMethods')) || DEFAULT_PAYMENT_METHODS;
  S.register = (await window.posAPI.get('register')) || null;
  S.recent = (await window.posAPI.get('recent_sales')) || [];
  S.log = (await window.posAPI.get('synclog')) || [];
  const cached = await window.posAPI.get('catalog');
  if (cached && cached.length) PRODUCTS = cached;
  const stock = await window.posAPI.get('stock');
  if (stock) PRODUCTS.forEach((p) => { if (stock[p.id] != null) p.stock = stock[p.id]; });
}
const saveHeld = () => window.posAPI.set('held', S.held);
const saveQueue = () => window.posAPI.set('queue', S.queue);
const saveSeq = () => window.posAPI.set('seq', S.seq);
const saveRegister = () => window.posAPI.set('register', S.register);
const saveRecent = () => window.posAPI.set('recent_sales', S.recent);
const saveStock = () => window.posAPI.set('stock', Object.fromEntries(PRODUCTS.map((p) => [p.id, p.stock])));

// ---------- Helpers ----------
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), 2400);
}
const invoiceNo = () => `${TERMINAL}-${String(S.seq).padStart(4, '0')}`;
const isOnline = () => navigator.onLine && !S.manualOffline;

function totals() {
  const sub = S.cart.reduce((a, c) => a + c.price * c.qty, 0);
  const v = Math.max(0, parseFloat($('discount').value) || 0);
  let disc = $('discType').value === 'pct' ? (sub * Math.min(v, 100)) / 100 : v;
  disc = Math.min(disc, sub);
  // Order tax is charged on the amount after discount, like the cloud POS does.
  const rate = S.orderTax ? Number(S.orderTax.rate) || 0 : 0;
  const tax = Math.round((sub - disc) * rate) / 100;
  return { sub, disc, tax, total: Math.round((sub - disc + tax) * 100) / 100 };
}

// ---------- Catalog ----------
function renderChips() {
  const cats = ['All', ...new Set(PRODUCTS.map((p) => p.cat))];
  $('chips').innerHTML = cats
    .map((c) => `<button class="chip ${c === S.cat ? 'active' : ''}" data-c="${c}">${c}</button>`)
    .join('');
}

function renderGrid() {
  const q = S.q.trim().toLowerCase();
  const list = PRODUCTS.filter(
    (p) => (S.cat === 'All' || p.cat === S.cat) && (!q || p.name.toLowerCase().includes(q) || String(p.sku || '').toLowerCase().includes(q))
  ).slice(0, 200);
  $('grid').innerHTML = list.length
    ? list
        .map(
          (p) => {
            const tracked = isTracked(p);
            const out = tracked && p.stock <= 0 && !overselling();
            const st = !tracked ? '' : p.stock <= 0 ? 'Out of stock' : round3(p.stock) + ' in stock';
            return `<button class="prod${out ? ' oos' : ''}" data-id="${p.id}">
        <span class="nm">${esc(p.name)}</span>
        <span class="sk">${esc(p.sku)}</span>
        <span class="pr"><span>${fmt(p.price)}</span><span class="st ${tracked && p.stock <= 5 ? 'low' : ''}">${st}</span></span>
      </button>`;
          }
        )
        .join('')
    : (PRODUCTS.length ? '<div class="empty">No items found</div>' : '<div class="empty">No items yet. Sign in to load products from your cloud POS.</div>');
}

// ---------- Stock checks ----------
// Overselling follows the cloud POS setting (Business settings > POS > Allow overselling); off unless the cloud says on.
const overselling = () => S.cfg.allowOverselling === true;
// Products with "Manage stock" off are never limited. Older cached catalogs have no flag, they used 9999 for unlimited.
const isTracked = (p) => (p.track != null ? p.track : p.stock < 9999);

// How much of a variation can be in the cart: shelf stock, plus what the invoice being edited already took from it.
function stockLimit(p) {
  const fromEdit = S.cart.filter((c) => c.variation_id === p.variation_id).reduce((a, c) => a + (c.orig_qty || 0), 0);
  return round3(p.stock + fromEdit);
}

// True when the variation may have `newQty` in the cart in total (all its lines together). Otherwise shows the alert.
function stockAllows(p, newTotal) {
  if (!p || overselling() || !isTracked(p)) return true;
  const limit = stockLimit(p);
  if (newTotal <= limit + 1e-9) return true;
  stockAlert(p, limit, newTotal);
  return false;
}

function cartQtyOf(variationId, exceptLine) {
  return S.cart.filter((c) => c.variation_id === variationId && c !== exceptLine).reduce((a, c) => a + c.qty, 0);
}

function showStockDialog({ title, product, figs, msg, queue }) {
  beepError();
  $('stockTitle').textContent = title;
  $('stockProduct').textContent = product || '';
  $('stockFigs').innerHTML = (figs || []).map((f) => `<div class="${f.bad ? 'bad' : ''}"><b>${esc(f.v)}</b><small>${esc(f.k)}</small></div>`).join('');
  $('stockMsg').textContent = msg || '';
  $('stockQueue').style.display = queue ? '' : 'none';
  if (!$('stockDlg').open) $('stockDlg').showModal();
  $('stockOk').focus();
}

function stockAlert(p, limit, wanted) {
  const unit = p.unit ? ' ' + p.unit : '';
  const inCart = round3(cartQtyOf(p.variation_id));
  const out = limit <= 0;
  showStockDialog({
    title: out ? 'Out of stock' : 'Not enough stock',
    product: p.name + (p.sku ? ' (' + p.sku + ')' : ''),
    figs: [
      { k: 'Available', v: round3(Math.max(0, limit)) + unit, bad: out },
      { k: 'In cart', v: inCart + unit },
      ...(wanted != null ? [{ k: 'Requested', v: round3(wanted) + unit, bad: true }] : [])
    ],
    msg: out
      ? 'This item has no stock left, so it cannot be sold. Add stock on the cloud POS, then sync.'
      : `You can sell at most ${round3(limit)}${unit}. Lower the quantity to continue.`
  });
}

// The cloud refused a bill because of stock (it may have sold elsewhere meanwhile).
const isStockError = (m) => /out of stock|not available|insufficient|stock|quantity.*available|available.*quantity/i.test(m || '');

// Last check before taking payment: every line must still fit the stock.
function cartStockOk() {
  if (overselling()) return true;
  const seen = new Set();
  for (const c of S.cart) {
    if (seen.has(c.variation_id)) continue;
    seen.add(c.variation_id);
    const p = PRODUCTS.find((x) => x.variation_id === c.variation_id) || PRODUCTS.find((x) => x.id === c.id);
    if (p && !stockAllows(p, cartQtyOf(c.variation_id))) return false;
  }
  return true;
}

// ---------- Cart ----------
function addToCart(id, qty = 1) {
  const p = PRODUCTS.find((x) => x.id === id);
  if (!p) return;
  if (!stockAllows(p, round3(cartQtyOf(p.variation_id) + qty))) return;
  const line = S.cart.find((c) => c.id === id);
  if (line) line.qty = round3(line.qty + qty);
  else S.cart.push({ id: p.id, product_id: p.product_id, variation_id: p.variation_id, name: p.name, price: p.price, qty: round3(qty), unit: p.unit, decimal: p.decimal });
  beepItem();
  renderCart();
}

function changeQty(id, d) {
  const line = S.cart.find((c) => c.id === id);
  if (!line) return;
  if (d > 0) {
    const p = PRODUCTS.find((x) => x.variation_id === line.variation_id) || PRODUCTS.find((x) => x.id === line.id);
    if (!stockAllows(p, round3(cartQtyOf(line.variation_id) + d))) return;
  }
  line.qty = round3(line.qty + d);
  if (line.qty <= 0.0005) S.cart = S.cart.filter((c) => c.id !== id);
  else if (d > 0) beepItem();
  renderCart();
}

function renderCart() {
  $('items').innerHTML = S.cart.length
    ? S.cart
        .map(
          (c) => `<div class="row">
        <div><div class="n">${c.name}</div><div class="u"><span class="pv" data-pid="${c.id}" title="Tap to change unit price">${fmt(c.price)}</span> ${c.unit ? 'per ' + esc(c.unit) : 'each'}</div></div>
        <div class="qty"><button data-d="-1" data-id="${c.id}">&minus;</button><span class="qv" data-qid="${c.id}" title="Tap to type quantity">${fmtQty(c.qty)}</span><button data-d="1" data-id="${c.id}">+</button></div>
        <div class="lt">${fmt(c.price * c.qty)}</div>
        <button class="rm" data-rm="${c.id}" title="Remove ${esc(c.name)}" aria-label="Remove ${esc(c.name)}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg></button>
      </div>`
        )
        .join('')
    : lastBillHTML() + '<div class="cartempty">Cart is empty. Tap an item or scan a barcode <kbd>F2</kbd></div>';
  const t = totals();
  $('subtotal').textContent = fmt(t.sub);
  $('total').textContent = fmt(t.total);
  const lines = S.cart.length;
  $('itemCount').textContent = !lines ? 'No items'
    : `${lines} item${lines > 1 ? 's' : ''}` + (t.disc > 0 ? ` · ${fmt(t.disc)} discount` : '') + (t.tax > 0 ? ` · ${fmt(t.tax)} tax` : '');
  $('taxLabel').textContent = S.orderTax ? `${S.orderTax.name} (${+S.orderTax.rate}%)` : 'Add tax';
  $('taxBtn').classList.toggle('on', !!S.orderTax);
  $('taxAmt').textContent = S.orderTax ? fmt(t.tax) : '';
  $('heldCount').textContent = S.held.length;
  syncEditBanner();
  updateCustDue();
}

// ---------- Printing ----------
// Cloud invoice links (UltimatePOS /invoice/{token}) by invoice number, so a receipt can be printed
// in the business's own invoice layout from the cloud.
function rememberInvoiceUrl(invoiceNo, url) {
  if (!invoiceNo || !url) return;
  S.invoiceUrls = S.invoiceUrls || {};
  S.invoiceUrls[invoiceNo] = url;
  const keys = Object.keys(S.invoiceUrls);
  if (keys.length > 300) keys.slice(0, keys.length - 300).forEach((k) => delete S.invoiceUrls[k]);
  window.posAPI.set('invoice_urls', S.invoiceUrls);
  if (S.lastSale && S.lastSale.invoice_no === invoiceNo) S.lastSale.invoice_url = url;
}

function printSale(sale, invoiceUrl) {
  const url = invoiceUrl || sale.invoice_url || S.invoiceUrls?.[sale.invoice_no] || '';
  return window.posAPI.printReceipt(receiptHTML(sale), { invoiceUrl: url, invoiceNo: sale.invoice_no });
}

// Finds a bill's cloud invoice link: sends it to the cloud first if it is still queued, then looks it up.
async function resolveInvoiceUrl(invoiceNo) {
  if (S.invoiceUrls?.[invoiceNo]) return S.invoiceUrls[invoiceNo];
  if (!isOnline() || !S.token) return '';
  for (let i = 0; i < 40 && S.syncing; i++) await new Promise((r) => setTimeout(r, 500));
  if (S.queue.some((q) => q.invoice_no === invoiceNo)) await sync();
  if (S.invoiceUrls?.[invoiceNo]) return S.invoiceUrls[invoiceNo];
  // The create response may not carry the link; the sell list does.
  const r = await api('GET', '/connector/api/sell?per_page=10&invoice_no=' + encodeURIComponent(invoiceNo));
  const x = (r.ok ? sellList(r.json) || [] : []).find((s) => s.invoice_no === invoiceNo);
  if (x?.invoice_url) rememberInvoiceUrl(invoiceNo, x.invoice_url);
  return x?.invoice_url || '';
}

// When receipts come from the cloud, a new bill is sent first so its cloud invoice exists to print.
async function printNewSale(sale) {
  let src = 'local';
  try { src = (await window.posAPI.getPrintCfg())?.source || 'local'; } catch {}
  let url = '';
  if (src === 'cloud' && isOnline() && S.token) {
    toast('Sending bill to cloud for the invoice...');
    try { url = await resolveInvoiceUrl(sale.invoice_no); } catch {}
  }
  return printSale(sale, url);
}

// ---------- Last bill ----------
// After a sale the empty cart shows the bill just made, with the change to hand back and a reprint button.
function lastBillHTML() {
  const s = S.lastSale;
  if (!s || S.editingSale) return '';
  const time = new Date(s.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const due = Number(s.balance_due) || 0, change = Number(s.change) || 0;
  const big = due > 0.005 ? `<span class="lb-k">Due</span><span class="lb-v due">${fmt(due)}</span>`
    : change > 0.005 ? `<span class="lb-k">Change to return</span><span class="lb-v">${fmt(change)}</span>`
    : `<span class="lb-k">Paid in full</span><span class="lb-v">${fmt(s.total)}</span>`;
  return `<div class="lastbill">
      <div class="lb-top"><span>Last bill <b>${esc(s.invoice_no)}</b> · ${esc(s.customer || '')}</span><span>${time}</span></div>
      <div class="lb-mid"><div class="lb-fig">${big}</div><div class="lb-tot">Total ${fmt(s.total)}<br>Paid ${fmt(Number(s.total_paid) || 0)}</div></div>
      <div class="lb-act">
        <button class="ghost" id="lbReprint"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9V2h12v7"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>Reprint</button>
        <button class="ghost lb-x" id="lbHide" aria-label="Hide last bill"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg></button>
      </div>
    </div>`;
}

// ---------- Customer due ----------
// Unpaid balance of the selected customer: cloud sells that are due or partly paid, plus credit bills still queued on this PC.
const custDueCache = {};
let custDueSeq = 0;

function isWalkIn(id) {
  const c = S.customers.find((x) => String(x.id) === String(id));
  return !id || !c || !!c.is_default;
}

function showCustDue(id) {
  const el = $('custDue');
  const cloud = custDueCache[id];
  const local = S.queue.filter((q) => String(q.customer_id) === String(id) && Number(q.balance_due) > 0.005);
  const amt = (cloud?.amount || 0) + local.reduce((a, q) => a + Number(q.balance_due), 0);
  const bills = (cloud?.bills || 0) + local.length;
  if (amt <= 0.005) { el.hidden = true; return; }
  el.hidden = false;
  el.innerHTML = `<span class="cd-dot"></span>Previous due <b>${fmt(Math.round(amt))}</b><span class="cd-sub">${bills} unpaid bill${bills === 1 ? '' : 's'}${cloud ? '' : ' on this PC'}</span>`;
}

async function updateCustDue() {
  const id = $('customer').value;
  if (isWalkIn(id)) { $('custDue').hidden = true; return; }
  showCustDue(id);
  const c = custDueCache[id];
  if (!isOnline() || !S.token || (c && Date.now() - c.at < 60000) || c?.loading) return;
  const mine = ++custDueSeq;
  custDueCache[id] = { ...(c || {}), loading: true };
  try {
    const loc = S.cfg.locationId ? `&location_id=${S.cfg.locationId}` : '';
    const rs = await Promise.all(['due', 'partial'].map((st) =>
      api('GET', `/connector/api/sell?per_page=-1&contact_id=${encodeURIComponent(id)}&payment_status=${st}${loc}`)));
    let amount = 0, bills = 0;
    const seen = new Set();
    rs.forEach((r) => (r.ok ? sellList(r.json) || [] : []).forEach((x) => {
      if (seen.has(x.id) || (x.contact_id != null && String(x.contact_id) !== String(id))) return;
      if (x.payment_status && !['due', 'partial'].includes(x.payment_status)) return;
      seen.add(x.id);
      const left = (Number(x.final_total) || 0) - Math.max(0, sellPaid(x));
      if (left > 0.005) { amount += left; bills++; }
    }));
    custDueCache[id] = rs.some((r) => r.ok) ? { amount, bills, at: Date.now() } : undefined;
  } catch (e) {
    custDueCache[id] = undefined;
  }
  if (mine === custDueSeq && $('customer').value === id) showCustDue(id);
}

// The edit banner and invoice number always follow S.editingSale, so they can never disagree with the cart.
function syncEditBanner() {
  const ed = S.editingSale;
  const banner = $('editBanner');
  if (banner) banner.style.display = ed ? 'flex' : 'none';
  if (ed) $('editInvLabel').textContent = ed.invoice_no;
  $('invNo').textContent = ed ? ed.invoice_no + ' (Edit)' : invoiceNo();
}

function clearCart() {
  S.cart = [];
  S.orderTax = null;
  $('discount').value = 0;
  renderCart();
}

// ---------- Hold / recall ----------
function holdBill() {
  if (S.editingSale) return toast('Cannot hold a bill while editing. Complete or cancel edit.');
  if (!S.cart.length) return toast('Cart is empty');
  S.held.push({ cart: S.cart, discount: $('discount').value, discType: $('discType').value, orderTax: S.orderTax, customer: $('customer').value, customerName: $('customer').selectedOptions[0]?.text || '', at: Date.now() });
  saveHeld();
  clearCart();
  toast('Bill held');
}

function openHeld() {
  const el = $('heldList');
  el.innerHTML = S.held.length
    ? S.held
        .map((h, i) => {
          const tot = h.cart.reduce((a, c) => a + c.price * c.qty, 0);
          const time = new Date(h.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
          return `<div class="heldrow"><div class="i"><b>${h.cart.length} items</b> &middot; ${fmt(tot)}<br><small>${esc(h.customerName || h.customer)} &middot; ${time}</small></div>
          <button class="ghost" data-recall="${i}">Recall</button><button class="ghost danger" data-del="${i}">Delete</button></div>`;
        })
        .join('')
    : '<div class="empty">No held bills</div>';
  if (!$('heldDlg').open) $('heldDlg').showModal();
}

// ---------- Payment ----------
// Change is handed back in cash, so a payment never records more than the bill.
// Overpayment is taken off cash lines first, then off the others, newest line first.
function netPayments(payments, total) {
  const list = (payments || []).map((p) => ({ ...p, amount: Math.round((Number(p.amount) || 0) * 100) / 100 }));
  let extra = Math.round((list.reduce((a, b) => a + b.amount, 0) - total) * 100) / 100;
  if (extra <= 0) return list;
  const order = [...list.keys()].reverse().sort((a, b) => (list[b].method === 'cash') - (list[a].method === 'cash'));
  for (const i of order) {
    if (extra <= 0) break;
    const cut = Math.min(list[i].amount, extra);
    list[i].amount = Math.round((list[i].amount - cut) * 100) / 100;
    extra = Math.round((extra - cut) * 100) / 100;
  }
  return list.filter((p) => p.amount > 0);
}

let payMethod = 'cash';

function openCash() {
  if (!checkRegisterOpen()) return;
  if (!S.cart.length) return toast('Cart is empty');
  if (!cartStockOk()) return;
  payMethod = 'cash';
  const t = totals().total;
  $('payTotal').textContent = fmt(t);
  $('tendered').value = +t.toFixed(2);
  const steps = [Math.ceil(t / 100) * 100, Math.ceil(t / 500) * 500, Math.ceil(t / 1000) * 1000, Math.ceil(t / 5000) * 5000];
  $('quick').innerHTML = [...new Set([+t.toFixed(2), ...steps])]
    .slice(0, 4)
    .map((v) => `<button data-amt="${v}">${v.toLocaleString('en-US')}</button>`)
    .join('');
  updateChange();
  $('payDlg').showModal();
  $('tendered').select();
}

function updateChange() {
  const t = totals().total;
  const ch = (parseFloat($('tendered').value) || 0) - t;
  $('changeAmt').textContent = fmt(Math.max(0, ch));
  $('payConfirm').style.opacity = ch < 0 ? 0.5 : 1;
}

// ----- Multiple Pay -----
let multiRows = [];

function openMultiPay() {
  if (!checkRegisterOpen()) return;
  if (!S.cart.length) return toast('Cart is empty');
  if (!cartStockOk()) return;
  const t = totals().total;
  $('multiTotal').textContent = fmt(t);
  $('multiSubtotal').textContent = fmt(t);
  $('multiNote').value = '';

  multiRows = [{ method: 'cash', amount: +t.toFixed(2) }];
  renderMultiLines();
  $('multiDlg').showModal();
}

function renderMultiLines() {
  const list = S.paymentMethods?.length ? S.paymentMethods : DEFAULT_PAYMENT_METHODS;
  const container = $('multiLines');
  container.innerHTML = multiRows
    .map((row, i) => {
      const options = list
        .map((m) => `<option value="${esc(m.id)}" ${m.id === row.method ? 'selected' : ''}>${esc(m.name)}</option>`)
        .join('');
      return `<div class="payline" data-idx="${i}">
        <select class="payline-method">${options}</select>
        <input type="number" class="payline-amt" min="0" step="any" inputmode="decimal" value="${row.amount}">
        <button class="rmbtn" data-del-pay="${i}" title="Remove line">&times;</button>
      </div>`;
    })
    .join('');
  updateMultiSummary();
}

function updateMultiSummary() {
  const t = totals().total;
  const container = $('multiLines');
  const inputs = container.querySelectorAll('.payline-amt');
  let totalPaying = 0;
  inputs.forEach((inp, idx) => {
    const val = parseFloat(inp.value) || 0;
    if (multiRows[idx]) multiRows[idx].amount = val;
    totalPaying += val;
  });

  $('multiPaying').textContent = fmt(totalPaying);

  const diff = Math.round((totalPaying - t) * 100) / 100;
  const changeRow = $('multiChangeRow');
  const dueRow = $('multiDueRow');

  if (diff >= 0) {
    $('multiChange').textContent = fmt(diff);
    changeRow.style.display = 'flex';
    dueRow.style.display = 'none';
  } else {
    const due = Math.abs(diff);
    $('multiDue').textContent = fmt(due);
    dueRow.style.display = 'flex';
    changeRow.style.display = 'none';
  }
}

function addPayLine() {
  const t = totals().total;
  const currentTotal = multiRows.reduce((a, b) => a + (parseFloat(b.amount) || 0), 0);
  const remaining = Math.max(0, Math.round((t - currentTotal) * 100) / 100);

  const list = S.paymentMethods?.length ? S.paymentMethods : DEFAULT_PAYMENT_METHODS;
  const usedMethods = new Set(multiRows.map((r) => r.method));
  const nextMethod = list.find((m) => !usedMethods.has(m.id))?.id || 'card';

  multiRows.push({ method: nextMethod, amount: remaining });
  renderMultiLines();
}

function confirmMultiPay() {
  const t = totals().total;
  updateMultiSummary();

  const validPayments = multiRows
    .filter((r) => (parseFloat(r.amount) || 0) > 0)
    .map((r) => ({ method: r.method, amount: Math.round(parseFloat(r.amount) * 100) / 100 }));

  const totalPaying = validPayments.reduce((a, b) => a + b.amount, 0);

  if (totalPaying <= 0) {
    return toast('Enter at least one payment amount above 0');
  }

  const isPartialCredit = totalPaying < t;
  if (isPartialCredit) {
    const custId = $('customer').value;
    if (isWalkInCustomer(custId)) {
      return toast(`Remaining due of ${fmt(t - totalPaying)} cannot be credited to Walk-in customer. Select a registered customer.`);
    }
  }

  $('multiDlg').close();

  completeSale({
    payments: validPayments,
    is_credit_sale: isPartialCredit,
    total_paid: totalPaying,
    balance_due: Math.max(0, Math.round((t - totalPaying) * 100) / 100),
    change: Math.max(0, Math.round((totalPaying - t) * 100) / 100),
    note: $('multiNote').value.trim()
  });
}

// ----- Credit Sale -----
function openCreditSale() {
  if (!checkRegisterOpen()) return;
  if (!S.cart.length) return toast('Cart is empty');
  if (!cartStockOk()) return;
  const custId = $('customer').value;
  if (isWalkInCustomer(custId)) {
    toast('Credit sale cannot be made for Walk-in customer. Please select a registered customer.');
    $('customer').focus();
    return;
  }
  const t = totals().total;
  $('creditTotal').textContent = fmt(t);
  $('creditCustName').textContent = $('customer').selectedOptions[0]?.text || 'Selected Customer';
  $('creditNote').value = '';
  $('creditDlg').showModal();
}

function confirmCreditSale() {
  const t = totals().total;
  $('creditDlg').close();
  completeSale({
    payments: [],
    is_credit_sale: true,
    total_paid: 0,
    balance_due: t,
    change: 0,
    note: $('creditNote').value.trim()
  });
}

// ----- Complete Sale & Local Persistence -----
function cancelEditing() {
  S.editingSale = null;
  clearCart();
  renderGrid();
}

async function completeEditSale(optionsOrMethod, tendered) {
  const t = totals();
  let options = {};
  if (typeof optionsOrMethod === 'string') {
    const method = optionsOrMethod;
    const tend = tendered ?? t.total;
    options = {
      payments: [{ method, amount: Math.round(Math.max(t.total, tend) * 100) / 100 }],
      is_credit_sale: false,
      total_paid: Math.round(Math.max(t.total, tend) * 100) / 100,
      balance_due: 0,
      change: Math.max(0, tend - t.total),
      note: ''
    };
  } else {
    options = optionsOrMethod || {};
  }

  const payments = options.payments || [];
  const totalPaid = options.total_paid ?? payments.reduce((a, b) => a + (Number(b.amount) || 0), 0);
  const change = options.change ?? Math.max(0, totalPaid - t.total);
  const due = options.balance_due ?? Math.max(0, t.total - totalPaid);
  const isCredit = Boolean(options.is_credit_sale || due > 0);

  const sale = {
    id: S.editingSale.id,
    invoice_no: S.editingSale.invoice_no,
    terminal: TERMINAL,
    cashier: CASHIER,
    customer_id: $('customer').value,
    customer: $('customer').selectedOptions[0]?.text || 'Walk-in customer',
    created_at: S.editingSale.original?.transaction_date || S.editingSale.original?.created_at || new Date().toISOString(),
    items: S.cart.map((c) => ({
      item_id: c.id,
      product_id: c.product_id ?? c.id,
      variation_id: c.variation_id ?? c.id,
      sell_line_id: c.sell_line_id,
      name: c.name,
      qty: c.qty,
      unit_price: c.price
    })),
    subtotal: t.sub,
    discount: t.disc,
    tax_rate_id: S.orderTax?.id || null,
    tax_name: S.orderTax ? `${S.orderTax.name} (${+S.orderTax.rate}%)` : '',
    tax: t.tax || 0,
    total: t.total,
    is_credit_sale: isCredit,
    total_paid: totalPaid,
    balance_due: due,
    change: change,
    payments: payments,
    payment: {
      method: payments[0]?.method || (isCredit ? 'credit' : 'cash'),
      tendered: totalPaid,
      change: change
    },
    note: options.note || S.editingSale.original?.additional_notes || S.editingSale.original?.note || '',
    status: 'final'
  };

  if (S.editingSale.is_local) {
    const idx = S.queue.findIndex((q) => q.invoice_no === S.editingSale.invoice_no);
    if (idx !== -1) {
      const oldSale = S.queue[idx];
      (oldSale.items || []).forEach((i) => {
        const p = PRODUCTS.find((x) => x.id === i.item_id);
        if (p && p.stock < 9999) p.stock += i.qty;
      });
      sale.items.forEach((i) => {
        const p = PRODUCTS.find((x) => x.id === i.item_id);
        if (p && p.stock < 9999) p.stock = Math.max(0, p.stock - i.qty);
      });
      S.queue[idx] = { ...sale, uuid: oldSale.uuid };
      await Promise.all([saveQueue(), saveStock()]);
    }
    beepSale();
    printSale(sale);
    toast(`Pending invoice ${sale.invoice_no} updated!`);
    cancelEditing();
    fetchRecentTransactions(false);
    if (isOnline()) sync();
    return;
  }

  // Cloud sale update
  try {
    if (!isOnline()) throw new Error('You are offline. Connect to update a cloud invoice.');
    toast(`Updating invoice ${sale.invoice_no} on cloud...`);
    const body = buildSellBody(sale);
    // Existing lines and payments are updated by id; new ones are added; lines left out are removed by the server.
    body.products = body.products.map((p, i) => (sale.items[i].sell_line_id ? { ...p, sell_line_id: sale.items[i].sell_line_id } : p));
    const payIds = S.editingSale.payment_ids || [];
    body.payments = body.payments.map((p, i) => (payIds[i] ? { ...p, payment_id: payIds[i] } : p));
    // Docs: change_return_id is the id of the existing change-return payment, so it is updated, not added again.
    const crLine = (S.editingSale.original?.payment_lines || []).find((p) => +p.is_return === 1);
    if (crLine?.id) body.change_return_id = crLine.id;
    const r = await api('PUT', `/connector/api/sell/${S.editingSale.id}`, body);
    logSync(sale, r, 'PUT sell ' + S.editingSale.id);
    const j = Array.isArray(r.json) ? (r.json[0]?.original ?? r.json[0]) : r.json;
    if (!r.ok || j?.error || j?.success === false || j?.success === 0) {
      const err = (typeof j?.error === 'string' ? j.error : j?.error?.message) || j?.message || j?.msg || `HTTP ${r.status}`;
      throw new Error(err);
    }
    beepSale();
    printSale(sale, S.editingSale.original?.invoice_url);
    toast(`Invoice ${sale.invoice_no} updated on cloud!`);
    cancelEditing();
    fetchRecentTransactions(false);
    pullData(true);
  } catch (err) {
    toast(`Update failed: ${err.message}`);
  }
}

async function completeSale(optionsOrMethod, tendered) {
  if (!cartStockOk()) return;
  if (S.editingSale) {
    await completeEditSale(optionsOrMethod, tendered);
    return;
  }
  const t = totals();
  let options = {};
  if (typeof optionsOrMethod === 'string') {
    const method = optionsOrMethod;
    const tend = tendered ?? t.total;
    options = {
      payments: [{ method, amount: Math.round(Math.max(t.total, tend) * 100) / 100 }],
      is_credit_sale: false,
      total_paid: Math.round(Math.max(t.total, tend) * 100) / 100,
      balance_due: 0,
      change: Math.max(0, tend - t.total),
      note: ''
    };
  } else {
    options = optionsOrMethod || {};
  }

  const payments = options.payments || [];
  const totalPaid = options.total_paid ?? payments.reduce((a, b) => a + (Number(b.amount) || 0), 0);
  const change = options.change ?? Math.max(0, totalPaid - t.total);
  const due = options.balance_due ?? Math.max(0, t.total - totalPaid);
  const isCredit = Boolean(options.is_credit_sale || due > 0);

  const sale = {
    uuid: crypto.randomUUID(),
    invoice_no: invoiceNo(),
    terminal: TERMINAL,
    cashier: CASHIER,
    customer_id: $('customer').value,
    customer: $('customer').selectedOptions[0]?.text || 'Walk-in customer',
    created_at: new Date().toISOString(),
    items: S.cart.map((c) => ({
      item_id: c.id,
      product_id: c.product_id ?? c.id,
      variation_id: c.variation_id ?? c.id,
      name: c.name,
      qty: c.qty,
      unit_price: c.price
    })),
    subtotal: t.sub,
    discount: t.disc,
    tax_rate_id: S.orderTax?.id || null,
    tax_name: S.orderTax ? `${S.orderTax.name} (${+S.orderTax.rate}%)` : '',
    tax: t.tax || 0,
    total: t.total,
    is_credit_sale: isCredit,
    total_paid: totalPaid,
    balance_due: due,
    change: change,
    payments: payments,
    payment: {
      method: payments[0]?.method || (isCredit ? 'credit' : 'cash'),
      tendered: totalPaid,
      change: change
    },
    note: options.note || '',
    status: 'pending'
  };

  // Local-first: stock goes down and the sale is queued before anything touches the network.
  sale.items.forEach((i) => {
    const p = PRODUCTS.find((x) => x.id === i.item_id);
    if (p && p.stock < 9999) p.stock = Math.max(0, p.stock - i.qty);
  });
  S.queue.push(sale);
  S.seq++;

  // Update cash register session metrics
  if (S.register && S.register.status === 'open') {
    S.register.total_sales = Math.round(((S.register.total_sales || 0) + sale.total) * 100) / 100;
    const rawPayments = sale.payments && sale.payments.length ? sale.payments : (sale.payment ? [{ method: sale.payment.method, amount: Math.min(sale.total, sale.payment.tendered) }] : []);
    let cashPaid = 0, cardPaid = 0, otherPaid = 0;
    netPayments(rawPayments, sale.total).forEach((p) => {
      const amt = Number(p.amount) || 0;
      if (p.method === 'cash') cashPaid += amt;
      else if (p.method === 'card') cardPaid += amt;
      else otherPaid += amt;
    });
    S.register.cash_sales = Math.round(((S.register.cash_sales || 0) + cashPaid) * 100) / 100;
    S.register.card_sales = Math.round(((S.register.card_sales || 0) + cardPaid) * 100) / 100;
    S.register.other_sales = Math.round(((S.register.other_sales || 0) + otherPaid) * 100) / 100;
    S.register.card_slips = (S.register.card_slips || 0) + rawPayments.filter((p) => p.method === 'card' && Number(p.amount) > 0).length;
    S.register.cheques = (S.register.cheques || 0) + rawPayments.filter((p) => p.method === 'cheque' && Number(p.amount) > 0).length;
    sale.register_id = S.register.id;
  }

  await Promise.all([saveQueue(), saveSeq(), saveStock(), saveRegister()]);
  updateRegisterUI();

  beepSale();
  S.lastSale = sale;
  window.posAPI.set('last_sale', sale);
  delete custDueCache[sale.customer_id];
  clearCart();
  renderGrid();
  updateNet();
  toast(`${sale.invoice_no} saved` + (isOnline() ? '' : ' (offline, will sync later)'));
  // Not awaited: the payment dialog closes right away while the preview window is open.
  printNewSale(sale).finally(() => { if (isOnline()) sync(); });
}

function renderReceiptPayments(s) {
  if (s.is_credit_sale && (!s.total_paid || s.total_paid === 0)) {
    return `<tr><td colspan="2" style="text-align:center;font-weight:bold;padding:4px 0;border-top:1px dashed #000">*** 100% CREDIT SALE ***</td></tr>
    <tr><td><b>Balance Due</b></td><td style="text-align:right"><b>${Math.round(s.total)}</b></td></tr>`;
  }

  let lines = '';
  const rawList = s.payments && s.payments.length
    ? s.payments
    : (s.payment ? [{ method: s.payment.method, amount: s.payment.tendered }] : []);

  rawList.forEach((p) => {
    if (Number(p.amount) > 0) {
      lines += `<tr><td>${esc(p.method).toUpperCase()}</td><td style="text-align:right">${Math.round(p.amount)}</td></tr>`;
    }
  });

  if (s.change > 0) {
    lines += `<tr><td>Change</td><td style="text-align:right">${Math.round(s.change)}</td></tr>`;
  }
  if (s.balance_due > 0) {
    lines += `<tr><td style="font-weight:bold;border-top:1px dashed #000">BALANCE DUE</td><td style="text-align:right;font-weight:bold;border-top:1px dashed #000">${Math.round(s.balance_due)}</td></tr>`;
  }
  return lines;
}

function receiptHTML(s) {
  const rows = s.items
    .map((i) => `<tr><td>${i.name}<br><small>${i.qty} x ${i.unit_price}</small></td><td style="text-align:right">${Math.round(i.qty * i.unit_price * 100) / 100}</td></tr>`)
    .join('');
  return `<html><body style="font:12px monospace;width:72mm;margin:0;padding:4mm">
  <div style="text-align:center"><b style="font-size:15px">${esc(S.cfg.storeName || 'Store')}</b><br>${esc(S.cfg.storeAddr || '')}${S.cfg.storePhone ? '<br>' + esc(S.cfg.storePhone) : ''}<br>-----------------------------</div>
  <div>Inv: ${s.invoice_no}<br>${new Date(s.created_at).toLocaleString()}<br>Cashier: ${s.cashier}<br>Customer: ${s.customer}</div>
  <table style="width:100%;margin-top:6px;border-top:1px dashed #000;border-bottom:1px dashed #000">${rows}</table>
  <table style="width:100%">
    <tr><td>Subtotal</td><td style="text-align:right">${Math.round(s.subtotal)}</td></tr>
    <tr><td>Discount</td><td style="text-align:right">${Math.round(s.discount)}</td></tr>
    ${s.tax > 0 ? `<tr><td>Tax ${esc(s.tax_name || '')}</td><td style="text-align:right">${Math.round(s.tax)}</td></tr>` : ''}
    <tr><td><b>Total</b></td><td style="text-align:right"><b>${Math.round(s.total)}</b></td></tr>
    ${renderReceiptPayments(s)}
  </table>
  ${s.note ? `<div style="margin-top:6px;font-size:11px">Note: ${esc(s.note)}</div>` : ''}
  <div style="text-align:center;margin-top:8px">Thank you!</div></body></html>`;
}

// ---------- Sync ----------
function updateNet() {
  const on = isOnline();
  $('netPill').className = 'pill ' + (on ? 'online' : 'offline');
  $('netText').textContent = on ? 'Online' : 'Offline';
  const held = S.queue.filter((q) => q.hold).length;
  $('pendCount').textContent = S.queue.length + (held ? ` · ${held} on hold` : '');
  $('pendCount').classList.toggle('has', S.queue.length > 0);
  if ($('dash') && onDash()) renderDashboard();
}

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const pad = (n) => String(n).padStart(2, '0');
function dt(iso) {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// ----- Cloud API (UltimatePOS Connector) -----
async function oauth(params) {
  const base = S.cfg.baseUrl.replace(/\/+$/, '');
  const r = await window.posAPI.request({
    method: 'POST',
    url: base + '/oauth/token',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: { client_id: S.cfg.clientId, client_secret: S.cfg.clientSecret, scope: '', ...params }
  });
  if (r.network) throw new Error('Server not reachable');
  if (!r.ok) throw new Error(r.json?.message || r.json?.error_description || 'Login failed (HTTP ' + r.status + ')');
  S.token = { access: r.json.access_token, refresh: r.json.refresh_token };
  await window.posAPI.set('token', S.token);
}

async function api(method, path, body, retried) {
  if (!S.cfg.baseUrl || !S.token) throw new Error('Not signed in. Please sign in.');
  const r = await window.posAPI.request({
    method,
    url: S.cfg.baseUrl.replace(/\/+$/, '') + path,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: 'Bearer ' + S.token.access },
    body
  });
  if (r.status === 401 && !retried) {
    try {
      await oauth({ grant_type: 'refresh_token', refresh_token: S.token.refresh });
    } catch {
      S.token = null;
      await window.posAPI.set('token', null);
      openLogin('Session expired. Please log in again.');
      throw new Error('Session expired. Please log in again.');
    }
    return api(method, path, body, true);
  }
  return r;
}

function buildSellBody(sale) {
  const rawPayments = sale.payments && sale.payments.length
    ? sale.payments
    : (sale.payment ? [{ amount: sale.payment.tendered ?? sale.total, method: sale.payment.method }] : []);

  const payments = rawPayments
    .filter((p) => Number(p.amount) > 0)
    .map((p) => ({
      amount: Math.round(Number(p.amount) * 100) / 100,
      method: p.method || 'cash',
      note: p.note || ''
    }));

  const totalPaid = Math.round(payments.reduce((a, b) => a + Number(b.amount), 0) * 100) / 100;
  const total = Math.round((Number(sale.total) || 0) * 100) / 100;
  // Same as the web POS: payments carry what the customer handed over, change_return the cash given back.
  const changeReturn = Math.max(0, Math.round((totalPaid - total) * 100) / 100);
  const isCredit = Boolean(sale.is_credit_sale || totalPaid < total);

  const body = {
    location_id: +S.cfg.locationId,
    contact_id: +sale.customer_id,
    transaction_date: dt(sale.created_at),
    invoice_no: sale.invoice_no,
    status: 'final',
    is_credit_sale: isCredit ? 1 : 0,
    discount_amount: sale.discount,
    discount_type: 'fixed',
    // Docs (Update sell): tax_rate_id is the tax rate applied to the whole sale; null clears it.
    tax_rate_id: sale.tax_rate_id || null,
    products: sale.items.map((i) => ({ product_id: i.product_id, variation_id: i.variation_id, quantity: i.qty, unit_price: i.unit_price })),
    payments: payments.length > 0 ? payments : [{ amount: 0, method: 'cash' }],
    change_return: changeReturn
  };

  if (isCredit) {
    body.payment_status = totalPaid === 0 ? 'due' : 'partial';
  } else {
    body.payment_status = 'paid';
  }

  if (sale.note) {
    // The API field is sale_note (stored by the cloud as additional_notes); both are sent for older servers.
    body.sale_note = sale.note;
    body.additional_notes = sale.note;
  }

  return body;
}

// The cloud may answer with an object, or with an array of wrapped responses. Normalise both.
function parseSell(r) {
  const j = r.json;
  const o = Array.isArray(j) ? (j[0]?.original ?? j[0]) : j;
  const isTx = o && typeof o === 'object' && o.type === 'sell' && o.invoice_no;
  const d = o?.data;
  const created = isTx ? o : Array.isArray(d) ? d[0] : d;
  const error = o?.error?.message || (typeof o?.error === 'string' ? o.error : '') || o?.message || o?.msg || '';
  const failed = !r.ok || o?.error || o?.success === false || o?.success === 0;
  if (!failed && (created?.id || created?.invoice_no)) return { created };
  // HTTP 2xx but nothing we recognise: the sale MAY exist on the cloud, so it must never be re-sent blindly.
  if (!failed && !error) return { error: 'Unclear reply from cloud (HTTP ' + r.status + '). Check the cloud sales list.', unclear: true };
  return { error: error || (j ? 'Cloud did not create the sale' : 'Cloud did not return JSON (HTTP ' + r.status + ')') };
}

async function pushSale(sale) {
  if (!S.cfg.baseUrl || !S.token) throw new Error('Not signed in. Please sign in.');
  // Duplicate guard: if a timeout hid a successful earlier push, the invoice already exists on the cloud.
  const chk = await api('GET', '/connector/api/sell?per_page=5&invoice_no=' + encodeURIComponent(sale.invoice_no));
  if (chk.network) throw new Error('network');
  const dup = chk.ok && (chk.json?.data || []).find((s) => s.invoice_no === sale.invoice_no);
  if (dup) {
    logSync(sale, chk, 'already on cloud, skipped');
    return { dup: true, id: dup.id, url: dup.invoice_url, ref: sale.invoice_no + ' (already on cloud)' };
  }

  // Try the documented { sells: [..] } wrapper first, then the flat body. Only retry on "Invalid form data",
  // which means nothing was created. The format that works is remembered.
  const body = buildSellBody(sale);
  const modes = S.cfg.sellMode === 'flat' ? ['flat', 'wrapped'] : ['wrapped', 'flat'];
  let last = { error: '' };
  for (const mode of modes) {
    const r = await api('POST', '/connector/api/sell', mode === 'wrapped' ? { sells: [body] } : body);
    logSync(sale, r, 'POST sell (' + mode + ')');
    if (r.network) throw new Error('network');
    const res = parseSell(r);
    if (res.created) {
      if (S.cfg.sellMode !== mode) {
        S.cfg.sellMode = mode;
        await window.posAPI.set('config', S.cfg);
      }
      const c = res.created;
      return { id: c.id, url: c.invoice_url, ref: `${sale.invoice_no} -> cloud #${c.id ?? '?'}${c.invoice_no && c.invoice_no !== sale.invoice_no ? ' (' + c.invoice_no + ')' : ''}` };
    }
    last = res;
    if (res.unclear) {
      const e = new Error(res.error);
      e.hold = true;
      throw e;
    }
    if (!/invalid form data/i.test(res.error)) break;
  }
  throw new Error(last.error || 'Cloud did not create the sale');
}

function logSync(sale, r, note) {
  const body = r.network ? r.error : JSON.stringify(r.json ?? r.text ?? '').slice(0, 400);
  S.log.unshift({ t: new Date().toLocaleTimeString(), inv: sale.invoice_no, status: r.status, note: note || '', body });
  S.log = S.log.slice(0, 30);
  window.posAPI.set('synclog', S.log);
  renderLog();
}

function renderLog() {
  const el = $('logBox');
  if (el) el.textContent = S.log.map((l) => `${l.t} ${l.inv} [${l.status}] ${l.note}\n  ${l.body}`).join('\n') || 'No sync activity yet.';
}

async function pullData(silent) {
  if (!S.cfg.baseUrl || !S.token) return silent ? null : toast('Sign in first to connect to the cloud');
  if (!isOnline()) return silent ? null : toast('Offline');
  try {
    const loc = S.cfg.locationId ? '&location_id=' + S.cfg.locationId : '';
    const pr = await api('GET', '/connector/api/product?per_page=-1' + loc);
    if (pr.network) throw new Error('Server not reachable');
    if (!pr.ok) throw new Error(pr.json?.message || 'Products: HTTP ' + pr.status);
    const items = [];
    for (const p of pr.json.data || []) {
      for (const pv of p.product_variations || []) {
        for (const v of pv.variations || []) {
          const vld = (v.variation_location_details || []).find((x) => !S.cfg.locationId || String(x.location_id) === String(S.cfg.locationId));
          const single = !v.name || String(v.name).toUpperCase() === 'DUMMY';
          items.push({
            id: v.id,
            product_id: p.id,
            variation_id: v.id,
            sku: String(v.sub_sku || p.sku || ''),
            name: single ? p.name : `${p.name} - ${v.name}`,
            cat: p.category?.name || 'Other',
            decimal: !!+(p.unit?.allow_decimal),
            unit: p.unit?.short_name || '',
            price: parseFloat(v.sell_price_inc_tax ?? v.default_sell_price) || 0,
            track: !!+p.enable_stock,
            stock: +p.enable_stock ? parseFloat(vld?.qty_available) || 0 : 9999
          });
        }
      }
    }
    if (!items.length) throw new Error('No products returned for this location');
    // Sales not yet pushed must still reduce the stock shown here.
    S.queue.forEach((s) => s.items.forEach((i) => {
      const p = items.find((x) => x.id === i.item_id);
      if (p && p.stock < 9999) p.stock = Math.max(0, p.stock - i.qty);
    }));
    PRODUCTS = items;
    S.cat = 'All';
    await window.posAPI.set('catalog', PRODUCTS);
    await saveStock();

    await loadOversellingSetting();
    await loadTaxes();

    const cr = await api('GET', '/connector/api/contactapi?type=customer&per_page=-1');
    if (cr.ok) {
      S.customers = (cr.json.data || []).map((c) => ({ id: c.id, name: String(c.name || '').trim(), mobile: c.mobile || '', is_default: c.is_default }));
      await window.posAPI.set('customers', S.customers);
      renderCustomers();
    }

    try {
      const pmr = await api('GET', '/connector/api/payment-methods');
      if (pmr.ok && pmr.json) {
        const raw = pmr.json.data || pmr.json;
        let pms = [];
        if (Array.isArray(raw)) {
          pms = raw.map((m) => ({ id: String(m.name || m.id || m.value || m.key), name: String(m.label || m.name || m.value) }));
        } else if (typeof raw === 'object') {
          pms = Object.entries(raw).map(([k, v]) => ({ id: String(k), name: String(v) }));
        }
        if (pms.length) {
          S.paymentMethods = pms;
          await window.posAPI.set('paymentMethods', S.paymentMethods);
        }
      }
    } catch {}
    renderChips();
    renderGrid();
    if (!silent) toast(`${items.length} items loaded from cloud`);
  } catch (e) {
    if (!silent) toast('Pull failed: ' + e.message);
    else console.warn(e);
  }
}

// ---------- Dashboard ----------
const onDash = () => !$('dash').hidden;

function showDashboard() {
  // replay the entrance each time the dashboard opens
  $('dash').classList.remove('enter');
  void $('dash').offsetWidth;
  $('dash').classList.add('enter');
  $('dash').hidden = false;
  document.body.classList.add('on-dash');
  updateDashClock();
  renderDashboard();
  loadDashboard();
  $('dashPos').focus();
}

function showPOS() {
  $('dash').hidden = true;
  document.body.classList.remove('on-dash');
  renderGrid();
  $('search').focus();
}

// Figures count up from their last value, so a refresh shows what changed.
function tweenMoney(el, to, money = true) {
  const from = Number(el.dataset.v || 0);
  el.dataset.v = to;
  const show = (v) => (el.textContent = money ? fmt(v) : String(Math.round(v)));
  if (from === to || matchMedia('(prefers-reduced-motion: reduce)').matches) return show(to);
  const t0 = performance.now(), dur = 700;
  const step = (now) => {
    const k = Math.min(1, (now - t0) / dur);
    const e = 1 - Math.pow(1 - k, 3);
    show(k < 1 ? Math.round(from + (to - from) * e) : to);
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen?.();
  else document.documentElement.requestFullscreen?.().catch(() => toast('Full screen is not available'));
}

function updateDashClock() {
  const now = new Date();
  $('dashTerm').textContent = 'Terminal ' + TERMINAL;
  $('dashUser').textContent = CASHIER;
  $('dashInitials').textContent = $('cashierInitials').textContent;
  const on = isOnline();
  $('dashNetState').classList.toggle('off', !on);
  $('dashNetState').lastElementChild.textContent = on ? 'Online' : 'Offline';
  $('dashTime').textContent = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  $('dashDate').textContent = now.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  $('dashWho').textContent = `Terminal ${TERMINAL} · ${CASHIER}` + (S.register?.status === 'open' ? ' · Register open' : ' · Register closed');
}

let dashCloud = null; // today's figures from the cloud: { total, net, due, bills, dueBills, at }

// Amount actually kept for one cloud sell: payments minus change given back.
function sellPaid(x) {
  return (x.payment_lines || []).reduce((a, p) => a + (+p.is_return === 1 ? -1 : 1) * (Number(p.amount) || 0), 0);
}

async function loadDashboard() {
  if (!isOnline() || !S.token) { renderDashboard(); return; }
  $('dashNote').textContent = 'Loading today from cloud...';
  try {
    const d = ymd(new Date());
    const loc = S.cfg.locationId ? `&location_id=${S.cfg.locationId}` : '';
    const r = await api('GET', `/connector/api/sell?per_page=-1&start_date=${d}&end_date=${d}${loc}`);
    logSync({ invoice_no: 'dashboard' }, r, 'GET sell (today)');
    const list = r.ok ? sellList(r.json) : null;
    if (!list) throw new Error(r.json?.message || 'HTTP ' + r.status);
    const today = list.filter((x) => (!x.type || x.type === 'sell') && (!x.status || x.status === 'final')
      && (!x.transaction_date || ymd(parseDate(x.transaction_date) || new Date()) === d));
    let total = 0, net = 0, due = 0, dueBills = 0;
    today.forEach((x) => {
      const t = Number(x.final_total) || 0;
      const paid = Math.min(t, Math.max(0, sellPaid(x)));
      total += t; net += paid;
      if (t - paid > 0.005) { due += t - paid; dueBills++; }
    });
    dashCloud = { total, net, due, bills: today.length, dueBills, invs: new Set(today.map((x) => x.invoice_no)), at: new Date() };
  } catch (e) {
    $('dashNote').textContent = 'Could not load cloud figures (' + e.message + '). Showing bills on this PC only.';
    dashCloud = null;
  }
  renderDashboard();
}

function renderDashboard() {
  // Bills made today on this PC that have not reached the cloud yet are added on top.
  const d = ymd(new Date());
  const local = S.queue.filter((q) => ymd(new Date(q.created_at)) === d && !(dashCloud?.invs?.has(q.invoice_no)));
  let total = dashCloud?.total || 0, net = dashCloud?.net || 0, due = dashCloud?.due || 0;
  let bills = dashCloud?.bills || 0, dueBills = dashCloud?.dueBills || 0;
  local.forEach((q) => {
    const t = Number(q.total) || 0;
    const paid = Math.min(t, Math.max(0, (Number(q.total_paid) || 0) - (Number(q.change) || 0)));
    total += t; net += paid; bills++;
    if (t - paid > 0.005) { due += t - paid; dueBills++; }
  });
  tweenMoney($('dashTotal'), total);
  $('dashTotalSub').textContent = `${bills} bill${bills === 1 ? '' : 's'}` + (bills ? ` · avg ${fmt(Math.round(total / bills))}` : '');
  tweenMoney($('dashNet'), net);
  $('dashNetSub').textContent = total > 0 ? `${Math.round((net / total) * 100)}% of total received` : 'After change returned';
  tweenMoney($('dashDue'), due);
  $('dashDueSub').textContent = `${dueBills} credit bill${dueBills === 1 ? '' : 's'}`;
  tweenMoney($('dashPend'), S.queue.length, false);
  $('dashPendSub').textContent = S.queue.length ? 'Sync from the POS header when online' : 'All bills on cloud';
  $('dashPend').classList.toggle('warn', S.queue.length > 0);
  if (dashCloud) $('dashNote').textContent = 'Updated ' + dashCloud.at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + (local.length ? ` · includes ${local.length} bill(s) not yet synced` : '');
  else if (!isOnline()) $('dashNote').textContent = 'Offline · showing bills on this PC only';
}

// ---------- Order tax ----------
// Tax rates from the cloud (Settings > Tax rates). Kept on this PC so the picker works offline too.
async function loadTaxes() {
  try {
    const r = await api('GET', '/connector/api/tax');
    logSync({ invoice_no: 'taxes' }, r, 'GET tax');
    if (!r.ok || !r.json) return false;
    const raw = Array.isArray(r.json.data) ? r.json.data : Array.isArray(r.json) ? r.json : [];
    S.taxes = raw
      .filter((t) => t && t.id != null)
      .map((t) => ({ id: t.id, name: String(t.name || 'Tax').trim(), rate: Number(t.amount ?? t.rate ?? 0), group: !!+(t.is_tax_group || 0) }));
    await window.posAPI.set('taxes', S.taxes);
    return true;
  } catch (e) {
    console.warn('Could not load tax rates:', e);
    return false;
  }
}

function openTaxPicker() {
  renderTaxList();
  $('taxMsg').className = 'setmsg';
  $('taxMsg').textContent = S.taxes.length ? '' : 'No tax rates loaded. Press Reload rates, or add rates on the cloud POS under Settings > Tax rates.';
  $('taxDlg').showModal();
}

function renderTaxList() {
  const cur = S.orderTax?.id ?? null;
  const t = totals();
  const base = t.sub - t.disc;
  const row = (id, name, rate, sub) => `<button class="taxopt${String(cur) === String(id) ? ' sel' : ''}" data-tax="${esc(id)}">
      <span class="tradio"></span>
      <span class="tname">${esc(name)}${sub ? `<small>${esc(sub)}</small>` : ''}</span>
      <span class="trate">${rate == null ? '' : +rate + '%'}</span>
      <span class="tval">${rate == null ? '' : fmt(Math.round(base * rate) / 100)}</span>
    </button>`;
  $('taxList').innerHTML = row('', 'No tax', null, 'Remove order tax from this bill')
    + S.taxes.map((x) => row(x.id, x.name, x.rate, x.group ? 'Tax group' : '')).join('');
}

function applyTax(id) {
  if (id === '') S.orderTax = null;
  else {
    const x = S.taxes.find((t) => String(t.id) === String(id));
    if (!x) return;
    S.orderTax = { id: x.id, name: x.name, rate: x.rate };
  }
  $('taxDlg').close();
  renderCart();
  toast(S.orderTax ? `${S.orderTax.name} (${+S.orderTax.rate}%) applied` : 'Order tax removed');
}

// Reads "Allow overselling" from the cloud business POS settings. Keeps the last known value if it cannot be read.
async function loadOversellingSetting() {
  try {
    const r = await api('GET', '/connector/api/business-details');
    if (!r.ok || !r.json) return;
    const b = r.json.data || r.json;
    let ps = b?.pos_settings;
    if (typeof ps === 'string') { try { ps = JSON.parse(ps); } catch { ps = null; } }
    if (!ps || typeof ps !== 'object') return;
    const allow = !!+(ps.allow_overselling || 0);
    if (S.cfg.allowOverselling !== allow) {
      S.cfg.allowOverselling = allow;
      await window.posAPI.set('config', S.cfg);
    }
  } catch (e) {
    console.warn('Could not read overselling setting:', e);
  }
}

function applyCfg() {
  TERMINAL = S.cfg.terminal || 'T1';
  CASHIER = S.token ? (S.cfg.cashier || S.cfg.username || '-') : '-';
  $('terminal').textContent = 'Terminal ' + TERMINAL;
  $('cashier').textContent = CASHIER;
  const parts = CASHIER === '-' ? [] : CASHIER.trim().split(/\s+/);
  $('cashierInitials').textContent = parts.length ? (parts[0][0] + (parts[1]?.[0] || '')).toUpperCase() : '–';
  syncEditBanner();
}

function renderCustomers() {
  const list = S.customers.length ? S.customers : [{ id: 1, name: 'Walk-in customer', is_default: 1 }];
  const sel = $('customer');
  const cur = sel.value;
  sel.innerHTML = list.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('');
  const def = list.find((c) => c.is_default);
  sel.value = cur && list.some((c) => String(c.id) === cur) ? cur : String((def || list[0]).id);
}

// ---------- New customer ----------
function openNewCustomer() {
  if (!S.token) return toast('Sign in first');
  ['custFirst', 'custLast', 'custMobile', 'custEmail', 'custAddr', 'custCity', 'custTax'].forEach((id) => ($(id).value = ''));
  $('custMsg').className = 'setmsg';
  $('custMsg').textContent = isOnline() ? '' : 'You are offline. A new customer can only be added online.';
  $('custSave').disabled = false;
  $('custDlg').showModal();
  $('custFirst').focus();
}

async function saveNewCustomer() {
  const msg = $('custMsg');
  const v = (id) => $(id).value.trim();
  const first = v('custFirst');
  const mobile = v('custMobile');
  const email = v('custEmail');
  const fail = (t, id) => { msg.className = 'setmsg'; msg.textContent = t; if (id) $(id).focus(); };
  if (!first) return fail('First name is required.', 'custFirst');
  if (!mobile) return fail('Mobile number is required.', 'custMobile');
  if (!/^[+\d][\d\s()-]{6,}$/.test(mobile)) return fail('Enter a valid mobile number.', 'custMobile');
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail('Enter a valid email or leave it empty.', 'custEmail');
  if (!isOnline()) return fail('You are offline. Connect to the internet to add a customer.');

  // Same mobile already in the list: offer to use that customer instead of creating a duplicate.
  const digits = mobile.replace(/\D/g, '');
  const dup = S.customers.find((c) => c.mobile && String(c.mobile).replace(/\D/g, '').endsWith(digits.slice(-10)));
  if (dup && confirm(`${dup.name} already has mobile ${dup.mobile}.\n\nSelect that customer instead of adding a new one?`)) {
    $('customer').value = String(dup.id);
    $('custDlg').close();
    return;
  }

  const body = { type: 'customer', first_name: first, mobile };
  const opt = { last_name: v('custLast'), email, address_line_1: v('custAddr'), city: v('custCity'), tax_number: v('custTax') };
  Object.entries(opt).forEach(([k, val]) => { if (val) body[k] = val; });

  $('custSave').disabled = true;
  msg.className = 'setmsg ok';
  msg.textContent = 'Saving...';
  try {
    const r = await api('POST', '/connector/api/contactapi', body);
    logSync({ invoice_no: 'customer' }, r, 'POST contactapi');
    if (r.network) throw new Error('Server not reachable');
    const d = r.json?.data || r.json;
    if (!r.ok || !d?.id) {
      const errs = r.json?.errors ? Object.values(r.json.errors).flat().join(' ') : '';
      throw new Error(errs || r.json?.message || r.json?.error?.message || 'HTTP ' + r.status);
    }
    const name = String(d.name || [first, v('custLast')].filter(Boolean).join(' ')).trim();
    S.customers = S.customers.filter((c) => c.id !== d.id);
    S.customers.push({ id: d.id, name, mobile: d.mobile || mobile, is_default: 0 });
    S.customers.sort((a, b) => (b.is_default || 0) - (a.is_default || 0) || a.name.localeCompare(b.name));
    await window.posAPI.set('customers', S.customers);
    renderCustomers();
    $('customer').value = String(d.id);
    $('custDlg').close();
    toast(`Customer ${name} added${d.contact_id ? ' (' + d.contact_id + ')' : ''}`);
  } catch (e) {
    fail('Could not add customer: ' + e.message);
  } finally {
    $('custSave').disabled = false;
  }
}

function openSettings() {
  $('cfgUrl').value = S.cfg.baseUrl || '';
  $('cfgCid').value = S.cfg.clientId || '';
  $('cfgSec').value = S.cfg.clientSecret || '';
  $('cfgLoc').value = S.cfg.locationId || '';
  $('cfgTerm').value = S.cfg.terminal || 'T1';
  const sc = S.cfg.scale || {};
  $('scPre').value = sc.prefix || '';
  $('scSku').value = sc.skuLen || '';
  $('scInt').value = sc.intLen || '';
  $('scFrac').value = sc.fracLen || '';
  $('setMsg').className = 'setmsg ok';
  $('setMsg').textContent = S.token ? 'Connected. Signed in as ' + CASHIER + '.' : '';
  $('setSave').disabled = false;
  renderLog();
  loadPrintSettings();
  $('setDlg').showModal();
}

async function loadPrintSettings() {
  if (!window.posAPI.getPrintCfg) return;
  const [cfg, list] = await Promise.all([window.posAPI.getPrintCfg(), window.posAPI.printers()]);
  const def = list.find((p) => p.isDefault);
  $('cfgPrinter').innerHTML = `<option value="">System default${def ? ' (' + esc(def.label) + ')' : ''}</option>`
    + list.map((p) => `<option value="${esc(p.name)}">${esc(p.label)}</option>`).join('');
  $('cfgPrinter').value = list.some((p) => p.name === cfg.printer) ? cfg.printer : '';
  $(cfg.preview === false ? 'pmDirect' : 'pmPreview').checked = true;
  $('cfgPrintSource').value = cfg.source === 'cloud' ? 'cloud' : 'local';
}

async function savePrintSettings() {
  await window.posAPI.setPrintCfg({ printer: $('cfgPrinter').value, preview: !$('pmDirect').checked, source: $('cfgPrintSource').value });
  toast('Print setting saved');
}

// Checks URL, client id and secret without a user: Passport checks the client before the user,
// so a bad client gives invalid_client and a good one complains about the missing username.
async function testServer(cfg) {
  const r = await window.posAPI.request({
    method: 'POST',
    url: cfg.baseUrl.replace(/\/+$/, '') + '/oauth/token',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: { grant_type: 'password', client_id: cfg.clientId, client_secret: cfg.clientSecret, scope: '' }
  });
  if (r.network) throw new Error('Server not reachable. Check the URL and the internet.');
  const err = r.json?.error || '';
  if (err === 'invalid_client') throw new Error('Client ID or Client secret is wrong.');
  if (r.status === 404 || (!r.json && !r.ok)) throw new Error('This URL is not an UltimatePOS server (HTTP ' + r.status + ').');
  if (r.status >= 500) throw new Error('Server error (HTTP ' + r.status + '). Try again later.');
}

async function saveSettings() {
  const msg = $('setMsg');
  const cfg = {
    baseUrl: $('cfgUrl').value.trim().replace(/\/+$/, ''),
    clientId: $('cfgCid').value.trim(),
    clientSecret: $('cfgSec').value.trim(),
    locationId: $('cfgLoc').value.trim(),
    terminal: ($('cfgTerm').value.trim() || 'T1').toUpperCase(),
    scale: readScale()
  };
  if (!cfg.baseUrl || !cfg.clientId || !cfg.clientSecret) {
    msg.className = 'setmsg';
    msg.textContent = 'Server URL, Client ID and Client secret are required.';
    return;
  }
  if (!/^https?:\/\//i.test(cfg.baseUrl)) cfg.baseUrl = 'https://' + cfg.baseUrl;
  const serverChanged = cfg.baseUrl !== S.cfg.baseUrl || cfg.clientId !== S.cfg.clientId || cfg.clientSecret !== S.cfg.clientSecret;
  const locChanged = cfg.locationId !== (S.cfg.locationId || '');
  if (serverChanged && S.token && !confirm('Changing the server will sign out ' + CASHIER + '. Continue?')) return;

  $('setSave').disabled = true;
  msg.className = 'setmsg ok';
  msg.textContent = serverChanged ? 'Checking server...' : 'Saving...';
  try {
    if (serverChanged) await testServer(cfg);
    S.cfg = { ...S.cfg, ...cfg };
    if (serverChanged) {
      // A login belongs to one server: start fresh and let the cashier sign in there.
      S.token = null;
      S.cfg.cashier = '';
      S.cfg.userId = null;
      await window.posAPI.set('token', null);
    }
    await window.posAPI.set('config', S.cfg);
    applyCfg();
    $('setDlg').close();
    if (!S.token) {
      openLogin();
      if (serverChanged) setLoginMsg('Server saved. Sign in to continue.', 'ok');
    } else {
      toast('Settings saved');
      if (locChanged) { await pullData(false); fetchRegisterStatus(true); }
    }
  } catch (e) {
    msg.className = 'setmsg';
    msg.textContent = e.message;
  } finally {
    $('setSave').disabled = false;
  }
}

// Runs after any successful password login: store details, cashier name, then fresh data.
async function afterLogin() {
  const cfg = S.cfg;
  try {
    const lr = await api('GET', '/connector/api/business-location');
    const locs = lr.json?.data || [];
    const loc = locs.find((l) => String(l.id) === cfg.locationId) || locs[0];
    if (loc) {
      S.cfg.locationId = String(loc.id);
      S.cfg.storeName = loc.name || '';
      S.cfg.storeAddr = [loc.landmark, loc.city].filter(Boolean).join(', ');
      S.cfg.storePhone = loc.mobile || '';
    }
    try {
      const ur = await api('GET', '/connector/api/user/loggedin');
      const u = ur.json?.data || ur.json;
      const nm = [u?.first_name, u?.last_name].filter(Boolean).join(' ').trim();
      S.cfg.cashier = nm || cfg.username;
      S.cfg.userId = u?.id ?? null;
    } catch { S.cfg.cashier = cfg.username; S.cfg.userId = null; }
    await window.posAPI.set('config', S.cfg);
    applyCfg();
    // A shift saved by an older version has no owner yet: it belongs to whoever signs in first.
    if (S.register && !S.register.user) { S.register.user = S.cfg.username; await saveRegister(); }
    if (!S.register || S.register.user !== S.cfg.username) await switchRegisterUser(S.register?.user, S.cfg.username);
    await pullData(false);
    fetchRegisterStatus(true);
    sync();
  } finally {
    applyCfg();
  }
}

function readScale() {
  return { prefix: $('scPre').value.trim(), skuLen: $('scSku').value.trim(), intLen: $('scInt').value.trim(), fracLen: $('scFrac').value.trim() };
}

async function saveScanner() {
  S.cfg.scale = readScale();
  await window.posAPI.set('config', S.cfg);
  $('setMsg').className = 'setmsg ok';
  $('setMsg').textContent = 'Scanner settings saved.';
}

// ---------- Login / Logout ----------
function isLoggedIn() {
  return Boolean(S.cfg.baseUrl && S.token);
}

function setLoginMsg(text, kind) {
  $('loginMsg').className = 'login-msg' + (text ? ' ' + (kind || 'err') : '');
  $('loginMsg').textContent = text || '';
}

function setLoginBusy(busy) {
  $('loginOk').disabled = busy;
  $('loginOk').classList.toggle('loading', busy);
  $('loginOk').querySelector('.lbl').textContent = busy ? 'Signing in...' : 'Sign in';
}

function updateLoginInfo() {
  const now = new Date();
  $('loginTime').textContent = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  $('loginDate').textContent = now.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const on = isOnline();
  $('loginNet').classList.toggle('off', !on);
  $('loginNetText').textContent = on ? 'Online' : 'Offline';
  $('loginPending').textContent = S.queue.length ? S.queue.length + ' bill(s) waiting to sync' : '';
  // Server settings can be opened here only for first-time setup; after that, only a signed-in user can change them.
  $('loginSettings').style.display = S.cfg.baseUrl ? 'none' : '';
}

function openLogin(msg) {
  const dlg = $('loginDlg');
  updateLoginInfo();
  $('loginUser').value = '';
  $('loginPass').value = '';
  $('loginPass').type = 'password';
  $('loginEye').textContent = 'Show';
  $('loginCaps').classList.remove('on');
  setLoginMsg(msg, msg && /logged out/i.test(msg) ? 'ok' : 'err');
  setLoginBusy(false);
  if (!dlg.open) dlg.showModal();
  $('loginUser').focus();
}

async function doLogin() {
  if ($('loginOk').disabled) return;
  const user = $('loginUser').value.trim();
  const pass = $('loginPass').value;
  if (!S.cfg.baseUrl || !S.cfg.clientId || !S.cfg.clientSecret) {
    return setLoginMsg('This POS is not connected to a server yet. Open Server settings.');
  }
  if (!user) {
    $('loginUser').focus();
    return setLoginMsg('Enter your username.');
  }
  if (!pass) {
    $('loginPass').focus();
    return setLoginMsg('Enter your password.');
  }
  if (!isOnline()) return setLoginMsg('You are offline. Connect to the internet to sign in.');
  setLoginMsg('');
  setLoginBusy(true);
  try {
    const prevUser = S.cfg.username;
    S.cfg.username = user;
    try {
      await oauth({ grant_type: 'password', username: user, password: pass });
    } catch (e) {
      S.cfg.username = prevUser;
      throw e;
    }
    $('loginPass').value = '';
    $('loginOk').querySelector('.lbl').textContent = 'Loading data...';
    await afterLogin();
    $('loginDlg').close();
    showDashboard();
  } catch (e) {
    const m = /invalid|credentials|401|incorrect/i.test(e.message) ? 'Wrong username or password.' : e.message;
    setLoginMsg(m);
    $('loginPass').select();
  } finally {
    setLoginBusy(false);
  }
}

function openLogout() {
  if (!S.token) return openLogin();
  // Shift handover checklist: [state, title, detail, action]
  const n = (k, w) => `${k} ${w}${k === 1 ? '' : 's'}`;
  const notes = [];
  if (S.editingSale) notes.push(['warn', `Editing ${S.editingSale.invoice_no}`, 'Unsaved changes to this invoice will be lost']);
  else if (S.cart.length) notes.push(['warn', `${n(S.cart.length, 'item')} in the cart`, 'The cart will be cleared']);
  if (S.queue.length) notes.push(['warn', `${n(S.queue.length, 'bill')} not synced`, isOnline() ? 'We sync them now. Any left are sent at the next login on this PC' : 'Offline. They stay on this PC and are sent at the next login']);
  else notes.push(['ok', 'All bills synced', 'Everything from this shift is on the cloud']);
  const regOpen = S.register && S.register.status === 'open';
  if (regOpen) notes.push(['warn', 'Cash register is open', 'Close it if your shift is over, otherwise it stays open for your next login', 'reg']);
  else notes.push(['ok', 'Cash register closed', 'Nothing to count']);
  if (S.held.length) notes.push(['info', `${n(S.held.length, 'held bill')}`, 'Stay saved on this PC']);
  const ic = { ok: '<path d="M20 6 9 17l-5-5"/>', warn: '<path d="M12 6v8"/><circle cx="12" cy="18.5" r="1.4" fill="currentColor" stroke="none"/>', info: '<rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/>' };
  $('logoutInitials').textContent = $('cashierInitials').textContent;
  $('logoutCashier').textContent = `${CASHIER} · Terminal ${TERMINAL}`;
  $('logoutNotes').innerHTML = notes.map(([c, t, d, a]) => `<li class="lo-${c}">
      <span class="lo-ic"><svg viewBox="0 0 24 24" aria-hidden="true">${ic[c]}</svg></span>
      <span class="lo-tx"><b>${esc(t)}</b><small>${esc(d)}</small></span>
      ${a === 'reg' ? '<button class="ghost lo-act" id="logoutReg">Close register</button>' : ''}
    </li>`).join('');
  $('logoutMsg').textContent = '';
  $('logoutOk').disabled = false;
  if ($('setDlg').open) $('setDlg').close();
  $('logoutDlg').showModal();
  $('logoutOk').focus();
}

async function doLogout() {
  $('logoutOk').disabled = true;
  if (S.queue.length && isOnline()) {
    $('logoutMsg').className = 'setmsg ok';
    $('logoutMsg').textContent = 'Syncing pending bills...';
    try { await sync(true); } catch {}
  }
  S.token = null;
  await window.posAPI.set('token', null);
  S.cfg.cashier = '';
  S.cfg.userId = null;
  await window.posAPI.set('config', S.cfg);
  // This cashier's open shift is parked on this PC and continues at their next login.
  await switchRegisterUser(S.cfg.username, null);
  S.recent = [];
  await saveRecent();
  updateRegisterUI();
  S.editingSale = null;
  clearCart();
  $('discount').value = '';
  $('customer').value = '';
  renderCustomers();
  applyCfg();
  renderCart();
  renderGrid();
  document.querySelectorAll('dialog[open]').forEach((d) => d.close());
  openLogin('Logged out.' + (S.queue.length ? ` ${S.queue.length} bill(s) still waiting to sync.` : ''));
}

function openQueue() {
  renderQueue();
  if (!$('queueDlg').open) $('queueDlg').showModal();
}

function renderQueue() {
  $('queueList').innerHTML = S.queue.length
    ? S.queue
        .map((s) => {
          const time = new Date(s.created_at).toLocaleString([], { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
          const note = s.hold ? 'On hold (unclear cloud reply)'
            : s.stockError ? `<span class="queue-err">Out of stock: ${esc(s.error)}</span>`
            : s.error ? esc(s.error) : 'Waiting to sync';
          return `<div class="heldrow"><div class="i"><b>${esc(s.invoice_no)}</b> &middot; ${fmt(s.total)}<br><small>${time} &middot; ${note}</small></div>
          <button class="ghost danger" data-rm="${esc(s.uuid)}">Remove</button></div>`;
        })
        .join('')
    : '<div class="empty">No pending bills</div>';
}

async function removeFromQueue(uuids) {
  const removed = S.queue.filter((x) => uuids.includes(x.uuid));
  S.queue = S.queue.filter((x) => !uuids.includes(x.uuid));
  // Put the stock back on this PC, since those sales will never reach the cloud.
  removed.forEach((s) => s.items.forEach((i) => {
    const p = PRODUCTS.find((x) => x.id === i.item_id);
    if (p && p.stock < 9999) p.stock += i.qty;
  }));
  await Promise.all([saveQueue(), saveStock()]);
  updateNet();
  renderQueue();
  renderGrid();
  if (isOnline()) pullData(true);
}

async function resolveHeld() {
  for (const s of S.queue.filter((x) => x.hold)) {
    const onCloud = window.confirm(
      `${s.invoice_no} (${fmt(s.total)}): the cloud's reply was unclear, so this sale may already be saved there.\n\n` +
      `Check the cloud's sales list for ${s.invoice_no}.\n\nOK = it IS on the cloud (remove from this queue)\nCancel = it is NOT there (send it again)`
    );
    if (onCloud) S.queue = S.queue.filter((x) => x.uuid !== s.uuid);
    else { s.hold = false; s.error = ''; s.explicit = true; s.nextTry = 0; }
  }
  await saveQueue();
  updateNet();
}

// Remembers which cloud sales belong to a shift, for the register's transaction_ids.
async function addSellToRegister(regId, sellId) {
  if (S.register && S.register.id === regId) {
    S.register.sell_ids = [...new Set([...(S.register.sell_ids || []), sellId])];
    await saveRegister();
    return;
  }
  const list = await loadRegCloses();
  const rec = list.find((x) => x.local_id === regId);
  if (rec) {
    rec.sell_ids = [...new Set([...rec.sell_ids, sellId])];
    await window.posAPI.set('register_closes', list);
    return;
  }
  const parked = (await window.posAPI.get('parked_registers')) || {};
  const pr = Object.values(parked).find((x) => x.id === regId);
  if (pr) {
    pr.sell_ids = [...new Set([...(pr.sell_ids || []), sellId])];
    await window.posAPI.set('parked_registers', parked);
  }
}

async function sync(manual) {
  if (S.syncing) return;
  if (!isOnline()) return manual && toast('Offline: nothing to sync with');
  if (!S.cfg.baseUrl || !S.token) return manual && toast('Sign in first to connect to the cloud');
  if (!S.queue.length) {
    await flushRegisterCloses();
    return manual && toast('Everything is synced');
  }
  S.syncing = true;
  let done = 0, failed = 0, lastErr = '';
  const refs = [];
  if (manual) await resolveHeld();
  for (const sale of [...S.queue]) {
    if (sale.hold) continue;
    if (!manual && sale.nextTry > Date.now()) continue;
    try {
      const res = await pushSale(sale);
      if (res?.ref) refs.push(res.ref);
      if (res?.url) rememberInvoiceUrl(sale.invoice_no, res.url);
      if (res?.id && sale.register_id) await addSellToRegister(sale.register_id, res.id);
      S.queue = S.queue.filter((x) => x.uuid !== sale.uuid);
      done++;
      await saveQueue();
      updateNet();
    } catch (e) {
      if (e.message === 'network') break;
      sale.error = lastErr = e.message;
      sale.stockError = isStockError(e.message);
      if (sale.stockError && !sale.stockAlerted) {
        sale.stockAlerted = true;
        showStockDialog({
          title: 'Out of stock on cloud',
          product: 'Bill ' + sale.invoice_no + ' · ' + fmt(sale.total),
          msg: `The cloud did not accept this bill: ${e.message}. The bill is kept in Pending bills. Add stock on the cloud POS and press Sync, or remove the bill.`,
          queue: true
        });
      }
      sale.attempts = (sale.attempts || 0) + 1;
      sale.nextTry = Date.now() + Math.min(600000, 60000 * sale.attempts);
      if (e.hold) sale.hold = true;
      else sale.explicit = true;
      failed++;
    }
  }
  if (failed) await saveQueue();
  S.syncing = false;
  const parts = [];
  if (done) parts.push(`${done} sale(s) synced: ${refs.join(', ')}`);
  if (failed) parts.push(`${failed} failed: ${lastErr}`);
  if (parts.length) toast(parts.join(' | '));
  if (done && !S.queue.length) pullData(true);
  await flushRegisterCloses();
}

// ---------- Cash Register ----------
function updateRegisterUI() {
  const btn = $('regBtn');
  const txt = $('regStatusText');
  if (!btn || !txt) return;
  const isOpen = S.register && S.register.status === 'open';
  btn.className = 'pill reg-pill ' + (isOpen ? 'open' : 'closed');
  txt.textContent = isOpen ? 'Register open' : 'Register closed';
}

function checkRegisterOpen() {
  if (!S.register || S.register.status !== 'open') {
    toast('Please open cash register first to start your shift');
    openRegisterModal();
    return false;
  }
  return true;
}

function openRegisterModal() {
  $('openCashAmt').value = '0';
  if (!$('openRegDlg').open) $('openRegDlg').showModal();
  $('openCashAmt').select();
}

// The Connector API has no call to close a register (only list, create, get). So, as the docs intend,
// the shift is kept on this PC and the whole register is created on the cloud when it is closed:
// status 'close', open and close times, opening and counted cash, and the cloud ids of the shift's sales.
async function submitOpenRegister() {
  const val = Math.round((parseFloat($('openCashAmt').value) || 0) * 100) / 100;
  if (val < 0) return toast('Opening cash cannot be negative');
  $('openRegDlg').close();

  S.register = {
    id: Date.now(),
    status: 'open',
    user: S.cfg.username || '',
    location_id: +S.cfg.locationId || null,
    initial_amount: val,
    created_at: new Date().toISOString(),
    cash_sales: 0,
    card_sales: 0,
    other_sales: 0,
    total_sales: 0,
    card_slips: 0,
    cheques: 0,
    sell_ids: []
  };

  await saveRegister();
  updateRegisterUI();
  toast('Cash register opened with ' + fmt(val));
  beepSale();
}

// ----- Registers waiting to be sent to the cloud -----
async function loadRegCloses() {
  return (await window.posAPI.get('register_closes')) || [];
}

let flushingCloses = false;
async function flushRegisterCloses() {
  if (flushingCloses || !isOnline() || !S.cfg.baseUrl || !S.token) return;
  flushingCloses = true;
  try {
    let list = await loadRegCloses();
    for (const rec of [...list]) {
      // Wait until this shift's bills are on the cloud, so their ids go with the register.
      if (S.queue.some((q) => q.register_id === rec.local_id && !q.hold)) continue;
      const body = {
        location_id: rec.location_id || +S.cfg.locationId,
        initial_amount: rec.initial_amount,
        created_at: dt(rec.created_at),
        closed_at: dt(rec.closed_at),
        status: 'close',
        closing_amount: rec.closing_amount,
        total_card_slips: rec.total_card_slips,
        total_cheques: rec.total_cheques,
        closing_note: rec.closing_note || ''
      };
      if (rec.sell_ids.length) body.transaction_ids = rec.sell_ids.join(',');
      const r = await api('POST', '/connector/api/cash-register', body);
      logSync({ invoice_no: 'register' }, r, 'POST cash-register (close)');
      if (r.network) break;
      const d = r.json?.data || r.json;
      list = await loadRegCloses();
      const i = list.findIndex((x) => x.local_id === rec.local_id);
      if (r.ok && d && d.id) {
        if (i !== -1) list.splice(i, 1);
        toast('Register report saved on cloud (#' + d.id + ')');
      } else if (i !== -1) {
        list[i].error = r.json?.message || r.json?.error?.message || (typeof r.json?.error === 'string' ? r.json.error : '') || 'HTTP ' + r.status;
      }
      await window.posAPI.set('register_closes', list);
    }
  } catch (e) {
    console.warn('Register close sync error:', e);
  } finally {
    flushingCloses = false;
  }
}

async function fetchRegisterStatus() {
  await flushRegisterCloses();
  updateRegisterUI();
}

let regView = null;

async function openRegisterDetails() {
  if (!S.register || S.register.status !== 'open') {
    openRegisterModal();
    return;
  }

  const start = Number(S.register.initial_amount) || 0;
  const cashSales = Number(S.register.cash_sales) || 0;
  const cardSales = Number(S.register.card_sales) || 0;
  const otherSales = Number(S.register.other_sales) || 0;
  const totalSales = cashSales + cardSales + otherSales;
  const expected = Math.round((start + cashSales) * 100) / 100;
  regView = { start, cashSales, cardSales, otherSales, totalSales, expected };

  const sessionTime = new Date(S.register.created_at || Date.now()).toLocaleTimeString([], {
    hour: '2-digit', minute: '2-digit', month: 'short', day: 'numeric'
  });

  $('regSessionMeta').textContent = `Shift started: ${sessionTime}`;
  $('regStartCash').textContent = fmt(start);
  $('regCashSales').textContent = fmt(cashSales);
  $('regCardSales').textContent = fmt(cardSales);
  $('regOtherSales').textContent = fmt(otherSales);
  $('regTotalSales').textContent = fmt(totalSales);
  $('regExpectedCash').textContent = fmt(expected);

  $('closeCashAmt').value = '';
  $('closeRegNote').value = '';
  $('regDiffLine').style.display = 'none';
  const pend = S.queue.filter((q) => q.register_id === S.register.id).length;
  $('regMsg').textContent = pend ? `${pend} bill(s) of this shift are not synced yet. The register is sent to the cloud after them.` : '';

  $('regDlg').showModal();
}

function updateRegisterDiff() {
  const expected = regView ? regView.expected : (Number(S.register?.initial_amount) || 0) + (Number(S.register?.cash_sales) || 0);
  const rawCounted = $('closeCashAmt').value;

  if (!rawCounted) {
    $('regDiffLine').style.display = 'none';
    return;
  }

  const counted = parseFloat(rawCounted) || 0;
  const diff = Math.round((counted - expected) * 100) / 100;
  const diffLine = $('regDiffLine');
  const diffAmt = $('regDiffAmt');

  diffLine.style.display = 'flex';
  if (diff === 0) {
    diffLine.className = 'line diff-line';
    diffAmt.textContent = 'Rs 0 (Balanced)';
  } else if (diff > 0) {
    diffLine.className = 'line diff-line excess';
    diffAmt.textContent = '+ ' + fmt(diff) + ' (Excess)';
  } else {
    diffLine.className = 'line diff-line short';
    diffAmt.textContent = '- ' + fmt(Math.abs(diff)) + ' (Shortage)';
  }
}

let closingRegister = false;
async function submitCloseRegister() {
  if (!S.register || closingRegister) return;

  const rawCounted = $('closeCashAmt').value;
  if (rawCounted === '' || !(parseFloat(rawCounted) >= 0)) {
    toast('Please enter physical cash counted in drawer');
    $('closeCashAmt').focus();
    return;
  }

  const reg = S.register;
  const start = Number(reg.initial_amount) || 0;
  const cashSales = Number(reg.cash_sales) || 0;
  const counted = Math.round(parseFloat(rawCounted) * 100) / 100;
  const expected = Math.round((start + cashSales) * 100) / 100;
  const diff = Math.round((counted - expected) * 100) / 100;
  const note = $('closeRegNote').value.trim();

  closingRegister = true;
  $('closeRegSubmit').disabled = true;
  try {
    // Queue the closed register first, so it is never lost; it is sent now or when back online.
    const list = await loadRegCloses();
    list.push({
      local_id: reg.id,
      user: reg.user,
      location_id: reg.location_id,
      initial_amount: start,
      created_at: reg.created_at,
      closed_at: new Date().toISOString(),
      closing_amount: counted,
      total_card_slips: reg.card_slips || 0,
      total_cheques: reg.cheques || 0,
      closing_note: note,
      sell_ids: [...(reg.sell_ids || [])]
    });
    await window.posAPI.set('register_closes', list);

    printRegisterReceipt({ register: reg, counted, expected, diff, note });

    S.register = null;
    regView = null;
    await saveRegister();
    updateRegisterUI();
    $('regDlg').close();
    beepSale();

    if (isOnline() && S.token) {
      toast('Register closed. Sending report to cloud...');
      await sync(false);
      await flushRegisterCloses();
    } else {
      toast('Register closed. Report will be sent to the cloud when online.');
    }
  } catch (e) {
    $('regMsg').textContent = 'Close failed: ' + e.message;
  } finally {
    closingRegister = false;
    $('closeRegSubmit').disabled = false;
  }
}

// Each cashier keeps their own open shift on this PC: it is parked on logout and picked up on their next login.
async function switchRegisterUser(fromUser, toUser) {
  const parked = (await window.posAPI.get('parked_registers')) || {};
  if (S.register && S.register.status === 'open') parked[S.register.user || fromUser || ''] = S.register;
  S.register = toUser != null ? parked[toUser] || null : null;
  if (toUser != null) delete parked[toUser];
  await window.posAPI.set('parked_registers', parked);
  await saveRegister();
  updateRegisterUI();
}

function printRegisterReceipt(data) {
  const reg = data.register;
  const start = Number(reg.initial_amount) || 0;
  const cashSales = Number(reg.cash_sales) || 0;
  const cardSales = Number(reg.card_sales) || 0;
  const otherSales = Number(reg.other_sales) || 0;
  const totalSales = cashSales + cardSales + otherSales;

  const diffStr = data.diff === 0 ? 'Rs 0 (Balanced)' : (data.diff > 0 ? '+ ' + fmt(data.diff) + ' (Excess)' : '- ' + fmt(Math.abs(data.diff)) + ' (Shortage)');

  const html = `<html><body style="font:12px monospace;width:72mm;margin:0;padding:4mm">
  <div style="text-align:center"><b style="font-size:15px">${esc(S.cfg.storeName || 'Store')}</b><br><b>REGISTER SHIFT REPORT</b><br>-----------------------------</div>
  <div>Terminal: ${TERMINAL}<br>Cashier: ${CASHIER}<br>Opened: ${new Date(reg.created_at).toLocaleString()}<br>Closed: ${new Date().toLocaleString()}</div>
  <table style="width:100%;margin-top:6px;border-top:1px dashed #000;border-bottom:1px dashed #000">
    <tr><td>Starting Cash</td><td style="text-align:right">${Math.round(start)}</td></tr>
    <tr><td>Cash Sales</td><td style="text-align:right">${Math.round(cashSales)}</td></tr>
    <tr><td>Card Sales</td><td style="text-align:right">${Math.round(cardSales)}</td></tr>
    <tr><td>Other Sales</td><td style="text-align:right">${Math.round(otherSales)}</td></tr>
    <tr><td><b>Total Sales</b></td><td style="text-align:right"><b>${Math.round(totalSales)}</b></td></tr>
  </table>
  <table style="width:100%;margin-top:4px">
    <tr><td>Expected Cash</td><td style="text-align:right">${Math.round(data.expected)}</td></tr>
    <tr><td>Counted Cash</td><td style="text-align:right"><b>${Math.round(data.counted)}</b></td></tr>
    <tr><td>Difference</td><td style="text-align:right"><b>${diffStr}</b></td></tr>
  </table>
  ${data.note ? `<div style="margin-top:6px;font-size:11px">Note: ${esc(data.note)}</div>` : ''}
  <div style="margin-top:20px;border-top:1px dashed #000;padding-top:10px;text-align:center">
    Cashier Signature: __________________
  </div></body></html>`;

  window.posAPI.printReceipt(html);
}

// ---------- Recent Transactions ----------
function openRecentTransactions() {
  if (!$('recentDlg').open) $('recentDlg').showModal();
  fetchRecentTransactions(true);
}

async function fetchRecentTransactions(showSpinner = true) {
  if (showSpinner) {
    $('recentLoading').style.display = 'block';
    $('recentList').innerHTML = '';
  }

  let loaded = false;
  let failReason = '';
  if (isOnline() && S.cfg.baseUrl && S.token) {
    try {
      const list = await fetchCloudSells();
      S.recent = list.filter((x) => x && x.invoice_no && (!x.type || x.type === 'sell') && (!x.status || x.status === 'final'));
      S.recent.forEach((x) => x.invoice_url && (S.invoiceUrls = S.invoiceUrls || {}, S.invoiceUrls[x.invoice_no] = x.invoice_url));
      sortRecent();
      await saveRecent();
      loaded = true;
    } catch (err) {
      failReason = err.message;
      console.warn('Failed to fetch recent transactions from cloud:', err);
    }
  } else {
    failReason = !isOnline() ? 'offline' : 'not signed in';
  }

  // Only fall back to the saved copy when the cloud could not be read; an empty answer is a real empty list.
  if (!loaded) {
    S.recent = (await window.posAPI.get('recent_sales')) || [];
    sortRecent();
    toast('Bills not loaded from cloud (' + failReason + '). Showing saved list.');
  }

  $('recentLoading').style.display = 'none';
  renderRecentList();
}

function ymd(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// The sell list may be { data: [...] }, a bare array, or { data: { data: [...] } } depending on the server version.
function sellList(j) {
  if (Array.isArray(j)) return j;
  if (Array.isArray(j?.data)) return j.data;
  if (Array.isArray(j?.data?.data)) return j.data.data;
  return null;
}

// Reads recent bills from the cloud. Tries the filtered request first and a plain one if that fails or comes back empty,
// and writes every answer to the sync log so a failure can be seen in Settings.
async function fetchCloudSells() {
  const loc = S.cfg.locationId ? `&location_id=${S.cfg.locationId}` : '';
  const today = new Date();
  const from = new Date(Date.now() - 3 * 864e5);
  const tries = [
    `/connector/api/sell?per_page=100&order_by_date=desc&start_date=${ymd(from)}&end_date=${ymd(today)}${loc}`,
    `/connector/api/sell?per_page=50${loc}`,
    `/connector/api/sell?per_page=50`
  ];
  let lastErr = '';
  for (const path of tries) {
    let r = await api('GET', path);
    logSync({ invoice_no: 'recent bills' }, r, 'GET ' + path);
    if (r.network) throw new Error('server not reachable');
    let list = r.ok ? sellList(r.json) : null;
    if (!list) {
      lastErr = r.json?.message || r.json?.error?.message || (typeof r.json?.error === 'string' ? r.json.error : '') || 'HTTP ' + r.status;
      continue;
    }
    // If the server ignored the sort, page 1 holds the oldest bills: read the last page instead.
    const lastPage = Number(r.json?.meta?.last_page || r.json?.last_page || r.json?.data?.last_page || 1);
    const a = list[0], b = list[list.length - 1];
    if (lastPage > 1 && a && b && (parseDate(a.transaction_date) || 0) < (parseDate(b.transaction_date) || 0)) {
      const r2 = await api('GET', path + '&page=' + lastPage);
      logSync({ invoice_no: 'recent bills' }, r2, 'GET ' + path + '&page=' + lastPage);
      const l2 = r2.ok ? sellList(r2.json) : null;
      if (l2 && l2.length) list = l2;
    }
    if (list.length) return list;
    lastErr = 'no bills';
  }
  if (lastErr === 'no bills') return [];
  throw new Error(lastErr || 'unknown error');
}

// Cloud dates come as "YYYY-MM-DD HH:mm:ss" in local time; make them parse the same everywhere.
function parseDate(v) {
  if (!v) return null;
  const d = new Date(typeof v === 'string' && /^\d{4}-\d{2}-\d{2} /.test(v) ? v.replace(' ', 'T') : v);
  return isNaN(d) ? null : d;
}

function sortRecent() {
  S.recent.sort((a, b) => (parseDate(b.transaction_date)?.getTime() || 0) - (parseDate(a.transaction_date)?.getTime() || 0) || (b.id || 0) - (a.id || 0));
}

function customerName(s) {
  if (s.contact?.name) return s.contact.name;
  if (s.contact?.supplier_business_name) return s.contact.supplier_business_name;
  if (s.customer) return s.customer;
  if (s.name) return s.name;
  const c = S.customers.find((x) => String(x.id) === String(s.contact_id));
  return c ? c.name : 'Walk-in customer';
}

function renderRecentList() {
  const listEl = $('recentList');
  if (!listEl) return;

  const q = (S.recentSearch || '').trim().toLowerCase();

  const localBills = (S.queue || []).map((s) => ({
    ...s,
    is_local: true,
    payment_status: s.is_credit_sale ? (s.total_paid > 0 ? 'partial' : 'due') : 'paid',
    final_total: s.total,
    name: s.customer || 'Walk-in customer',
    transaction_date: s.created_at
  })).reverse();

  // A bill that is queued and also already on the cloud is shown once, as the cloud copy.
  const cloudInv = new Set(S.recent.map((s) => s.invoice_no));
  const combined = [...localBills.filter((s) => !cloudInv.has(s.invoice_no)), ...S.recent];

  const filtered = combined.filter((s) => {
    if (!q) return true;
    const inv = (s.invoice_no || '').toLowerCase();
    const cust = customerName(s).toLowerCase();
    return inv.includes(q) || cust.includes(q);
  });

  if (filtered.length === 0) {
    listEl.innerHTML = `<div class="recent-empty">No transactions found.</div>`;
    return;
  }

  listEl.innerHTML = filtered.map((s) => {
    const inv = esc(s.invoice_no || `ID #${s.id}`);
    const cust = esc(customerName(s));
    const tot = fmt(Number(s.final_total || s.total || 0));
    const when = parseDate(s.transaction_date);
    const dtStr = when ? when.toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }) : '-';

    let badgeClass = 'paid';
    let badgeText = 'Paid';
    if (s.is_local) {
      badgeClass = 'queued';
      badgeText = 'Queued';
    } else if (s.payment_status === 'due') {
      badgeClass = 'due';
      badgeText = 'Credit due';
    } else if (s.payment_status === 'partial') {
      badgeClass = 'partial';
      badgeText = 'Partial';
    }

    const isCurrentEditing = S.editingSale && S.editingSale.invoice_no === s.invoice_no;

    return `
      <div class="recent-card ${isCurrentEditing ? 'editing' : ''}">
        <div class="recent-card-head">
          <span class="recent-inv-title">${inv}</span>
          <span class="recent-time">${dtStr}</span>
        </div>
        <div class="recent-card-body">
          <span class="recent-cust">${cust}</span>
          <div class="recent-total-wrap">
            <span class="recent-badge ${badgeClass}">${badgeText}</span>
            <span class="recent-total-amt">${tot}</span>
          </div>
        </div>
        <div class="recent-actions">
          <button class="ghost" data-action="print" data-inv="${esc(s.invoice_no)}">Reprint</button>
          <button class="ghost" data-action="edit" data-inv="${esc(s.invoice_no)}">Edit</button>
          <button class="ghost danger" data-action="del" data-inv="${esc(s.invoice_no)}">Delete</button>
        </div>
      </div>
    `;
  }).join('');
}

async function reprintRecentSale(sale) {
  let fullSale = sale;
  if (!sale.items && (!sale.sell_lines || sale.sell_lines.length === 0) && sale.id && !sale.is_local) {
    try {
      toast('Loading full receipt details...');
      const r = await api('GET', `/connector/api/sell/${sale.id}`);
      if (r.ok && (r.json?.data || r.json)) {
        const fetched = Array.isArray(r.json.data) ? r.json.data[0] : (r.json.data || r.json);
        if (fetched) fullSale = fetched;
      }
    } catch (e) {
      console.warn('Could not fetch full details, printing summary:', e);
    }
  }

  const rawLines = fullSale.items || fullSale.sell_lines || [];
  const items = rawLines.map((i) => ({
    name: i.product?.name || i.name || 'Item',
    qty: Number(i.quantity || i.qty || 1),
    unit_price: Number(i.unit_price || i.unit_price_inc_tax || i.unit_price_before_discount || 0)
  }));

  const rawPayments = fullSale.payments || fullSale.payment_lines || [];
  // Cloud keeps change given back as a separate is_return payment line.
  const payments = rawPayments.filter((p) => !+p.is_return).map((p) => ({
    method: p.method || 'cash',
    amount: Number(p.amount || 0)
  }));
  const changeBack = fullSale.is_local
    ? Number(fullSale.change || 0)
    : rawPayments.filter((p) => +p.is_return === 1).reduce((a, p) => a + Number(p.amount || 0), 0);

  const total = Number(fullSale.final_total || fullSale.total || 0);
  const totalPaid = payments.reduce((a, b) => a + b.amount, 0);
  const due = fullSale.payment_status === 'due' && totalPaid === 0 ? total : Math.max(0, Math.round((total - (totalPaid - changeBack)) * 100) / 100);

  const saleForReceipt = {
    invoice_no: fullSale.invoice_no,
    terminal: fullSale.terminal || TERMINAL,
    cashier: fullSale.cashier || CASHIER,
    customer: customerName(fullSale),
    created_at: (parseDate(fullSale.transaction_date) || parseDate(fullSale.created_at) || new Date()).toISOString(),
    items: items,
    subtotal: Number(fullSale.total_before_tax || fullSale.subtotal || total),
    discount: Number(fullSale.discount_amount || fullSale.discount || 0),
    tax: Number(fullSale.tax_amount ?? fullSale.tax ?? 0),
    tax_name: fullSale.tax_name || '',
    total: total,
    is_credit_sale: Boolean(fullSale.is_credit_sale || fullSale.payment_status === 'due' || due > 0),
    payments: payments,
    total_paid: totalPaid,
    balance_due: due,
    change: changeBack || Math.max(0, Math.round((totalPaid - total) * 100) / 100),
    note: fullSale.additional_notes || fullSale.note || ''
  };

  printSale(saleForReceipt, fullSale.invoice_url);
  toast(`Reprinting invoice ${fullSale.invoice_no}...`);
}

async function startEditingSale(sale) {
  if (S.cart.length > 0) {
    const ok = confirm('Your current cart has unsaved items. Overwrite cart to edit this invoice?');
    if (!ok) return;
  }

  let fullSale = sale;
  if (!sale.is_local) {
    // Always edit the cloud's current copy: the cached list can be stale and may lack line and payment ids.
    if (!sale.id) return toast('This invoice has no cloud id, cannot edit');
    if (!isOnline()) return toast('You are offline. Editing a cloud invoice needs internet.');
    try {
      toast('Loading invoice details from server...');
      const r = await api('GET', `/connector/api/sell/${sale.id}`);
      const fetched = r.ok ? (Array.isArray(r.json?.data) ? r.json.data[0] : (r.json?.data || r.json)) : null;
      if (!fetched || !(fetched.sell_lines || fetched.items)) throw new Error(r.json?.message || 'HTTP ' + r.status);
      fullSale = fetched;
    } catch (e) {
      toast('Failed to load invoice details: ' + e.message);
      return;
    }
  }

  const rawLines = fullSale.items || fullSale.sell_lines || [];
  if (rawLines.length === 0) {
    toast('No items found in this invoice to edit');
    return;
  }

  S.editingSale = null;
  clearCart();

  rawLines.forEach((line) => {
    const prodId = Number(line.product_id || line.item_id || line.id);
    const varId = Number(line.variation_id || line.product_variation_id || prodId);
    const qty = Number(line.quantity ?? line.qty ?? 1) - Number(line.quantity_returned || 0);
    if (!(qty > 0)) return;
    // Cart prices are tax-inclusive, so take the inc-tax price the customer actually paid.
    const unitPrice = Number(line.unit_price_inc_tax ?? line.unit_price ?? line.unit_price_before_discount ?? 0);
    const name = line.product?.name || line.name || 'Item';

    const p = PRODUCTS.find((x) => x.variation_id === varId) || PRODUCTS.find((x) => x.id === line.item_id);
    const id = p ? p.id : varId;
    const existing = S.cart.find((c) => c.id === id && c.price === unitPrice);
    if (existing) {
      existing.qty = round3(existing.qty + qty);
      existing.orig_qty = round3((existing.orig_qty || 0) + qty);
      return;
    }
    S.cart.push({
      id: S.cart.some((c) => c.id === id) ? -Number(line.id || Date.now()) : id, // numeric: cart buttons read ids as numbers
      product_id: prodId,
      variation_id: varId,
      sell_line_id: fullSale.is_local ? undefined : line.id,
      orig_qty: round3(qty), // already taken from stock by this invoice, so it may be sold again here
      name: p ? p.name : name,
      price: unitPrice || (p ? p.price : 0),
      qty: round3(qty),
      unit: p ? p.unit : (line.sub_unit?.short_name || ''),
      decimal: p ? p.decimal : true
    });
  });

  if (fullSale.contact_id || fullSale.customer_id) {
    const custVal = String(fullSale.contact_id || fullSale.customer_id);
    if ($('customer')) $('customer').value = custVal;
  }

  // Order tax of the invoice being edited (cloud: tax_id, local: tax_rate_id)
  const editTaxId = fullSale.tax_id ?? fullSale.tax_rate_id ?? null;
  const editTax = editTaxId != null ? S.taxes.find((x) => String(x.id) === String(editTaxId)) : null;
  S.orderTax = editTax ? { id: editTax.id, name: editTax.name, rate: editTax.rate }
    : editTaxId != null && fullSale.tax_name ? { id: editTaxId, name: fullSale.tax_name, rate: 0 } : null;

  if ($('discount')) {
    const disc = Number(fullSale.discount_amount || fullSale.discount || 0);
    $('discount').value = disc;
    if ($('discType')) {
      $('discType').value = (fullSale.discount_type === 'percentage' || fullSale.discount_type === 'pct') ? 'pct' : 'amt';
    }
  }

  if (!S.cart.length) {
    toast('Nothing left to edit in this invoice (all items returned or removed)');
    return;
  }

  S.editingSale = {
    id: fullSale.id,
    invoice_no: fullSale.invoice_no,
    is_local: Boolean(fullSale.is_local),
    // Existing payment ids, so the update replaces them instead of adding a second payment.
    payment_ids: (fullSale.payment_lines || []).filter((p) => !+p.is_return).map((p) => p.id).filter(Boolean),
    original: fullSale
  };


  $('recentDlg').close();
  renderCart();
  renderGrid();
  toast(`Editing ${fullSale.invoice_no}. Make changes and click Pay to update.`);
}

async function deleteRecentSale(sale) {
  const inv = sale.invoice_no || `ID #${sale.id}`;
  const ok = confirm(`Delete invoice ${inv}?\n\nThis will remove the transaction and restore product inventory stock.`);
  if (!ok) return;

  if (sale.is_local) {
    const idx = S.queue.findIndex((q) => q.invoice_no === sale.invoice_no);
    if (idx !== -1) {
      const qSale = S.queue[idx];
      (qSale.items || []).forEach((i) => {
        const p = PRODUCTS.find((x) => x.id === i.item_id);
        if (p && p.stock < 9999) p.stock += i.qty;
      });
      S.queue.splice(idx, 1);
      await Promise.all([saveQueue(), saveStock()]);
      renderGrid();
      updateNet();
      toast(`Invoice ${inv} removed from pending queue.`);
      renderRecentList();
    }
    return;
  }

  try {
    toast(`Deleting ${inv} on cloud...`);
    const r = await api('DELETE', `/connector/api/sell/${sale.id}`);
    if (r.ok || r.status === 200 || r.status === 204) {
      const rawLines = sale.items || sale.sell_lines || [];
      rawLines.forEach((line) => {
        const varId = line.variation_id || line.id;
        const prodId = line.product_id || line.id;
        const qty = Number(line.quantity || line.qty || 1);
        const p = PRODUCTS.find((x) => (varId && x.variation_id === varId) || x.id === varId || x.id === prodId || (x.product_id && x.product_id === prodId));
        if (p && p.stock < 9999) p.stock += qty;
      });
      await saveStock();

      S.recent = S.recent.filter((s) => s.id !== sale.id);
      await saveRecent();

      renderGrid();
      renderRecentList();
      toast(`Invoice ${inv} deleted and stock restored!`);
    } else {
      const err = r.json?.message || r.json?.error || `HTTP ${r.status}`;
      toast(`Delete failed: ${err}`);
    }
  } catch (err) {
    toast(`Delete error: ${err.message}`);
  }
}

function handleRecentListAction(e) {
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;
  const inv = btn.dataset.inv;

  const sale = (S.queue || []).find((x) => x.invoice_no === inv)
    || (S.recent || []).find((x) => x.invoice_no === inv);

  if (!sale) {
    toast('Transaction not found');
    return;
  }

  if (action === 'print') {
    reprintRecentSale(sale);
  } else if (action === 'edit') {
    startEditingSale(sale);
  } else if (action === 'del') {
    deleteRecentSale(sale);
  }
}

// ---------- Audio / Sound Effects ----------
let _ac;
function getAudioContext() {
  if (!_ac) _ac = new (window.AudioContext || window.webkitAudioContext)();
  if (_ac.state === 'suspended') _ac.resume();
  return _ac;
}

// Crisp scanner beep on adding item to cart (1400Hz)
function beepItem() {
  try {
    const ac = getAudioContext();
    const now = ac.currentTime;
    const o = ac.createOscillator();
    const g = ac.createGain();
    o.type = 'sine';
    o.frequency.setValueAtTime(1400, now);
    g.gain.setValueAtTime(0.12, now);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.08);
    o.connect(g);
    g.connect(ac.destination);
    o.start(now);
    o.stop(now + 0.08);
  } catch {}
}

// Cash register success chime on sale completion (two-tone chime: 784Hz -> 1046.5Hz)
function beepSale() {
  try {
    const ac = getAudioContext();
    const now = ac.currentTime;

    const o1 = ac.createOscillator();
    const g1 = ac.createGain();
    o1.type = 'sine';
    o1.frequency.setValueAtTime(784, now);
    g1.gain.setValueAtTime(0.14, now);
    g1.gain.exponentialRampToValueAtTime(0.001, now + 0.12);
    o1.connect(g1);
    g1.connect(ac.destination);
    o1.start(now);
    o1.stop(now + 0.12);

    const o2 = ac.createOscillator();
    const g2 = ac.createGain();
    o2.type = 'sine';
    o2.frequency.setValueAtTime(1046.5, now + 0.09);
    g2.gain.setValueAtTime(0.16, now + 0.09);
    g2.gain.exponentialRampToValueAtTime(0.001, now + 0.28);
    o2.connect(g2);
    g2.connect(ac.destination);
    o2.start(now + 0.09);
    o2.stop(now + 0.28);
  } catch {}
}

// Error buzz when barcode or item is not found (220Hz sawtooth)
function beepError() {
  try {
    const ac = getAudioContext();
    const now = ac.currentTime;
    const o = ac.createOscillator();
    const g = ac.createGain();
    o.type = 'sawtooth';
    o.frequency.setValueAtTime(220, now);
    g.gain.setValueAtTime(0.09, now);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.22);
    o.connect(g);
    g.connect(ac.destination);
    o.start(now);
    o.stop(now + 0.22);
  } catch {}
}

function beep(ok) {
  if (ok) beepItem();
  else beepError();
}

// Weighing-scale label: prefix + product SKU + whole part + decimal part (+ optional check digit).
function parseScale(code) {
  const sc = S.cfg.scale || {};
  const pre = String(sc.prefix || '');
  const sl = +sc.skuLen, il = +sc.intLen, fl = +sc.fracLen || 0;
  if (!pre || !sl || !il) return null;
  if (!code.startsWith(pre) || code.length < pre.length + sl + il + fl) return null;
  let i = pre.length;
  const sku = code.substr(i, sl); i += sl;
  const ip = code.substr(i, il); i += il;
  const fp = fl ? code.substr(i, fl) : '0';
  if (!/^\d+$/.test(sku + ip + fp)) return null;
  const qty = parseFloat(ip + '.' + fp);
  return qty > 0 ? { sku, qty } : null;
}

function handleScan(code, fromSearch) {
  code = String(code).trim();
  const lc = code.toLowerCase();
  // 1) exact barcode / SKU
  let p = PRODUCTS.find((x) => String(x.sku || '').toLowerCase() === lc);
  if (p) { addToCart(p.id); return true; }
  // 2) weighing-scale label
  const w = parseScale(code);
  if (w) {
    p = PRODUCTS.find((x) => x.sku === w.sku) || PRODUCTS.find((x) => /^\d+$/.test(x.sku) && +x.sku === +w.sku);
    if (p) { addToCart(p.id, w.qty); return true; }
  }
  // 3) typed name: only when exactly one item matches
  if (fromSearch) {
    const m = PRODUCTS.filter((x) => x.name.toLowerCase().includes(lc));
    if (m.length === 1) { addToCart(m[0].id); return true; }
    if (m.length > 1) { toast('Several items match. Tap the one you want.'); return false; }
  }
  beepError();
  toast('Item not found: ' + code);
  return false;
}

let qtyEditId = null;
function openQty(id) {
  const line = S.cart.find((c) => c.id === id);
  if (!line) return;
  qtyEditId = id;
  $('qtyName').textContent = line.name + (line.unit ? ' (' + line.unit + ')' : '');
  $('qtyInput').step = line.decimal ? 'any' : '1';
  $('qtyInput').value = line.qty;
  $('qtyDlg').showModal();
  $('qtyInput').select();
}
function applyQty() {
  const line = S.cart.find((c) => c.id === qtyEditId);
  const v = parseFloat($('qtyInput').value);
  if (!line || !(v > 0)) return toast('Enter a quantity above 0');
  if (!line.decimal && !Number.isInteger(v)) return toast('This item is sold in whole units');
  const p = PRODUCTS.find((x) => x.variation_id === line.variation_id) || PRODUCTS.find((x) => x.id === line.id);
  if (v > line.qty && !stockAllows(p, round3(cartQtyOf(line.variation_id, line) + v))) return;
  line.qty = round3(v);
  $('qtyDlg').close();
  renderCart();
}

let priceEditId = null;
function openPrice(id) {
  const line = S.cart.find((c) => c.id === id);
  if (!line) return;
  priceEditId = id;
  $('priceName').textContent = line.name + (line.unit ? ' (per ' + line.unit + ')' : '');
  $('priceInput').value = line.price;
  $('priceDlg').showModal();
  $('priceInput').select();
}
function applyPrice() {
  const line = S.cart.find((c) => c.id === priceEditId);
  const v = parseFloat($('priceInput').value);
  if (!line || !(v >= 0) || !isFinite(v)) return toast('Enter a valid price');
  line.price = Math.round(v * 100) / 100;
  $('priceDlg').close();
  renderCart();
}

// ---------- Events ----------
function bind() {
  $('chips').addEventListener('click', (e) => {
    const b = e.target.closest('.chip');
    if (!b) return;
    S.cat = b.dataset.c;
    renderChips();
    renderGrid();
  });
  $('grid').addEventListener('click', (e) => {
    const b = e.target.closest('.prod');
    if (b) addToCart(+b.dataset.id);
  });
  $('items').addEventListener('click', (e) => {
    const rm = e.target.closest('[data-rm]');
    if (rm) { S.cart = S.cart.filter((c) => c.id !== +rm.dataset.rm); renderCart(); return; }
    if (e.target.closest('#lbReprint')) { if (S.lastSale) { printSale(S.lastSale); toast('Reprinting ' + S.lastSale.invoice_no); } return; }
    if (e.target.closest('#lbHide')) { S.lastSale = null; window.posAPI.set('last_sale', null); renderCart(); return; }
    if (e.target.classList.contains('qv')) return openQty(+e.target.dataset.qid);
    if (e.target.classList.contains('pv')) return openPrice(+e.target.dataset.pid);
    const b = e.target.closest('button');
    if (b) changeQty(+b.dataset.id, +b.dataset.d);
  });
  $('qtyCancel').addEventListener('click', () => $('qtyDlg').close());
  $('qtyOk').addEventListener('click', applyQty);
  $('qtyInput').addEventListener('keydown', (e) => e.key === 'Enter' && applyQty());
  $('priceCancel').addEventListener('click', () => $('priceDlg').close());
  $('stockOk').addEventListener('click', () => $('stockDlg').close());
  $('taxBtn').addEventListener('click', openTaxPicker);
  $('cfgPrinter').addEventListener('change', savePrintSettings);
  $('pmPreview').addEventListener('change', savePrintSettings);
  $('pmDirect').addEventListener('change', savePrintSettings);
  $('cfgPrintSource').addEventListener('change', savePrintSettings);
  $('customer').addEventListener('change', updateCustDue);
  $('dashBtn').addEventListener('click', showDashboard);
  $('dashPos').addEventListener('click', showPOS);
  $('dashRefresh').addEventListener('click', () => { loadDashboard(); });
  $('dashRecent').addEventListener('click', openRecentTransactions);
  $('dashLogout').addEventListener('click', openLogout);
  $('dashFs').addEventListener('click', toggleFullscreen);
  $('fsBtn').addEventListener('click', toggleFullscreen);
  document.addEventListener('fullscreenchange', () => {
    const on = !!document.fullscreenElement;
    ['fsBtn', 'dashFs'].forEach((id) => { $(id).title = on ? 'Exit full screen' : 'Full screen'; $(id).classList.toggle('on', on); });
  });
  $('taxCancel').addEventListener('click', () => $('taxDlg').close());
  $('taxList').addEventListener('click', (e) => {
    const b = e.target.closest('.taxopt');
    if (b) applyTax(b.dataset.tax);
  });
  $('taxReload').addEventListener('click', async () => {
    if (!isOnline() || !S.token) { $('taxMsg').textContent = 'Go online and sign in to reload tax rates.'; return; }
    $('taxMsg').className = 'setmsg ok';
    $('taxMsg').textContent = 'Loading...';
    const ok = await loadTaxes();
    renderTaxList();
    $('taxMsg').className = 'setmsg' + (ok ? ' ok' : '');
    $('taxMsg').textContent = ok ? `${S.taxes.length} rate(s) loaded` : 'Could not load tax rates from the cloud. See the sync log in Settings.';
  });
  $('custAddBtn').addEventListener('click', openNewCustomer);
  $('custCancel').addEventListener('click', () => $('custDlg').close());
  $('custSave').addEventListener('click', saveNewCustomer);
  ['custFirst', 'custLast', 'custMobile', 'custEmail', 'custAddr', 'custCity', 'custTax'].forEach((id) =>
    $(id).addEventListener('keydown', (e) => e.key === 'Enter' && saveNewCustomer()));
  $('stockQueue').addEventListener('click', () => { $('stockDlg').close(); openQueue(); });
  $('priceOk').addEventListener('click', applyPrice);
  $('priceInput').addEventListener('keydown', (e) => e.key === 'Enter' && applyPrice());
  document.querySelectorAll('dialog').forEach((d) => d.addEventListener('close', () => $('search').focus()));
  $('search').addEventListener('input', (e) => {
    S.q = e.target.value;
    renderGrid();
  });
  $('search').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const q = S.q.trim();
    if (!q) return;
    if (handleScan(q, true)) {
      e.target.value = '';
      S.q = '';
      renderGrid();
    }
  });
  $('clearSearch').addEventListener('click', () => {
    $('search').value = '';
    S.q = '';
    renderGrid();
    $('search').focus();
  });
  $('discount').addEventListener('input', renderCart);
  $('discType').addEventListener('change', renderCart);
  $('clearBtn').addEventListener('click', clearCart);
  $('holdBtn').addEventListener('click', holdBill);
  $('heldBtn').addEventListener('click', openHeld);
  $('heldClose').addEventListener('click', () => $('heldDlg').close());
  $('heldList').addEventListener('click', (e) => {
    const r = e.target.dataset.recall, d = e.target.dataset.del;
    if (r != null) {
      const h = S.held.splice(+r, 1)[0];
      S.cart = h.cart;
      $('discount').value = h.discount;
      $('discType').value = h.discType;
      S.orderTax = h.orderTax || null;
      $('customer').value = h.customer;
      saveHeld();
      renderCart();
      $('heldDlg').close();
    } else if (d != null) {
      S.held.splice(+d, 1);
      saveHeld();
      renderCart();
      openHeld();
    }
  });

  $('cashBtn').addEventListener('click', openCash);
  $('cardBtn').addEventListener('click', () => {
    if (!checkRegisterOpen()) return;
    if (!S.cart.length) return toast('Cart is empty');
    if (!cartStockOk()) return;
    completeSale('card');
  });
  $('multiBtn').addEventListener('click', openMultiPay);
  $('addPayLineBtn').addEventListener('click', addPayLine);
  $('multiCancel').addEventListener('click', () => $('multiDlg').close());
  $('multiConfirm').addEventListener('click', confirmMultiPay);
  $('multiLines').addEventListener('input', (e) => {
    if (e.target.classList.contains('payline-amt')) updateMultiSummary();
  });
  $('multiLines').addEventListener('change', (e) => {
    if (e.target.classList.contains('payline-method')) {
      const line = e.target.closest('.payline');
      const idx = line ? +line.dataset.idx : -1;
      if (multiRows[idx]) multiRows[idx].method = e.target.value;
    }
  });
  $('multiLines').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-del-pay]');
    if (!btn) return;
    const idx = +btn.dataset.delPay;
    if (multiRows.length <= 1) return toast('At least one payment method is required');
    multiRows.splice(idx, 1);
    renderMultiLines();
  });

  $('creditBtn').addEventListener('click', openCreditSale);
  $('creditCancel').addEventListener('click', () => $('creditDlg').close());
  $('creditConfirm').addEventListener('click', confirmCreditSale);

  $('tendered').addEventListener('input', updateChange);
  $('tendered').addEventListener('keydown', (e) => e.key === 'Enter' && $('payConfirm').click());
  $('quick').addEventListener('click', (e) => {
    if (e.target.dataset.amt) {
      $('tendered').value = e.target.dataset.amt;
      updateChange();
    }
  });
  $('payCancel').addEventListener('click', () => $('payDlg').close());
  $('payConfirm').addEventListener('click', () => {
    const tend = parseFloat($('tendered').value) || 0;
    if (tend < totals().total) return toast('Amount received is less than total');
    $('payDlg').close();
    completeSale('cash', tend);
  });

  $('netPill').addEventListener('click', () => {
    S.manualOffline = !S.manualOffline;
    updateNet();
    toast(S.manualOffline ? 'Simulating offline mode' : 'Back online');
    if (isOnline()) sync();
  });
  $('syncBtn').addEventListener('click', async () => {
    const had = S.queue.length;
    await sync(true);
    if (!had) pullData(false);
  });
  $('settingsBtn').addEventListener('click', openSettings);
  $('queueBtn').addEventListener('click', openQueue);
  $('queueClose').addEventListener('click', () => $('queueDlg').close());
  $('queueList').addEventListener('click', (e) => {
    const id = e.target.dataset.rm;
    if (!id) return;
    const sale = S.queue.find((x) => x.uuid === id);
    if (sale && window.confirm(`Remove ${sale.invoice_no} (${fmt(sale.total)})?\n\nIt will NOT be sent to the cloud and cannot be brought back.`)) removeFromQueue([id]);
  });
  $('queueClear').addEventListener('click', () => {
    if (!S.queue.length) return toast('No pending bills');
    if (window.confirm(`Remove all ${S.queue.length} pending bill(s)?\n\nThey will NOT be sent to the cloud and cannot be brought back.`)) removeFromQueue(S.queue.map((x) => x.uuid));
  });

  // Recent transactions bindings
  $('recentBtn')?.addEventListener('click', openRecentTransactions);
  $('recentCloseTop')?.addEventListener('click', () => $('recentDlg').close());
  $('recentClose')?.addEventListener('click', () => $('recentDlg').close());
  $('recentRefresh')?.addEventListener('click', () => fetchRecentTransactions(true));
  $('recentSearch')?.addEventListener('input', (e) => {
    S.recentSearch = e.target.value;
    renderRecentList();
  });
  $('cancelEditBtn')?.addEventListener('click', () => {
    if (confirm('Cancel editing this invoice? Any unsaved cart changes will be cleared.')) {
      cancelEditing();
    }
  });
  $('recentList')?.addEventListener('click', handleRecentListAction);

  $('setSave').addEventListener('click', saveSettings);
  $('setCancel').addEventListener('click', () => $('setDlg').close());
  $('setCloseTop')?.addEventListener('click', () => $('setDlg').close());
  $('heldCloseTop')?.addEventListener('click', () => $('heldDlg').close());
  $('queueCloseTop')?.addEventListener('click', () => $('queueDlg').close());

  // Cash register bindings
  $('regBtn').addEventListener('click', openRegisterDetails);
  $('openRegCancel').addEventListener('click', () => $('openRegDlg').close());
  $('openRegSubmit').addEventListener('click', submitOpenRegister);
  $('openCashAmt').addEventListener('keydown', (e) => e.key === 'Enter' && submitOpenRegister());

  $('regCloseTop')?.addEventListener('click', () => $('regDlg').close());
  $('regCloseBtn').addEventListener('click', () => $('regDlg').close());
  $('closeRegSubmit').addEventListener('click', submitCloseRegister);
  $('closeCashAmt').addEventListener('input', updateRegisterDiff);
  $('regPrintSummary').addEventListener('click', () => {
    if (!S.register) return;
    const counted = parseFloat($('closeCashAmt').value) || (Number(S.register.initial_amount) || 0) + (Number(S.register.cash_sales) || 0);
    const expected = (Number(S.register.initial_amount) || 0) + (Number(S.register.cash_sales) || 0);
    printRegisterReceipt({
      register: S.register,
      counted,
      expected,
      diff: counted - expected,
      note: $('closeRegNote').value.trim()
    });
  });

  $('logoutBtn').addEventListener('click', openLogout);
  $('logoutCancel').addEventListener('click', () => $('logoutDlg').close());
  $('logoutOk').addEventListener('click', doLogout);
  $('logoutNotes').addEventListener('click', (e) => {
    if (e.target.closest('#logoutReg')) { $('logoutDlg').close(); openRegisterDetails(); }
  });
  $('loginForm').addEventListener('submit', (e) => { e.preventDefault(); doLogin(); });
  $('loginUser').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); $('loginPass').focus(); }
  });
  $('loginEye').addEventListener('click', () => {
    const show = $('loginPass').type === 'password';
    $('loginPass').type = show ? 'text' : 'password';
    $('loginEye').textContent = show ? 'Hide' : 'Show';
    $('loginPass').focus();
  });
  const capsCheck = (e) => $('loginCaps').classList.toggle('on', Boolean(e.getModifierState && e.getModifierState('CapsLock')));
  $('loginPass').addEventListener('keydown', capsCheck);
  $('loginPass').addEventListener('keyup', capsCheck);
  $('loginUser').addEventListener('input', () => $('loginMsg').classList.contains('ok') || setLoginMsg(''));
  window.addEventListener('online', () => $('loginDlg').open && updateLoginInfo());
  window.addEventListener('offline', () => $('loginDlg').open && updateLoginInfo());
  $('loginSettings').addEventListener('click', () => { if (!S.cfg.baseUrl) openSettings(); });
  // Closing first-time setup without saving brings the login screen back.
  $('setDlg').addEventListener('close', () => { if (!S.token && !$('loginDlg').open) openLogin(); });
  // The login screen cannot be dismissed with Escape while nobody is logged in.
  $('loginDlg').addEventListener('cancel', (e) => { if (!isLoggedIn()) e.preventDefault(); });
  $('setSaveScan').addEventListener('click', saveScanner);
  $('logCopy')?.addEventListener('click', () => {
    const el = $('logBox');
    if (el) { navigator.clipboard.writeText(el.textContent); toast('Log copied'); }
  });

  // Dismiss drawer when clicking on the backdrop outside the drawer
  document.querySelectorAll('dialog.drawer').forEach((dlg) => {
    dlg.addEventListener('click', (e) => {
      const rect = dlg.getBoundingClientRect();
      const inDialog = (
        rect.top <= e.clientY && e.clientY <= rect.top + rect.height &&
        rect.left <= e.clientX && e.clientX <= rect.left + rect.width
      );
      if (!inDialog) dlg.close();
    });
  });
  window.addEventListener('online', () => { updateNet(); sync(); });
  window.addEventListener('offline', updateNet);

  let scanBuf = '', scanLast = 0;
  window.addEventListener('keydown', (e) => {
    if (document.querySelector('dialog[open]') || onDash()) return;
    const t = e.target;
    if (t && /^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName)) return; // search box has its own handler
    if (e.key === 'Enter') {
      if (scanBuf.length >= 3) {
        e.preventDefault();
        handleScan(scanBuf, false);
      }
      scanBuf = '';
      return;
    }
    if (e.key.length !== 1) return;
    const now = Date.now();
    if (now - scanLast > 80) scanBuf = ''; // scanners type far faster than people
    scanBuf += e.key;
    scanLast = now;
  });

  window.addEventListener('keydown', (e) => {
    if ($('loginDlg').open) return;
    if (onDash()) {
      if (e.key === 'Enter' && !document.querySelector('dialog[open]') && e.target.tagName !== 'BUTTON') { e.preventDefault(); showPOS(); }
      else if (e.key === 'F7') { e.preventDefault(); if (!document.querySelector('dialog[open]')) openRecentTransactions(); }
      return;
    }
    if (e.key === 'F3') { e.preventDefault(); if (!document.querySelector('dialog[open]')) openNewCustomer(); }
    else if (e.key === 'F2') { e.preventDefault(); $('search').focus(); $('search').select(); }
    else if (e.key === 'F4') { e.preventDefault(); holdBill(); }
    else if (e.key === 'F7') { e.preventDefault(); openRecentTransactions(); }
    else if (e.key === 'F8') { e.preventDefault(); openCash(); }
    else if (e.key === 'F9') { e.preventDefault(); $('cardBtn').click(); }
    else if (e.key === 'F10') { e.preventDefault(); openMultiPay(); }
    else if (e.key === 'F11') { e.preventDefault(); openCreditSale(); }
  });
}

function tick() {
  if ($('loginDlg').open) updateLoginInfo();
  if (onDash()) updateDashClock();
  const now = new Date();
  $('clock').innerHTML = `<b>${now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</b><small>${now.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })}</small>`;
}

// ---------- Boot ----------
(async function init() {
  await loadState();
  applyCfg();
  bind();
  renderCustomers();
  renderChips();
  renderGrid();
  renderCart();
  updateNet();
  updateRegisterUI();
  tick();
  if (S.cfg.baseUrl && S.token && isOnline()) {
    pullData(true);
    fetchRegisterStatus(true);
  }
  if (S.token) showDashboard();
  if (!S.token) openLogin();
  if (!S.cfg.baseUrl) openSettings();
  if (window.posAPI.onResolveInvoice) window.posAPI.onResolveInvoice(resolveInvoiceUrl);
  setInterval(tick, 30000);
  setInterval(() => sync(), SYNC.intervalMs);
  $('search').focus();
})();