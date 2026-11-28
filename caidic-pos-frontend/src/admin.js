// admin.js — Sales (voids themselves are in voids.js), Shifts (with each
// shift's timeline), Returns (everyone, with an owner's OK), and Staff. Hiding a screen in the menu is only
// a convenience: every call here hits a server function that checks the role
// itself.

import QRCode from 'qrcode';
import {
  flushOutbox, fetchSales, fetchShifts, fetchShift, submitReturn, findSaleForReturn, returnItems,
  fetchUsers, createUser, updateUser, setupTwoFactor, verifyTwoFactor, disableTwoFactor, fetchAuditLog, fetchActivity,
} from './sync-worker.js';
import { db } from './local-db.js';
import { session, withServerAuth } from './session.js';
import { askToVoid, openVoidRequest } from './voids.js';
import {
  $, esc, peso, qty, round2, fmtTime, fmtDate, fmtDateTime, humanize, badge, avatar, setStatus, showSelected, countTo,
  tableMessage, renderRows, onAction, openModal, closeModal, productPicker, showConfirm, toast, downloadCsv, printSlip, icon,
} from './ui.js';
import { searchMatcher } from './input-handler.js';

const PAY_LABELS = { cash: 'Cash', gcash: 'GCash / PayMaya', bank: 'Bank transfer', credit: 'Credit', card: 'Card', other: 'Other' };
const rowsOf = (result) => result.data ?? result; // paginated or plain
const pinLengthFor = (role) => (role === 'owner' ? 6 : 4);
const personCell = (u) => (u ? `<div class="person">${avatar(u)}<span class="cell-main">${esc(u.full_name)}</span></div>` : '—');
const clock = (iso) => new Date(iso).toLocaleTimeString('en-PH', { hour: 'numeric', minute: '2-digit' });
const signed = (n) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${peso(Math.abs(n))}`;

const paymentLabel = (s) => (s.payment_method === 'credit' ? `Credit · ${s.customer?.name ?? 'customer'}` : PAY_LABELS[s.payment_method] ?? humanize(s.payment_method));

function itemsSummary(items = [], shown = 2) {
  const text = items.slice(0, shown).map((i) => `${i.name_snapshot} × ${qty(i.quantity)}${i.unit ? ` ${i.unit}` : ''}`).join(', ');
  return esc(text) + (items.length > shown ? ` <span class="muted">+${items.length - shown} more</span>` : '');
}

function duration(from, to) {
  const minutes = Math.max(0, Math.round(((to ? new Date(to) : new Date()) - new Date(from)) / 60000));
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

// Start of today / this week (Monday) / this month, on this device's clock.
function periodStart(period) {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  if (period === 'week') start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
  if (period === 'month') start.setDate(1);
  return start.toISOString();
}

// Long lists arrive a page at a time (100 sales, 50 shifts, 200 audit
// events). "Show more" under the table adds the next page.
function showMore(buttonId, result, shown) {
  const left = Math.max(0, Number(result?.total ?? 0) - shown);
  $(buttonId).parentElement.hidden = left === 0;
  $(buttonId).textContent = `Show more (${left} left)`;
}

const addPage = (rows, more) => {
  const have = new Set(rows.map((r) => r.id));
  return rows.concat(more.filter((r) => !have.has(r.id))); // a new entry can shift a page by one
};

async function loadMore(buttonId, load) {
  $(buttonId).disabled = true;
  try {
    await load();
  } catch (err) {
    toast(`Couldn't load more. ${err.message}`, 'error');
  } finally {
    $(buttonId).disabled = false;
  }
}

// ---------------------------------------------------------------------------
// SALES
// ---------------------------------------------------------------------------

let salesPeriod = 'today';
let sales = [];
let salesPage = 1;
let openSaleRow = null;

const saleRow = (s) => `
  <tr class="is-clickable${s.status === 'completed' ? '' : ' is-muted'}" data-action="open" data-id="${esc(s.id)}">
    <td class="nowrap">${fmtTime(s.client_created_at)}</td>
    <td>${itemsSummary(s.items)}</td>
    <td>${esc(paymentLabel(s))}</td>
    <td>${esc(s.cashier?.full_name ?? '—')}</td>
    <td class="num"><strong>${peso(s.total_amount)}</strong>${s.status !== 'completed'
      ? `<span class="cell-sub">${badge(humanize(s.status), 'bad')}</span>`
      : s.pending_void ? `<span class="cell-sub">${badge('Void waiting', 'warn')}</span>` : ''}</td>
  </tr>`;

// What the search box looks through: items (in English or Bisaya), the
// amount, the Ref no. on the slip, staff, payment and customer.
const saleText = (s) => [s.id.slice(0, 8), Number(s.total_amount).toFixed(2), peso(s.total_amount), s.cashier?.full_name,
  paymentLabel(s), s.payment_reference, ...(s.items ?? []).map((i) => i.name_snapshot)].join(' ');

let salesResult = null;
function drawSales(result = salesResult) {
  salesResult = result;
  const words = $('salesSearch').value.trim();
  const isMatch = searchMatcher(words);
  const shown = words ? sales.filter((s) => isMatch(saleText(s))) : sales;
  renderRows('salesTable', shown, saleRow, words ? `No sale here matches “${words}”.` : 'No sales in this period yet.');
  showMore('salesMoreBtn', result, sales.length);
  // shortcut: searches the pages loaded so far (100 sales each); a server-side search if a period ever has far more.
  const left = Math.max(0, Number(result?.total ?? 0) - sales.length);
  $('salesSearchNote').hidden = !(words && left);
  $('salesSearchNote').textContent = `Searched the first ${sales.length} sales. Show more to search the other ${left}.`;
}

// A day typed in the date boxes, from this device's midnight to the next.
const localDay = (ymd, end = false) => new Date(`${ymd}T${end ? '23:59:59.999' : '00:00:00'}`).toISOString();
const todayYmd = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60e3).toISOString().slice(0, 10);

function salesFilters(page = 1) {
  const dates = salesPeriod === 'dates';
  return {
    from: dates ? localDay($('salesFrom').value) : periodStart(salesPeriod),
    to: dates ? localDay($('salesTo').value, true) : null,
    cashier_id: $('salesStaff').value,
    payment_method: $('salesPayment').value,
    page,
  };
}

async function fillSalesStaff() {
  const select = $('salesStaff');
  if (select.options.length > 1) return;
  const staff = await withServerAuth(() => fetchUsers(true)).catch(() => []);
  select.insertAdjacentHTML('beforeend', staff.map((u) => `<option value="${esc(u.id)}">${esc(u.full_name)}</option>`).join(''));
}

export async function renderSales() {
  $('salesPeriod').querySelectorAll('[data-period]').forEach((b) => b.classList.toggle('active', b.dataset.period === salesPeriod));
  $('salesDates').hidden = salesPeriod !== 'dates';
  tableMessage('salesTable', 'Loading…');
  showMore('salesMoreBtn', null, 0);
  $('salesSearchNote').hidden = true;
  await fillSalesStaff();
  await flushOutbox().catch(() => {}); // include sales made on this device moments ago
  try {
    if (salesPeriod === 'dates' && !($('salesFrom').value && $('salesTo').value)) throw new Error('Pick the first and the last day.');
    if (salesPeriod === 'dates' && $('salesFrom').value > $('salesTo').value) throw new Error('The first day is after the last one.');
    const result = await withServerAuth(() => fetchSales(salesFilters()));
    sales = rowsOf(result);
    salesPage = 1;
    const totals = result.totals ?? {};
    const sum = (...methods) => methods.reduce((t, m) => t + Number(totals[m] ?? 0), 0);
    countTo($('salesTotal'), Object.values(totals).reduce((t, v) => t + Number(v), 0));
    countTo($('salesCash'), sum('cash'));
    countTo($('salesDigital'), sum('gcash', 'bank', 'card', 'other'));
    countTo($('salesCredit'), sum('credit'));
    drawSales(result);
  } catch (err) {
    tableMessage('salesTable', `Couldn't load. ${err.message}`);
  }
}

$('salesMoreBtn').addEventListener('click', () => loadMore('salesMoreBtn', async () => {
  const result = await withServerAuth(() => fetchSales(salesFilters(salesPage + 1)));
  salesPage = result.current_page;
  sales = addPage(sales, rowsOf(result));
  drawSales(result);
}));

$('salesPeriod').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-period]');
  if (!btn) return;
  salesPeriod = btn.dataset.period;
  if (salesPeriod === 'dates' && !$('salesFrom').value) $('salesFrom').value = $('salesTo').value = todayYmd();
  renderSales();
});
for (const id of ['salesStaff', 'salesPayment']) $(id).addEventListener('change', renderSales);
for (const id of ['salesFrom', 'salesTo']) $(id).addEventListener('change', () => { if ($(id).value) renderSales(); });
$('salesSearch').addEventListener('input', () => drawSales());

onAction('salesTable', { open: (id) => openSale(sales.find((s) => s.id === id)) });

function openSale(sale) {
  if (!sale) return;
  openSaleRow = sale;
  const facts = [
    ['Time', fmtTime(sale.client_created_at)],
    ['Staff', sale.cashier?.full_name ?? '—'],
    ['Payment', paymentLabel(sale)],
  ];
  if (sale.payment_method === 'cash' && sale.amount_tendered != null) {
    facts.push(['Cash received', peso(sale.amount_tendered)], ['Change', peso(sale.change_amount ?? 0)]);
  }
  if (sale.payment_reference) facts.push(['Reference', sale.payment_reference]);
  if (sale.payment_method === 'credit') {
    facts.push(['Paid now', peso(sale.amount_paid ?? 0)], ['Added to credit', peso(Number(sale.total_amount) - Number(sale.amount_paid ?? 0))]);
  }
  if (sale.status !== 'completed') facts.push(['Status', `${humanize(sale.status)}${sale.void_reason ? `: ${sale.void_reason}` : ''}`]);

  $('saleTitle').textContent = `Sale of ${peso(sale.total_amount)}`;
  $('saleFacts').innerHTML = facts.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('');
  $('saleLines').innerHTML = (sale.items ?? []).map((i) => `
    <div class="summary-line">
      <div><span class="summary-name">${esc(i.name_snapshot)}</span><span class="summary-sub">${qty(i.quantity)}${i.unit ? ` ${esc(i.unit)}` : ''} × ${peso(i.unit_price_snapshot)}${Number(i.returned) ? ` · <span class="text-bad">${qty(i.returned)} returned</span>` : ''}</span></div>
      <span class="summary-amt">${peso(i.line_total)}</span>
    </div>`).join('');
  $('saleTotal').textContent = peso(sale.total_amount);
  const returned = (sale.items ?? []).some((i) => Number(i.returned));
  $('saleReturnBtn').hidden = sale.status !== 'completed' || (sale.items ?? []).every((i) => Number(i.returned) >= Number(i.quantity));
  $('saleVoidBtn').hidden = sale.status !== 'completed' || !!sale.pending_void || returned; // a void would take back the returned items twice
  $('saleVoidRequestBtn').hidden = sale.status !== 'completed' || !sale.pending_void;
  openModal('saleOverlay');
}

$('saleReturnBtn').addEventListener('click', () => {
  closeModal('saleOverlay');
  startReturn(openSaleRow.id);
});

// A copy of the customer's stock-out slip, marked as one so nothing is handed over twice.
$('salePrintBtn').addEventListener('click', () => {
  const sale = openSaleRow;
  printSlip({
    title: 'Stock-out slip (copy)',
    facts: [
      ['Date', fmtDateTime(sale.client_created_at)],
      ['Ref no.', sale.id.slice(0, 8).toUpperCase()],
      ['Cashier', sale.cashier?.full_name],
      ['Payment', paymentLabel(sale)],
      ['Customer', sale.customer?.name],
      ['Printed', fmtDateTime(new Date())],
    ],
    lines: (sale.items ?? []).map((i) => ({ quantity: i.quantity, unit: i.unit, name: i.name_snapshot })),
    checkLabel: 'Out',
    signatures: ['Released by', 'Received by'],
    note: sale.status === 'completed' ? null : `This sale was ${humanize(sale.status).toLowerCase()}.`,
    footer: 'Thank you for shopping at RRC Merchandise!',
  });
});

// Asking only starts it: a second owner has to agree (voids.js).
$('saleVoidBtn').addEventListener('click', async () => {
  if (await askToVoid(openSaleRow)) closeModal('saleOverlay');
});

$('saleVoidRequestBtn').addEventListener('click', () => {
  closeModal('saleOverlay');
  openVoidRequest(openSaleRow.pending_void.id);
});

// A void was asked for, answered, or lapsed (here or on another device).
window.addEventListener('voids-changed', () => {
  if (!$('viewSales').hidden) renderSales();
});

// ---------------------------------------------------------------------------
// SHIFTS: clock-in to clock-out, and a timeline of everything in between.
// ---------------------------------------------------------------------------

let shifts = [];
let shiftData = null;

const STEP_EVENTS = new Set(['item_added', 'barcode_scanned', 'view_opened']); // only with "Show every step"
const SHOWN_FROM_RECORDS = new Set(['shift_started', 'shift_ended', 'sale_completed', 'credit_payment_received']);
const SCREEN_NAMES = { dashboard: 'Dashboard', billing: 'Sell', credit: 'Credit', materialRequests: 'Pick lists', stock: 'Stock', sales: 'Sales', shifts: 'Shifts', returns: 'Returns', staff: 'Staff', audit: 'Audit log', reports: 'Sales report' };

const EVENT_TEXT = {
  login: () => 'Signed back in',
  session_resumed: () => 'Reopened the POS',
  screen_locked: (d) => (d.reason === 'idle' ? 'Locked after 10 minutes without use' : 'Took a break'),
  logout: () => 'Signed out',
  view_opened: (d) => `Opened ${SCREEN_NAMES[d.view] ?? 'a screen'}`,
  item_added: (d) => `Added ${d.name ?? 'an item'} to the order`,
  barcode_scanned: (d) => `Scanned ${d.name ?? 'an item'}`,
  barcode_no_match: (d) => `Scanned an unknown barcode (${d.code ?? ''})`,
  material_request_sent: (d) => `Sent a pick list (${d.item_count ?? ''} items)`,
  pick_list_done: (d) => `Marked a pick list as picked up${d.sale_ref ? ` (sale ${d.sale_ref})` : ''}`,
  pick_slip_printed: (d) => `Printed a pick slip${d.sale_ref ? ` for sale ${d.sale_ref}` : ''} (${d.item_count ?? ''} items)`,
  customer_added: (d) => `Added credit customer ${d.name ?? ''}`,
  customer_updated: (d) => `Updated customer ${d.name ?? ''}`,
  stock_received: (d) => `Added a delivery: ${qty(d.quantity)} × ${d.name ?? 'item'} to the ${d.location ?? 'store'}`,
  price_changed: (d) => `Changed the price of ${d.product_name} from ${peso(d.from)} to ${peso(d.to)}`,
  item_added_to_catalog: (d) => `Added a new item: ${d.product_name}`,
  category_added: (d) => `Added a new category: ${d.category_name}`,
  item_details_updated: (d) => `Edited ${d.product_name}`,
  item_archived: (d) => `Archived ${d.product_name}`,
  item_restored: (d) => `Restored ${d.product_name}`,
  stock_quantity_adjusted: (d) => `Changed the ${d.location} count of ${d.product_name} by ${d.delta > 0 ? '+' : ''}${qty(d.delta)}`,
  void_requested: (d) => `Asked to void a ${peso(d.total_amount)} sale: “${d.reason ?? ''}”`,
  void_approved: (d) => `Approved voiding a ${peso(d.total_amount)} sale`,
  void_rejected: (d) => `Said no to voiding a ${peso(d.total_amount)} sale`,
  void_cancelled: (d) => `Cancelled the request to void a ${peso(d.total_amount)} sale`,
  sale_voided: (d) => `Voided a ${peso(d.total_amount)} sale${d.approved_by ? ` (approved by ${d.approved_by})` : ''}: “${d.reason ?? ''}”`,
  return_accepted: (d) => `Accepted a return: ${qty(d.quantity)} × ${d.product_name ?? 'item'} (${d.condition ?? ''})`,
  items_returned: (d) => `Took back ${d.item_count ?? ''} item${d.item_count === 1 ? '' : 's'} from sale ${d.sale_ref ?? ''}: ${{
    cash: `${peso(d.amount)} cash back`, credit: `${peso(d.amount)} off their utang`, exchange: 'exchanged for the same item' }[d.refund] ?? ''}${
    d.approved_by ? ` (approved by ${d.approved_by})` : ''}`,
  staff_added: (d) => `Added staff account ${d.staff_name}`,
  staff_updated: (d) => `Edited staff account ${d.staff_name}`,
  staff_deactivated: (d) => `Deactivated ${d.staff_name}`,
  staff_reactivated: (d) => `Restored ${d.staff_name}`,
  two_factor_enabled: (d) => `Turned on two-factor login for ${d.staff_name}`,
  two_factor_disabled: (d) => `Turned off two-factor login for ${d.staff_name}`,
};
const describe = (a) => EVENT_TEXT[a.event_type]?.(a.details ?? {}) ?? humanize(a.event_type);

let shiftsPage = 1;

function shiftRow(s) {
  const diff = s.cash_discrepancy == null ? null : Number(s.cash_discrepancy);
  return `
    <tr class="is-clickable" data-action="open" data-id="${esc(s.id)}">
      <td>${personCell(s.cashier)}</td>
      <td class="nowrap">${fmtTime(s.started_at)}</td>
      <td class="nowrap">${s.ended_at ? fmtTime(s.ended_at) : '—'}</td>
      <td class="num">${duration(s.started_at, s.ended_at)}</td>
      <td class="num">${peso(s.sales_total ?? 0)}<span class="cell-sub">${s.sales_count} sale${s.sales_count === 1 ? '' : 's'}</span></td>
      <td class="num${diff ? ' text-bad' : ''}">${diff == null ? '—' : diff === 0 ? 'None' : signed(diff)}</td>
      <td>${s.status === 'open' ? badge('On shift', 'info') : badge('Ended')}</td>
    </tr>`;
}

function drawShifts(result) {
  renderRows('shiftsTable', shifts, shiftRow, 'No shifts yet.');
  showMore('shiftsMoreBtn', result, shifts.length);
}

export async function renderShifts() {
  $('shiftDetail').hidden = true;
  $('shiftsListCard').hidden = false;
  await fillStaffFilter();
  tableMessage('shiftsTable', 'Loading…');
  showMore('shiftsMoreBtn', null, 0);
  await flushOutbox().catch(() => {});
  try {
    const result = await withServerAuth(() => fetchShifts({ cashier_id: $('shiftStaffFilter').value }));
    shifts = rowsOf(result);
    shiftsPage = 1;
    drawShifts(result);
  } catch (err) {
    tableMessage('shiftsTable', `Couldn't load. ${err.message}`);
  }
}

$('shiftsMoreBtn').addEventListener('click', () => loadMore('shiftsMoreBtn', async () => {
  const result = await withServerAuth(() => fetchShifts({ cashier_id: $('shiftStaffFilter').value, page: shiftsPage + 1 }));
  shiftsPage = result.current_page;
  shifts = addPage(shifts, rowsOf(result));
  drawShifts(result);
}));

async function fillStaffFilter() {
  const select = $('shiftStaffFilter');
  if (select.options.length) return;
  const staff = await withServerAuth(() => fetchUsers(true)).catch(() => []);
  select.innerHTML = '<option value="">All staff</option>' + staff.map((u) => `<option value="${esc(u.id)}">${esc(u.full_name)}</option>`).join('');
}

$('shiftStaffFilter').addEventListener('change', renderShifts);
$('shiftBackBtn').addEventListener('click', renderShifts);
$('shiftShowSteps').addEventListener('change', () => shiftData && drawTimeline());
onAction('shiftsTable', { open: (id) => openShiftDetail(id) });

async function openShiftDetail(id) {
  try {
    shiftData = await withServerAuth(() => fetchShift(id));
  } catch (err) {
    return toast(`Couldn't open the shift. ${err.message}`, 'error');
  }
  const { shift, sales: shiftSales, payments } = shiftData;
  const done = shiftSales.filter((s) => s.status === 'completed');
  const credit = done.filter((s) => s.payment_method === 'credit').reduce((t, s) => t + Number(s.total_amount) - Number(s.amount_paid ?? 0), 0);
  const received = payments.reduce((t, p) => t + Number(p.amount), 0);
  const diff = shift.cash_discrepancy == null ? null : Number(shift.cash_discrepancy);

  $('shiftsListCard').hidden = true;
  $('shiftDetail').hidden = false;
  $('shiftTitle').textContent = `${shift.cashier?.full_name ?? 'Shift'} · ${fmtDate(shift.started_at)}`;
  const stat = (label, value, sub = '', tone = '') => `<div class="stat"><span class="stat-label">${label}</span><span class="stat-value ${tone}">${value}</span><span class="stat-sub">${sub}</span></div>`;
  $('shiftStats').innerHTML = [
    stat('Sales', peso(done.reduce((t, s) => t + Number(s.total_amount), 0)), `${done.length} sale${done.length === 1 ? '' : 's'}`),
    stat('Given on credit', peso(credit), 'to be paid later'),
    stat('Credit payments taken', peso(received), `${payments.length} payment${payments.length === 1 ? '' : 's'}`),
    shift.status === 'open'
      ? stat('Cash count', 'Not yet', `on shift for ${duration(shift.started_at)}`)
      : stat('Cash difference', diff == null ? '—' : diff === 0 ? 'None' : signed(diff),
        shift.counted_cash == null ? 'no cash to count' : `counted ${peso(shift.counted_cash)} of ${peso(shift.expected_cash)}`, diff ? 'text-bad' : 'text-ok'),
  ].join('');

  // The till works out what the drawer should hold; the records on the
  // server should say the same.
  const byRecords = drawerByRecords(shift, shiftSales, payments, shiftData.returns ?? []);
  const mismatch = shift.status === 'closed' && shift.expected_cash != null && Math.abs(byRecords - Number(shift.expected_cash)) > 0.009;
  $('shiftCashCheck').hidden = !mismatch;
  $('shiftCashCheck').textContent = mismatch
    ? `The till worked out ${peso(shift.expected_cash)} should be in the drawer, but this shift's sales and payments on the server add up to ${peso(byRecords)}. A sale that hasn't synced from that till yet would explain it; if not, check the till.`
    : '';
  drawTimeline();
  $('content').scrollTop = 0;
}

// What the drawer should hold by the server's own records: the opening cash,
// cash sales, down payments on credit sales, and cash credit payments, less
// cash given back for returns. A sale voided after the shift ended still
// counts, as it did when the till closed.
function drawerByRecords(shift, shiftSales, payments, returns) {
  const counted = shiftSales.filter((s) => s.status === 'completed'
    || (s.status === 'voided' && shift.ended_at && s.updated_at > shift.ended_at));
  return round2(Number(shift.opening_cash ?? 0)
    + counted.reduce((t, s) => t + (s.payment_method === 'cash' ? Number(s.total_amount) : s.payment_method === 'credit' ? Number(s.amount_paid ?? 0) : 0), 0)
    + payments.reduce((t, p) => t + (p.payment_method === 'cash' ? Number(p.amount) : 0), 0)
    - returns.reduce((t, x) => t + (x.refund_method === 'cash' ? Number(x.refund_amount) : 0), 0));
}

function timelineEntries() {
  const { shift, sales: shiftSales, payments, activity } = shiftData;
  const showSteps = $('shiftShowSteps').checked;
  const entries = [
    { at: shift.started_at, kind: 'start', title: 'Clocked in', sub: `Cash in the drawer: ${peso(shift.opening_cash)}` },
    ...shiftSales.map((s) => ({
      at: s.client_created_at,
      kind: s.status === 'completed' ? 'sale' : 'void',
      title: `${s.status === 'completed' ? 'Sale' : 'Sale (voided)'} · ${peso(s.total_amount)} · ${paymentLabel(s)}`,
      sub: (s.items ?? []).map((i) => `${i.name_snapshot} × ${qty(i.quantity)}`).join(', '),
    })),
    ...payments.map((p) => ({
      at: p.client_created_at, kind: 'payment',
      title: `Credit payment · ${peso(p.amount)} from ${p.customer?.name ?? 'a customer'}`,
      sub: [PAY_LABELS[p.payment_method] ?? p.payment_method, p.note].filter(Boolean).join(' · '),
    })),
    ...activity
      .filter((a) => !SHOWN_FROM_RECORDS.has(a.event_type) && (showSteps || !STEP_EVENTS.has(a.event_type)))
      .map((a) => ({ at: a.client_created_at, kind: STEP_EVENTS.has(a.event_type) ? 'step' : 'event', title: describe(a), sub: a.ip_address ? `from ${a.ip_address}` : '' })),
  ];
  if (shift.ended_at) {
    entries.push({
      at: shift.ended_at, kind: 'end', title: 'Clocked out',
      sub: shift.counted_cash == null ? 'No cash to count' : `Counted ${peso(shift.counted_cash)}, expected ${peso(shift.expected_cash)}`,
    });
  }
  return entries.sort((a, b) => new Date(a.at) - new Date(b.at));
}

function drawTimeline() {
  $('shiftTimeline').innerHTML = timelineEntries().map((e) => `
    <li class="tl tl-${e.kind}">
      <time>${clock(e.at)}</time>
      <div><strong>${esc(e.title)}</strong>${e.sub ? `<span>${esc(e.sub)}</span>` : ''}</div>
    </li>`).join('');
}

$('shiftDownloadBtn').addEventListener('click', () => {
  const who = (shiftData.shift.cashier?.full_name ?? 'shift').toLowerCase().replace(/[^a-z0-9]+/g, '-');
  downloadCsv(`${who}-${shiftData.shift.started_at.slice(0, 10)}.csv`,
    [['Time', 'What happened', 'Details'], ...timelineEntries().map((e) => [fmtTime(e.at), e.title, e.sub])]);
});

// ---------------------------------------------------------------------------
// RETURNS. A customer brings items back from a sale. Anyone finds the sale by
// the Ref no. on the slip (or picks one of this till's sales today), says how
// many of each come back and whether they're good or damaged, and what the
// customer gets: cash from the drawer, the amount off their utang, or the
// same item again. A cashier needs an owner's OK, typed at this till. The
// server checks what is left to return, so this needs the internet. Owners
// can also take an item back without a slip, as before.
// ---------------------------------------------------------------------------

let returnSale = null; // the sale found, each line with how many came back already
let lastReturn = null; // what was just taken back, for its slip
let pendingReturn = null; // a sale chosen on the Sales screen, to open here
const REFUND_NAMES = { cash: 'Cash back', credit: 'Off their utang', exchange: 'The same item again' };
const stillHere = (i) => Math.max(0, Number(i.quantity) - Number(i.returned ?? 0));
const unitPrice = (i) => Number(i.line_total) / Number(i.quantity);
const refundChoice = () => document.querySelector('input[name="retRefund"]:checked').value;

export async function renderReturns() {
  $('retNoSlip').hidden = session.user?.role !== 'owner';
  resetNoSlip();
  $('retDone').hidden = true;
  $('retRef').value = '';
  setStatus('retFindStatus');
  showReturnSale(null);
  await drawRecentSales();
  if (pendingReturn) {
    $('retRef').value = pendingReturn.slice(0, 8).toUpperCase();
    pendingReturn = null;
    await findReturnSale();
  }
}

// This till's own sales today, newest first: for a customer without the slip.
async function drawRecentSales() {
  const today = new Date(new Date().setHours(0, 0, 0, 0)).toISOString();
  const recent = (await db.sales.where('client_created_at').aboveOrEqual(today).filter((s) => s.status === 'completed').toArray())
    .sort((a, b) => b.client_created_at.localeCompare(a.client_created_at)).slice(0, 8);
  const lines = await db.sale_items.where('sale_id').anyOf(recent.map((s) => s.id)).toArray();
  $('retRecent').hidden = !recent.length;
  $('retRecentList').innerHTML = recent.map((s) => `
    <button type="button" class="pick-row" data-ref="${esc(s.id)}">
      <span class="pick-row-main">${esc(lines.filter((l) => l.sale_id === s.id).map((l) => `${l.name_snapshot} × ${qty(l.quantity)}`).join(', '))}</span>
      <span class="pick-row-sub">${esc(clock(s.client_created_at))} · Ref ${esc(s.id.slice(0, 8).toUpperCase())} · ${esc(peso(s.total_amount))}</span>
    </button>`).join('');
}

$('retRecentList').addEventListener('click', (e) => {
  const row = e.target.closest('[data-ref]');
  if (!row) return;
  $('retRef').value = row.dataset.ref.slice(0, 8).toUpperCase();
  findReturnSale();
});
$('retFindBtn').addEventListener('click', () => findReturnSale());
$('retRef').addEventListener('keydown', (e) => { if (e.key === 'Enter') findReturnSale(); });

async function findReturnSale() {
  const ref = $('retRef').value.trim();
  if (!ref) return setStatus('retFindStatus', "Type the Ref no. from the customer's slip.", 'err');
  setStatus('retFindStatus', 'Looking for the sale…');
  $('retFindBtn').disabled = true;
  try {
    const sale = await withServerAuth(() => findSaleForReturn(ref));
    setStatus('retFindStatus');
    await showReturnSale(sale);
  } catch (err) {
    showReturnSale(null);
    setStatus('retFindStatus', err.message, 'err');
  } finally {
    $('retFindBtn').disabled = false;
  }
}

async function showReturnSale(sale) {
  returnSale = sale;
  setStatus('retStatus');
  if (!sale) {
    $('retSale').hidden = true;
    return;
  }
  $('retDone').hidden = true;
  const owes = sale.customer_owed == null ? null : Number(sale.customer_owed);
  $('retFacts').innerHTML = [
    ['Sale', `Ref ${sale.id.slice(0, 8).toUpperCase()} · ${fmtTime(sale.client_created_at)}`],
    ['Sold by', sale.cashier?.full_name ?? '—'],
    ['Paid', paymentLabel(sale)],
    ...(owes == null ? [] : [['They owe now', peso(owes)]]),
  ].map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('');
  $('retLines').innerHTML = (sale.items ?? []).map((i) => {
    const left = stillHere(i);
    return `
    <div class="return-line${left ? '' : ' is-muted'}" data-id="${esc(i.id)}">
      <div class="return-line-main">
        <strong>${esc(i.name_snapshot)}</strong>
        <span class="muted">Bought ${esc(qty(i.quantity))} ${esc(i.unit ?? '')} · ${esc(peso(unitPrice(i)))} each${Number(i.returned) ? ` · ${esc(qty(i.returned))} back already` : ''}</span>
      </div>
      ${left ? `
      <div class="stepper">
        <button type="button" data-step="-1" aria-label="One less">${icon('minus')}</button>
        <input type="text" inputmode="decimal" value="0" data-max="${left}" aria-label="How many ${esc(i.name_snapshot)} come back">
        <button type="button" data-step="1" aria-label="One more">${icon('plus')}</button>
      </div>
      <div class="segmented segmented-sm" role="group" aria-label="Condition of ${esc(i.name_snapshot)}">
        <button type="button" data-condition="good" class="active">Good</button>
        <button type="button" data-condition="damaged">Damaged</button>
      </div>` : '<span class="muted">All returned</span>'}
    </div>`;
  }).join('');
  // Off their utang only for a credit sale; never more than they owe.
  $('retCreditChoice').hidden = sale.payment_method !== 'credit' || owes == null;
  document.querySelector('input[name="retRefund"][value="cash"]').checked = true;
  $('retWhy').value = '';
  const cashier = session.user?.role !== 'owner';
  $('retApproval').hidden = !cashier;
  if (cashier) await fillReturnOwners(); // before it shows, so nothing typed is reset
  updateReturnTotal();
  $('retSale').hidden = false;
}

async function fillReturnOwners() {
  const owners = (await db.users.filter((u) => u.role === 'owner' && u.is_active !== false).toArray()).sort((a, b) => a.full_name.localeCompare(b.full_name));
  $('retOwner').innerHTML = owners.map((u) => `<option value="${esc(u.id)}">${esc(u.full_name)}</option>`).join('');
  $('retOwnerPin').value = $('retOwnerCode').value = '';
  await showOwnerCodeField();
}
async function showOwnerCodeField() {
  const owner = await db.users.get($('retOwner').value);
  $('retOwnerCodeField').hidden = !owner?.totp_enabled;
}
$('retOwner').addEventListener('change', showOwnerCodeField);
for (const id of ['retOwnerPin', 'retOwnerCode']) $(id).addEventListener('input', (e) => { e.target.value = e.target.value.replace(/\D/g, ''); });

// What comes back, line by line, as the server will take it
function chosenLines() {
  return [...$('retLines').querySelectorAll('.return-line[data-id]')].flatMap((row) => {
    const input = row.querySelector('.stepper input');
    const quantity = input ? Number(input.value) : 0;
    if (!(quantity > 0)) return [];
    const item = returnSale.items.find((i) => i.id === row.dataset.id);
    return [{ item, quantity, condition: row.querySelector('[data-condition].active').dataset.condition }];
  });
}

function updateReturnTotal() {
  const lines = chosenLines();
  const amount = round2(lines.reduce((t, l) => t + unitPrice(l.item) * l.quantity, 0));
  const count = lines.reduce((t, l) => t + l.quantity, 0);
  const refund = refundChoice();
  $('retCashText').textContent = amount ? `${peso(amount)} from the drawer` : 'From the drawer';
  $('retCreditText').textContent = amount ? `${peso(amount)} less to pay` : 'Less to pay';
  $('retSubmitBtn').textContent = !count ? 'Take back'
    : refund === 'exchange' ? `Take back ${qty(count)} · give the same again` : `Take back ${qty(count)} · ${refund === 'cash' ? 'give' : 'take off'} ${peso(amount)}`;
}

$('retLines').addEventListener('click', (e) => {
  const step = e.target.closest('[data-step]');
  const condition = e.target.closest('[data-condition]');
  if (step) {
    const input = step.parentElement.querySelector('input');
    input.value = qty(Math.min(Number(input.dataset.max), Math.max(0, (Number(input.value) || 0) + Number(step.dataset.step))));
  } else if (condition) {
    condition.parentElement.querySelectorAll('[data-condition]').forEach((b) => b.classList.toggle('active', b === condition));
  } else return;
  updateReturnTotal();
});
$('retLines').addEventListener('input', (e) => {
  if (!e.target.matches('.stepper input')) return;
  const max = Number(e.target.dataset.max);
  if (Number(e.target.value) > max) e.target.value = qty(max); // never more than is left to return
  updateReturnTotal();
});
$('retRefund').addEventListener('change', updateReturnTotal);

$('retSubmitBtn').addEventListener('click', async () => {
  const lines = chosenLines();
  const reason = $('retWhy').value.trim();
  const refund = refundChoice();
  const cashier = !$('retApproval').hidden;
  if (!lines.length) return setStatus('retStatus', 'Choose how many of each item come back.', 'err');
  if (reason.length < 3) return setStatus('retStatus', 'Write why it is coming back.', 'err');
  if (cashier && $('retOwnerPin').value.length !== 6) return setStatus('retStatus', "An owner types their 6-digit password to approve.", 'err');
  if (cashier && !$('retOwnerCodeField').hidden && $('retOwnerCode').value.length !== 6) return setStatus('retStatus', 'Enter the 6-digit code from the authenticator app.', 'err');

  $('retSubmitBtn').disabled = true;
  setStatus('retStatus', 'Taking it back…');
  try {
    const result = await withServerAuth(() => returnItems({
      sale_id: returnSale.id, refund, reason, client_created_at: new Date().toISOString(),
      lines: lines.map((l) => ({ id: crypto.randomUUID(), sale_item_id: l.item.id, quantity: l.quantity, condition: l.condition })),
      ...(cashier ? { approver_id: $('retOwner').value, pin: $('retOwnerPin').value, code: $('retOwnerCode').value || null } : {}),
    }));
    lastReturn = { sale: returnSale, lines, refund, reason, amount: Number(result.amount), approver: result.approved_by?.full_name, at: new Date() };
    const what = refund === 'cash' ? `Give the customer ${peso(result.amount)} from the drawer.`
      : refund === 'credit' ? `${peso(result.amount)} came off what they owe${result.customer_owed == null ? '' : `; they owe ${peso(result.customer_owed)} now`}.`
        : 'Give the customer the same item again.';
    $('retDoneText').textContent = `Taken back. ${what}`;
    showReturnSale(null);
    $('retDone').hidden = false;
    toast(`Return done. ${what}`);
  } catch (err) {
    setStatus('retStatus', err.message, 'err');
    $('retOwnerPin').value = '';
  } finally {
    $('retSubmitBtn').disabled = false;
  }
});

// The return slip: what came back and what the customer got, signed by both.
$('retPrintBtn').addEventListener('click', () => {
  const r = lastReturn;
  if (!r) return;
  printSlip({
    title: 'Return slip',
    facts: [
      ['Date', fmtDateTime(r.at)],
      ['Sale Ref no.', r.sale.id.slice(0, 8).toUpperCase()],
      ['Taken back by', session.user?.full_name],
      ['Approved by', r.approver],
      ['Customer gets', r.refund === 'exchange' ? REFUND_NAMES.exchange : `${REFUND_NAMES[r.refund]}: ${peso(r.amount)}`],
    ],
    lines: r.lines.map((l) => ({ quantity: l.quantity, unit: l.item.unit, name: `${l.item.name_snapshot}${l.condition === 'damaged' ? ' (damaged)' : ''}` })),
    checkLabel: 'In',
    signatures: ['Received by', 'Customer'],
    note: r.reason,
    footer: 'RRC Merchandise',
  });
});
$('retNextBtn').addEventListener('click', () => renderReturns());

// The Sales screen's "Take items back": this screen, with that sale found.
export function startReturn(saleId) {
  pendingReturn = saleId;
  $('navItems').querySelector('[data-view="returns"]')?.click();
}

// Without a slip (owners): pick the item; proof is a slip number or reason.
let returnProduct = null;
const returnPicker = productPicker('retProductSearch', 'retProductResults', (p) => {
  returnProduct = p;
  showSelected('retSelectedProduct', p);
});

function resetNoSlip() {
  returnProduct = null;
  returnPicker.reset();
  showSelected('retSelectedProduct', null);
  $('retQuantity').value = 1;
  $('retReason').value = '';
  const good = document.querySelector('input[name="retCondition"][value="good"]');
  good.checked = true;
  good.dispatchEvent(new Event('change', { bubbles: true })); // so the highlight follows
  setStatus('retNoSlipStatus');
}

$('retNoSlipBtn').addEventListener('click', async () => {
  const quantity = Number($('retQuantity').value);
  const reason = $('retReason').value.trim();
  if (!returnProduct) return setStatus('retNoSlipStatus', 'Pick the item being returned.', 'err');
  if (!(quantity > 0)) return setStatus('retNoSlipStatus', 'Enter the quantity returned.', 'err');
  if (reason.length < 3) return setStatus('retNoSlipStatus', 'Write the invoice or slip number, or the reason. It is the proof for this return.', 'err');

  const condition = document.querySelector('input[name="retCondition"]:checked').value;
  try {
    await withServerAuth(() => submitReturn({
      id: crypto.randomUUID(), product_id: returnProduct.id, quantity_returned: quantity,
      condition, reason, client_created_at: new Date().toISOString(),
    }));
    toast(`Return accepted: ${returnProduct.name} (${condition}).`);
    resetNoSlip();
  } catch (err) {
    setStatus('retNoSlipStatus', `Failed. ${err.message}`, 'err');
  }
});

// ---------------------------------------------------------------------------
// STAFF (owners). Owners use a 6-digit password and can turn on two-factor
// login; cashiers use 4 digits. Deactivated accounts can't sign in but are
// never deleted, so their history stays.
// ---------------------------------------------------------------------------

let staffRows = [];
let editingStaff = null;

function applyPinLength(roleId, pinId) {
  const length = pinLengthFor($(roleId).value);
  $(pinId).maxLength = length;
  $(pinId).placeholder = `${length}-digit password`;
}

for (const id of ['usrPin', 'editStaffPin']) {
  $(id).addEventListener('input', (e) => { e.target.value = e.target.value.replace(/\D/g, ''); });
}

export async function renderStaff() {
  setStatus('usrStatus');
  applyPinLength('usrRole', 'usrPin');
  tableMessage('usersTable', 'Loading…');
  try {
    const showInactive = $('staffShowInactive').checked;
    staffRows = (await withServerAuth(() => fetchUsers(showInactive))).filter((u) => showInactive || u.is_active);
    renderRows('usersTable', staffRows, (u) => `
      <tr class="${u.is_active ? '' : 'is-muted'}">
        <td>${personCell(u)}</td>
        <td><span class="cap">${esc(u.role)}</span>${u.role === 'owner' && u.totp_enabled ? ` ${badge('2FA on', 'info')}` : ''}${u.is_active ? '' : ` ${badge('Deactivated')}`}</td>
        <td class="actions">${u.is_active ? `
          <button type="button" class="btn btn-sm" data-action="edit" data-id="${esc(u.id)}">Edit</button>
          <button type="button" class="btn btn-sm btn-danger-soft" data-action="deactivate" data-id="${esc(u.id)}">Deactivate</button>` : `
          <button type="button" class="btn btn-sm" data-action="restore" data-id="${esc(u.id)}">Restore</button>`}</td>
      </tr>`, 'No staff accounts yet.');
  } catch (err) {
    tableMessage('usersTable', `Couldn't load. ${err.message}`);
  }
}

$('staffShowInactive').addEventListener('change', renderStaff);

async function setActive(id, is_active, done) {
  try {
    await withServerAuth(() => updateUser(id, { is_active }));
    toast(done);
    renderStaff();
  } catch (err) {
    toast(`Couldn't update the account. ${err.message}`, 'error');
  }
}

onAction('usersTable', {
  edit: (id) => openEditStaff(staffRows.find((u) => u.id === id)),
  deactivate: async (id) => {
    const user = staffRows.find((u) => u.id === id);
    const yes = await showConfirm('Deactivate this account?', {
      message: `${user.full_name} won't be able to sign in. Their shifts and sales stay on record, and the account can be restored.`,
      confirmLabel: 'Deactivate',
      danger: true,
    });
    if (yes) setActive(id, false, `${user.full_name} was deactivated.`);
  },
  restore: (id) => setActive(id, true, 'Account restored.'),
});

$('usrAddBtn').addEventListener('click', async () => {
  const full_name = $('usrName').value.trim();
  const role = $('usrRole').value;
  const pin = $('usrPin').value.trim();
  const length = pinLengthFor(role);
  if (!full_name || pin.length !== length) return setStatus('usrStatus', `Enter a name and a ${length}-digit password.`, 'err');

  try {
    await withServerAuth(() => createUser({ full_name, role, pin }));
    $('usrName').value = $('usrPin').value = '';
    toast(`${full_name} was added.`);
    renderStaff();
  } catch (err) {
    setStatus('usrStatus', `Failed. ${err.message}`, 'err');
  }
});

// Another owner's password and two-factor login are theirs alone to change
// here (or an owner's in Supabase), and roles are changed in Supabase: so no
// owner can make or take over a second owner account and approve their own
// voids. The server refuses these too; the dialog just doesn't offer them.
const isOtherOwner = (user) => user.role === 'owner' && user.id !== session.user?.id;

function openEditStaff(user) {
  if (!user) return;
  editingStaff = { ...user };
  $('editStaffName').value = user.full_name;
  $('editStaffRole').value = user.role;
  $('editStaffPin').value = '';
  $('editStaffPin').disabled = isOtherOwner(user);
  $('editStaffNote').hidden = !isOtherOwner(user);
  $('editStaffNote').textContent = isOtherOwner(user)
    ? `Only ${user.full_name} can change their own password and two-factor login. If they forget the password or lose their phone, it's reset in Supabase.`
    : '';
  applyPinLength('editStaffRole', 'editStaffPin');
  setStatus('editStaffStatus');
  refreshTwoFa();
  openModal('editStaffOverlay');
}

function refreshTwoFa() {
  $('editStaffTwoFaSection').hidden = editingStaff?.role !== 'owner' || isOtherOwner(editingStaff);
  const on = !!editingStaff?.totp_enabled;
  $('editStaffTwoFaStatus').textContent = on ? 'On' : 'Off';
  $('editStaffTwoFaToggle').textContent = on ? 'Turn off' : 'Set up';
}

$('editStaffSubmitBtn').addEventListener('click', async () => {
  const full_name = $('editStaffName').value.trim();
  const role = $('editStaffRole').value;
  const pin = $('editStaffPin').value.trim();
  const length = pinLengthFor(role);
  if (!full_name) return setStatus('editStaffStatus', 'Name cannot be empty.', 'err');
  if (pin && pin.length !== length) return setStatus('editStaffStatus', `A new password for this role must be ${length} digits, or leave it blank.`, 'err');

  try {
    await withServerAuth(() => updateUser(editingStaff.id, { full_name, role, ...(pin ? { pin } : {}) }));
    closeModal('editStaffOverlay');
    toast('Staff details saved.');
    renderStaff();
  } catch (err) {
    setStatus('editStaffStatus', `Couldn't save. ${err.message}`, 'err');
  }
});

$('editStaffTwoFaToggle').addEventListener('click', async () => {
  if (!editingStaff) return;

  if (editingStaff.totp_enabled) {
    if (!(await showConfirm('Turn off two-factor login?', { message: 'This account will only need its password to sign in.', confirmLabel: 'Turn off', danger: true }))) return;
    try {
      await withServerAuth(() => disableTwoFactor(editingStaff.id));
      editingStaff.totp_enabled = false;
      refreshTwoFa();
      renderStaff();
    } catch (err) {
      toast(`Couldn't turn off two-factor login. ${err.message}`, 'error');
    }
    return;
  }

  try {
    const { secret, otpauth_url } = await withServerAuth(() => setupTwoFactor(editingStaff.id));
    $('twoFaSecretDisplay').textContent = (secret.match(/.{1,4}/g) ?? [secret]).join(' ');
    $('twoFaConfirmCode').value = '';
    $('twoFaQr').innerHTML = '';
    setStatus('twoFaStatus');
    openModal('twoFaOverlay');
    const dataUrl = await QRCode.toDataURL(otpauth_url, { width: 184, margin: 1 }).catch(() => null);
    if (dataUrl) $('twoFaQr').innerHTML = `<img src="${dataUrl}" width="184" height="184" alt="QR code for the authenticator app">`;
  } catch (err) {
    toast(`Couldn't start two-factor setup. ${err.message}`, 'error');
  }
});

async function confirmTwoFa() {
  const code = $('twoFaConfirmCode').value.trim();
  if (code.length !== 6) return setStatus('twoFaStatus', 'Enter the 6-digit code shown in the app.', 'err');
  try {
    await withServerAuth(() => verifyTwoFactor(editingStaff.id, code));
    editingStaff.totp_enabled = true;
    refreshTwoFa();
    closeModal('twoFaOverlay');
    toast('Two-factor login is on.');
    renderStaff();
  } catch (err) {
    setStatus('twoFaStatus', `Couldn't confirm. ${err.message}`, 'err');
  }
}

$('twoFaConfirmBtn').addEventListener('click', confirmTwoFa);
$('twoFaConfirmCode').addEventListener('keydown', (e) => { if (e.key === 'Enter') confirmTwoFa(); });

// ---------------------------------------------------------------------------
// AUDIT LOG (owners), two lists for a day, week or month, newest first:
// - Everyone's activity: what each person did (cashiers and owners alike),
//   with each person's totals on a card; tapping a card shows only theirs.
// - Needs a look: events for an owner's eyes (wrong passwords, cash
//   differences, voids, ...).
// The downloads are the record to keep (or show an auditor).
// ---------------------------------------------------------------------------

let auditTab = 'activity';
let auditPeriod = 'today';
let auditRows = [];
let auditPage = 1;
let activityRows = [];
let activityPage = 1;
let activityUser = '';
let people = [];

const ROLE_NAMES = { owner: 'Owner', cashier: 'Cashier' };

const AUDIT_TEXT = {
  failed_pin_attempt: (a, d) => `Wrong ${d.step === 'code' ? 'authenticator code' : 'password'} for ${a.subject ?? 'an account'}${d.locked ? '. The account is locked for a minute.' : ''}`,
  shift_close_discrepancy: (a, d) => `Cash ${Number(d.cash_discrepancy) < 0 ? 'short' : 'over'} by ${peso(Math.abs(Number(d.cash_discrepancy)))} at the end of ${a.subject ? `${a.subject}'s` : 'a'} shift`,
  admin_void: (a, d) => `Voided sale ${a.subject ?? ''} of ${peso(d.total_amount)}: “${d.reason ?? ''}”`,
  batch_oversold: (a, d) => `Sold ${qty(d.oversold_by)} more ${a.subject ?? 'of an item'} than the stock count showed`,
  return_accepted: (a, d) => `Return accepted: ${qty(d.quantity_returned)} × ${a.subject ?? 'an item'} (${d.condition ?? ''})${
    d.refund_method === 'cash' ? ` · ${peso(d.refund_amount)} cash back` : d.refund_method === 'credit' ? ` · ${peso(d.refund_amount)} off their utang`
      : d.refund_method === 'exchange' ? ' · exchanged' : ''}`,
  manual_stock_adjustment: (a, d) => `Couldn't take ${qty(d.short_by)} ${a.subject ?? 'of an item'} out of the ${d.location ?? 'store'}: not enough in stock`,
  timestamp_anomaly_clamped: (a) => `${a.entity_type === 'sale' ? `Sale ${a.subject ?? ''}` : `A delivery of ${a.subject ?? 'an item'}`} was dated in the future (a device's clock is wrong), so its date was corrected`,
  customer_anonymized: () => "A customer's name and phone number were removed on request",
  price_override: (a, d) => `${d.product_name ?? 'An item'} sold at ${peso(d.sold_at)}, below its price of ${peso(d.listed_at)} (sale ${a.subject ?? ''})`,
  owner_account_changed: (a, d) => ({
    added: `Owner account added: ${a.subject}`,
    deactivated: `Owner account deactivated: ${a.subject}`,
    reactivated: `Owner account restored: ${a.subject}`,
    password_reset: `Password reset for owner ${a.subject}`,
    two_factor_off: `Two-factor login turned off for owner ${a.subject}`,
    role: `${a.subject} changed from ${d.from} to ${d.to}`,
  })[d.change] ?? `Owner account changed: ${a.subject}`,
};
const describeAudit = (a) => AUDIT_TEXT[a.action_type]?.(a, a.details ?? {}) ?? humanize(a.action_type);
const auditWho = (a) => [a.actor?.full_name ?? (a.terminal_id === 'sql-editor' ? 'In Supabase' : null),
  a.approver && a.approver.id !== a.actor?.id ? `approved by ${a.approver.full_name}` : null]
  .filter(Boolean).join(', ') || '—';

// What each recorded action says on Everyone's activity: the shift
// timeline's wording, plus what the timeline shows from its own records.
const ACTIVITY_TEXT = {
  ...EVENT_TEXT,
  login: () => 'Signed in',
  session_resumed: () => 'Opened the POS again, still signed in',
  shift_started: (d) => `Clocked in with ${peso(d.opening_cash)} in the drawer`,
  shift_ended: (d) => (d.counted_cash == null ? 'Clocked out' : `Clocked out: counted ${peso(d.counted_cash)}, expected ${peso(d.expected_cash)}`),
  sale_completed: (d, a) => `Sold ${d.item_count ?? ''} item${d.item_count === 1 ? '' : 's'} for ${peso(d.total_amount)} · ${PAY_LABELS[d.payment_method] ?? humanize(d.payment_method ?? '')}${a.subject ? ` (sale ${a.subject})` : ''}`,
  credit_payment_received: (d, a) => `Took a ${peso(d.amount)} credit payment${a.subject ? ` from ${a.subject}` : ''} in ${PAY_LABELS[d.payment_method] ?? humanize(d.payment_method ?? '')}`,
};
const describeActivity = (a) => ACTIVITY_TEXT[a.event_type]?.(a.details ?? {}, a) ?? humanize(a.event_type);
// A coloured dot beside each action, by kind (the words say it too)
const KIND = {
  sale_completed: 'sale', credit_payment_received: 'pay',
  void_requested: 'void', void_approved: 'void', void_rejected: 'void', void_cancelled: 'void', sale_voided: 'void',
  shift_started: 'shift', shift_ended: 'shift', login: 'shift', logout: 'shift', screen_locked: 'shift', session_resumed: 'shift',
  price_changed: 'stock', stock_received: 'stock', stock_quantity_adjusted: 'stock', return_accepted: 'stock', items_returned: 'void',
  item_added_to_catalog: 'stock', category_added: 'stock', item_details_updated: 'stock', item_archived: 'stock', item_restored: 'stock',
  staff_added: 'staff', staff_updated: 'staff', staff_deactivated: 'staff', staff_reactivated: 'staff', two_factor_enabled: 'staff', two_factor_disabled: 'staff',
};
const lastSeen = (iso) => {
  if (!iso) return 'Not active yet';
  if (Date.now() - new Date(iso) < 10 * 60e3) return 'Active now';
  return `Last active ${new Date(iso).toDateString() === new Date().toDateString() ? clock(iso) : fmtTime(iso)}`;
};

const auditRow = (a) => `
  <tr>
    <td class="nowrap">${fmtTime(a.client_created_at)}</td>
    <td>${esc(describeAudit(a))}</td>
    <td>${esc(auditWho(a))}</td>
    <td class="nowrap">${esc(a.ip_address ?? '—')}</td>
  </tr>`;

const activityRow = (a) => `
  <tr>
    <td class="nowrap">${fmtTime(a.client_created_at)}</td>
    <td>${personCell(a.actor)}</td>
    <td><span class="act act-${KIND[a.event_type] ?? 'other'}">${esc(describeActivity(a))}</span></td>
    <td class="nowrap">${esc(a.ip_address ?? '—')}</td>
  </tr>`;

const PERIOD_WORDS = { today: 'today', week: 'this week', month: 'this month' };

function drawPeople() {
  $('activityPeople').innerHTML = people.map((p) => `
    <button type="button" class="person-card${p.id === activityUser ? ' is-on' : ''}" data-user="${esc(p.id)}" aria-pressed="${p.id === activityUser}">
      <span class="person-card-head">${avatar(p)}<span><strong>${esc(p.full_name)}</strong>
        <span>${esc(ROLE_NAMES[p.role] ?? p.role)}${p.is_active ? '' : ' (deactivated)'} · ${esc(lastSeen(p.last_seen))}</span></span></span>
      <span class="person-card-stats">
        <span><b>${Number(p.sales_count).toLocaleString('en-PH')}</b> sale${Number(p.sales_count) === 1 ? '' : 's'}${Number(p.sales_count) ? ` · ${esc(peso(p.sales_amount))}` : ''}</span>
        <span><b>${Number(p.payments_count).toLocaleString('en-PH')}</b> credit payment${Number(p.payments_count) === 1 ? '' : 's'}</span>
        <span><b>${Number(p.actions).toLocaleString('en-PH')}</b> thing${Number(p.actions) === 1 ? '' : 's'} done ${PERIOD_WORDS[auditPeriod]}</span>
      </span>
    </button>`).join('');
  const options = [['', 'Everyone'], ...people.map((p) => [p.id, `${p.full_name} (${ROLE_NAMES[p.role] ?? p.role})`])];
  $('activityPerson').innerHTML = options.map(([v, label]) => `<option value="${esc(v)}">${esc(label)}</option>`).join('');
  $('activityPerson').value = activityUser;
}

function drawAlertCount(n) {
  $('auditAlertCount').hidden = !n;
  $('auditAlertCount').textContent = n ? String(n) : '';
}

function drawActivity(result) {
  const who = people.find((p) => p.id === activityUser);
  renderRows('activityTable', activityRows, activityRow,
    `${who ? `${who.full_name} hasn't done anything` : 'Nothing done'} ${PERIOD_WORDS[auditPeriod]}${$('activitySteps').checked ? '' : ' (besides opening screens)'}.`);
  showMore('activityMoreBtn', result, activityRows.length);
}

function drawAudit(result) {
  renderRows('auditTable', auditRows, auditRow, 'Nothing to review in this period.');
  showMore('auditMoreBtn', result, auditRows.length);
}

const auditFilters = (page) => ({ from: periodStart(auditPeriod), action_type: $('auditType').value, page });
const activityFilters = (page) => ({ from: periodStart(auditPeriod), user_id: activityUser, steps: $('activitySteps').checked || null, page });

export async function renderAudit() {
  $('auditPeriod').querySelectorAll('[data-period]').forEach((b) => b.classList.toggle('active', b.dataset.period === auditPeriod));
  $('auditTab').querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === auditTab));
  $('activityPane').hidden = auditTab !== 'activity';
  $('alertsPane').hidden = auditTab !== 'alerts';
  await flushOutbox().catch(() => {}); // include what was done on this device moments ago
  return auditTab === 'activity' ? loadActivity() : loadAlerts();
}

async function loadActivity() {
  tableMessage('activityTable', 'Loading…');
  showMore('activityMoreBtn', null, 0);
  try {
    const result = await withServerAuth(() => fetchActivity(activityFilters(1)));
    people = result.people ?? [];
    if (activityUser && !people.some((p) => p.id === activityUser)) activityUser = '';
    activityRows = rowsOf(result);
    activityPage = 1;
    drawPeople();
    drawAlertCount(result.alerts);
    drawActivity(result);
  } catch (err) {
    tableMessage('activityTable', `Couldn't load. ${err.message}`);
  }
}

async function loadAlerts() {
  tableMessage('auditTable', 'Loading…');
  showMore('auditMoreBtn', null, 0);
  try {
    const result = await withServerAuth(() => fetchAuditLog(auditFilters(1)));
    auditRows = rowsOf(result);
    auditPage = 1;
    drawAudit(result);
    if (!$('auditType').value) drawAlertCount(result.total);
  } catch (err) {
    tableMessage('auditTable', `Couldn't load. ${err.message}`);
  }
}

$('auditMoreBtn').addEventListener('click', () => loadMore('auditMoreBtn', async () => {
  const result = await withServerAuth(() => fetchAuditLog(auditFilters(auditPage + 1)));
  auditPage = result.current_page;
  auditRows = addPage(auditRows, rowsOf(result));
  drawAudit(result);
}));
$('activityMoreBtn').addEventListener('click', () => loadMore('activityMoreBtn', async () => {
  const result = await withServerAuth(() => fetchActivity(activityFilters(activityPage + 1)));
  activityPage = result.current_page;
  activityRows = addPage(activityRows, rowsOf(result));
  drawActivity(result);
}));

$('auditTab').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-tab]');
  if (!btn || btn.dataset.tab === auditTab) return;
  auditTab = btn.dataset.tab;
  renderAudit();
});
$('auditPeriod').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-period]');
  if (!btn) return;
  auditPeriod = btn.dataset.period;
  renderAudit();
});
$('auditType').addEventListener('change', renderAudit);
// A person's card (again: everyone), or the same choice from the list
$('activityPeople').addEventListener('click', (e) => {
  const card = e.target.closest('[data-user]');
  if (!card) return;
  activityUser = card.dataset.user === activityUser ? '' : card.dataset.user;
  loadActivity();
});
$('activityPerson').addEventListener('change', () => {
  activityUser = $('activityPerson').value;
  loadActivity();
});
$('activitySteps').addEventListener('change', loadActivity);

$('auditDownloadBtn').addEventListener('click', () => {
  downloadCsv(`audit-log-${new Date().toISOString().slice(0, 10)}.csv`, [
    ['Time', 'What happened', 'Who', 'From', 'Kind'],
    ...auditRows.map((a) => [fmtDateTime(a.client_created_at), describeAudit(a), auditWho(a), a.ip_address ?? '', a.action_type]),
  ]);
});
$('activityDownloadBtn').addEventListener('click', () => {
  const who = people.find((p) => p.id === activityUser)?.full_name.toLowerCase().replace(/[^a-z0-9]+/g, '-') ?? 'everyone';
  downloadCsv(`activity-${who}-${new Date().toISOString().slice(0, 10)}.csv`, [
    ['Time', 'Who', 'Role', 'What they did', 'From', 'Kind'],
    ...activityRows.map((a) => [fmtDateTime(a.client_created_at), a.actor?.full_name ?? '', ROLE_NAMES[a.actor?.role] ?? '', describeActivity(a), a.ip_address ?? '', a.event_type]),
  ]);
});
