// main.js — startup, sign-in (clock in), the menu, sign-out (break or end of
// shift), and Sync now.

import { isDark, toggleTheme } from './theme.js'; // first: the colours are set before anything is drawn
import { db, getTerminalId, getOpenShift, getSyncMeta, setSyncMeta } from './local-db.js';
import { verifyStaffLogin } from './input-handler.js';
import {
  startSyncWorker, pullCatalog, forceFullSync, flushOutbox, retryFailedOutbox, openShift, closeShift,
  forgetServerLogin, recordFailedSignIn, serverConfigured, fetchOwners, requestLogin, saveServerLogin,
} from './sync-worker.js';
import { verifyTotp } from './totp.js';
import { session, setSession, log, connectToServer } from './session.js';
import { $, esc, icon, peso, fmtTime, initials, sanitizeDecimal, keepDecimal, hydrateIcons, setStatus, openModal, closeModal, showPrompt, toast, slidingHighlight } from './ui.js';
import { renderBilling, clearCart, cancelCheckout } from './billing.js';
import { renderCredit } from './credit.js';
import { renderDashboard } from './dashboard.js';
import { renderReports } from './reports.js';
import { renderStock, renderMaterialRequests } from './inventory.js';
import { renderSales, renderShifts, renderReturns, renderStaff, renderAudit } from './admin.js';
import { startVoidAlerts, stopVoidAlerts } from './voids.js';

// Never inside another site's page, where a hidden frame could trick someone
// into tapping (clickjacking). GitHub Pages can't send the header that would
// forbid it, so the app refuses to start instead.
if (window.top !== window.self) {
  document.body.replaceChildren();
  throw new Error('Open the POS directly, not inside another page.');
}

// Two roles: cashiers sell; owners also run the store screens.
const EVERYONE = ['cashier', 'owner'];
const OWNER = ['owner'];

// What each role sees in the menu. Display only: the server checks the role
// on every call, whatever this menu shows.
const NAV = [
  { items: [
    { key: 'dashboard', label: 'Dashboard', icon: 'dashboard', roles: OWNER, render: renderDashboard,
      help: 'How the store is doing: sales, money owed to you, stock value, and who is working.' },
  ] },
  { section: 'Daily work', items: [
    { key: 'billing', label: 'Sell', icon: 'cart', roles: EVERYONE, render: renderBilling,
      help: 'Scan, search, or tap items to add them, then Charge. Search works in English or Bisaya (kabilya, tubo, lansang). You can sell more than is in stock: the rest goes on order and comes off the next stock that arrives. Customers can pay cash, GCash/PayMaya, or on credit (utang). Prices shown are final. Every sale goes to the pick lists so the stockroom can get the items ready. With a second monitor facing the customer, the screen button beside the order opens the customer screen there.' },
    { key: 'credit', label: 'Credit (utang)', icon: 'wallet', roles: EVERYONE, render: renderCredit,
      help: 'Customers who bought on credit and how much each one still owes. Record a payment when they pay. If they hand over more cash than they owe, the balance is paid off and the change to give back is shown.' },
    { key: 'materialRequests', label: 'Pick lists', icon: 'clipboard', roles: EVERYONE, render: renderMaterialRequests,
      help: 'What the stockroom has to get ready. Every sale shows up here on its own, with the Ref no. from its slip. Tap Print for a pick slip to work from, and Mark picked up once the customer has the items. Items marked waiting for stock were sold on order: hand them over when the stock arrives. You can also send a list without charging, for a big order or a delivery.' },
    { key: 'returns', label: 'Returns', icon: 'undo', roles: EVERYONE, render: renderReturns,
      help: "A customer brings items back. Type the Ref no. from their slip (or pick one of this till's sales today), say how many of each come back and whether they're good or damaged, and what the customer gets: cash back, the amount off their utang, or the same item again. A cashier needs an owner to approve with their password. Good items go back on sale; damaged ones are kept apart. Needs the internet." },
  ] },
  { section: 'Store', items: [
    { key: 'stock', label: 'Stock', icon: 'box', roles: OWNER, render: renderStock,
      help: 'Every item, how many are in the store and the warehouse, and what that stock is worth. Tap Edit to change a price or a count. For a new kind of item, New item can add a category too. Counts never go below 0: an item sold with no stock left shows how many are on order, and stock that comes in (a delivery, a higher count, a return) goes to those orders first.' },
    { key: 'sales', label: 'Sales', icon: 'bag', roles: OWNER, render: renderSales,
      help: 'Every sale, with its items and how it was paid. Tap a sale to see it. To void one, a second owner has to approve within 10 minutes, or the sale stays as it is.' },
    { key: 'reports', label: 'Sales report', icon: 'chart', roles: OWNER, render: renderReports,
      help: 'What sold and for how much in a day, week, month, or year: the best sellers, how customers paid, sales by category and by staff, and the busiest hours. The arrows go back to earlier ones. Download saves it all as a spreadsheet.' },
    { key: 'shifts', label: 'Shifts', icon: 'clock', roles: OWNER, render: renderShifts,
      help: 'When each person clocked in and out, what they sold, any cash difference, and everything they did. Tap a shift to see its timeline.' },
    { key: 'staff', label: 'Staff', icon: 'users', roles: OWNER, render: renderStaff,
      help: 'Add staff, change a name, role, or password, and turn on two-factor login for owners.' },
    { key: 'audit', label: 'Audit log', icon: 'shield', roles: OWNER, render: renderAudit,
      help: "Everyone's activity: what each person did and when, cashiers and owners alike: signing in, breaks, sales, credit payments, voids, returns, deliveries, price and stock changes, and staff changes. Tap a person to see only theirs. Needs a look: wrong passwords at sign-in, cash differences, voided sales, items sold beyond the stock count, and devices with a wrong clock. Download keeps a copy for your records." },
  ] },
];

const SCREENS = NAV.flatMap((group) => group.items);
const viewId = (key) => `view${key[0].toUpperCase()}${key.slice(1)}`;
// Just the time for today; the date too for a shift left open since an earlier day.
const since = (iso) => (new Date(iso).toDateString() === new Date().toDateString()
  ? new Date(iso).toLocaleTimeString('en-PH', { hour: 'numeric', minute: '2-digit' })
  : fmtTime(iso));

let activeView = null;
let selectedUser = null;
let pin = '';
let stage = 'pin'; // 'pin', then 'totp' for an owner with two-factor login on
let checking = false;
let typedPassword = null; // the sign-in password, handed to the session for the server login

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

async function boot() {
  hydrateIcons();
  buildKeypad();
  // Choices that glide: Today / This week / ..., payment methods, the menu.
  document.querySelectorAll('.segmented, .pay-methods, .nav').forEach((el) => slidingHighlight(el));
  document.querySelectorAll('.choice-row').forEach((el) => slidingHighlight(el, '.choice:has(input:checked)'));

  if (!serverConfigured) toast("This copy of the app wasn't built with its server address, so it can't sync.", 'error');

  let online = null;
  let unsynced = 0;
  const drawStatus = () => {
    $('statusLabel').textContent = `${online ? 'Online' : online === false ? 'Offline' : 'Checking…'}${unsynced ? ` · ${unsynced} not synced` : ''}`;
    $('statusPill').classList.toggle('offline', online === false);
    $('statusPill').classList.toggle('attention', unsynced > 0);
  };
  startSyncWorker({
    onStatusChange: (now) => {
      online = now;
      drawStatus();
    },
    onUnsynced: async (ids) => {
      // Once per record: not again after a reload, or a Sync now that didn't get it through.
      // The status pill keeps showing the count meanwhile.
      const warned = await getSyncMeta('unsynced_warned', []);
      if (ids.some((id) => !warned.includes(id))) toast(`${ids.length} record${ids.length === 1 ? '' : 's'} couldn't be saved on the server. Tap Sync now; if it stays, tell an owner.`, 'error');
      await setSyncMeta('unsynced_warned', await db.outbox_queue.where('id').anyOf([...warned, ...ids]).primaryKeys());
      unsynced = ids.length;
      drawStatus();
    },
    onNeedsProvisioning: () => tillNotConnected({ fromSync: true }),
  });

  await pullCatalog().catch(() => {});
  // One known account (or none) almost always means an incomplete first sync.
  if ((await db.users.count()) <= 1) await forceFullSync().catch(() => {});

  // A refresh keeps the person signed in, unless the account was deactivated
  // meanwhile, or the till sat unused longer than the screen lock allows
  // (closed overnight, say): then they sign in again and their shift is
  // still open.
  const savedId = await getSyncMeta('current_user_id');
  const saved = savedId ? await db.users.get(savedId) : null;
  const recent = Date.now() - (await getSyncMeta('last_active_at', 0)) < IDLE_LOCK_MINUTES * 60_000;
  if (saved && saved.is_active !== false && recent) return enterApp(saved, 'session_resumed');
  if (savedId) await setSyncMeta('current_user_id', null);
  await renderStaffGrid();
}

// ---------------------------------------------------------------------------
// No key to type: a till is connected to the server when an owner signs in on
// it (pos_login sends its key). When the server stops taking a till's key
// (an owner retired it, say), sales and everything else stay on the device
// and go up once an owner signs in on it again.
// ---------------------------------------------------------------------------

const NOT_CONNECTED = "This till isn't connected to the server, so sales are kept here and not sent yet. An owner signing in on it connects it again. Nothing is lost.";
let notConnectedAt = 0;

// Sync notices every 15 seconds: said then at most every 10 minutes.
async function tillNotConnected({ fromSync = false } = {}) {
  if (!(await db.users.count())) return; // a new till: its sign-in screen already says an owner sets it up
  if (fromSync && Date.now() - notConnectedAt < 10 * 60_000) return;
  notConnectedAt = Date.now();
  toast(NOT_CONNECTED, 'error');
}

// ---------------------------------------------------------------------------
// Sign-in. The password is checked offline against this device's synced PIN
// hashes. Owners use 6 digits, plus an authenticator code if two-factor is
// on, which only the server can check (it alone has the secret). A till not
// set up yet has no staff list: it shows the owners' names from the server,
// and one of them signs in online to set it up.
// ---------------------------------------------------------------------------

let setupOwners = new Map(); // id -> owner, while this till has no staff list

async function renderStaffGrid() {
  let users = await db.users.filter((u) => u.is_active !== false).sortBy('full_name');
  setupOwners = new Map();
  if (!users.length && serverConfigured) {
    users = await fetchOwners().catch(() => []);
    setupOwners = new Map(users.map((u) => [u.id, u]));
  }
  $('loginHint').textContent = setupOwners.size ? 'An owner signs in once to set up this till' : 'Tap your name to start your shift';
  $('staffGrid').innerHTML = users.length
    ? users.map((u) => `
        <button type="button" class="staff-card" data-id="${esc(u.id)}">
          <span class="avatar${u.role === 'owner' ? ' avatar-accent' : ''}">${esc(initials(u.full_name))}</span>
          <span class="staff-name">${esc(u.full_name)}</span>
          <span class="staff-role">${esc(u.role)}</span>
        </button>`).join('')
    : '<p class="empty-note">No staff on this device yet. Connect to the internet, then tap Sync staff list.</p>';
}

$('staffGrid').addEventListener('click', async (e) => {
  const card = e.target.closest('[data-id]');
  const user = card && (await db.users.get(card.dataset.id) ?? setupOwners.get(card.dataset.id));
  if (user) openPinPad(user);
});

const pinLength = () => (stage === 'totp' || selectedUser?.role === 'owner' ? 6 : 4);

function openPinPad(user) {
  selectedUser = user;
  stage = 'pin';
  pin = '';
  $('staffPicker').hidden = $('loginHint').hidden = true;
  $('pinPad').hidden = false;
  $('pinAv').textContent = initials(user.full_name);
  $('pinAv').classList.toggle('avatar-accent', user.role === 'owner');
  $('pinName').textContent = user.full_name;
  $('pinPrompt').textContent = `Enter your ${pinLength()}-digit password`;
  $('loginError').textContent = '';
  renderPinDots();
}

function closePinPad() {
  selectedUser = null;
  stage = 'pin';
  pin = '';
  typedPassword = null;
  $('pinPad').hidden = true;
  $('staffPicker').hidden = $('loginHint').hidden = false;
}

function renderPinDots() {
  $('pinDots').innerHTML = Array.from({ length: pinLength() }, (_, i) => `<span${i < pin.length ? ' class="filled"' : ''}></span>`).join('');
}

function buildKeypad() {
  $('keypad').innerHTML = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'clear', '0', 'back'].map((key) => {
    if (key === 'clear') return '<button type="button" class="key-text" data-key="clear">Clear</button>';
    if (key === 'back') return `<button type="button" class="key-text" data-key="back" aria-label="Delete">${icon('backspace')}</button>`;
    return `<button type="button" data-key="${key}">${key}</button>`;
  }).join('');
}

async function pressKey(key) {
  if (checking) return;
  if (key === 'clear') pin = '';
  else if (key === 'back') pin = pin.slice(0, -1);
  else if (pin.length < pinLength()) pin += key;
  renderPinDots();
  if (pin.length < pinLength()) return;

  checking = true;
  try {
    if (stage === 'pin') await checkPin();
    else await checkTotp();
  } finally {
    checking = false;
  }
}

async function checkPin() {
  if (setupOwners.has(selectedUser.id)) {
    typedPassword = pin;
    return setUpTill();
  }
  const { approved, user, locked } = await verifyStaffLogin(selectedUser.id, pin);
  if (!approved) {
    recordFailedSignIn({ user_id: selectedUser.id, step: 'password', locked: !!locked }).catch(() => {});
    return loginFailed(locked ? 'Too many tries. Wait a minute, then try again.' : 'Wrong password. Try again.');
  }
  typedPassword = pin; // before a two-factor step reuses the keypad

  if (user.role === 'owner' && user.totp_enabled) return askForCode();
  await signIn(user);
}

function askForCode() {
  stage = 'totp';
  pin = '';
  $('pinPrompt').textContent = 'Enter the 6-digit code from your authenticator app';
  $('loginError').textContent = '';
  renderPinDots();
}

// An owner setting up this till signs in online: the server checks the
// password (and code), sends the till's key, then the staff list comes down.
async function setUpTill(code = null) {
  try {
    const login = await requestLogin(selectedUser.id, typedPassword, code);
    await forceFullSync();
    const user = await db.users.get(selectedUser.id);
    if (!user) return loginFailed("The staff list didn't download. Tap Back, then try again.");
    setupOwners = new Map();
    toast('This till is set up and connected.');
    return signIn(user, login.token);
  } catch (err) {
    if (err.body?.code_required) return askForCode();
    return loginFailed(err.offline ? 'Setting up this till needs the internet once. Connect, then try again.' : err.message);
  }
}

// The server checks the code (wrong ones count toward its lock and go on the
// Audit log), and the same call connects this person to it. With no internet
// they can still sign in to sell; owner screens ask for a code once it's back.
async function checkTotp() {
  const code = pin;
  if (setupOwners.has(selectedUser.id)) return setUpTill(code);
  try {
    const login = await requestLogin(selectedUser.id, typedPassword, code);
    // A server not yet updated doesn't check codes: this device does, as it
    // used to, while it still has the secret.
    if (!login.two_factor_checked && !(selectedUser.totp_secret && await verifyTotp(selectedUser.totp_secret, code))) {
      recordFailedSignIn({ user_id: selectedUser.id, step: 'code' }).catch(() => {});
      return loginFailed('That code did not match. Try again.');
    }
    return signIn(selectedUser, login.token);
  } catch (err) {
    if (err.offline) {
      toast('No internet: your authenticator code will be checked when you open an owner screen.');
      return signIn(selectedUser);
    }
    return loginFailed(err.message); // a wrong code, or too many tries
  }
}

function loginFailed(message) {
  pin = '';
  renderPinDots();
  $('loginError').textContent = message;
  $('pinDots').classList.remove('shake');
  void $('pinDots').offsetWidth; // restart the animation
  $('pinDots').classList.add('shake');
}

// token: a server sign-in already made with the password and code.
async function signIn(user, token = null) {
  const password = typedPassword;
  typedPassword = null;
  await forgetServerLogin(); // never act on the server as the previous person
  if (token) await saveServerLogin(token);
  await setSyncMeta('current_user_id', user.id);
  await setSyncMeta('last_active_at', Date.now());
  closePinPad();
  await enterApp(user, 'login', password, { connected: !!token });
}

$('keypad').addEventListener('click', (e) => {
  const key = e.target.closest('[data-key]')?.dataset.key;
  if (key) pressKey(key);
});
$('pinBack').addEventListener('click', closePinPad);

// A physical keyboard works on the PIN pad too.
document.addEventListener('keydown', (e) => {
  if ($('loginScreen').hidden || $('pinPad').hidden || document.querySelector('.overlay:not([hidden])')) return;
  if (/^\d$/.test(e.key)) pressKey(e.key);
  else if (e.key === 'Backspace') pressKey('back');
  else if (e.key === 'Escape') closePinPad();
});

// ---------------------------------------------------------------------------
// Clock in: signing in resumes this person's open shift on this terminal, or
// starts a new one with the cash that's in the drawer.
// ---------------------------------------------------------------------------

async function enterApp(user, logEvent, password = null, { connected = false } = {}) {
  $('loginScreen').hidden = true;
  $('appShell').hidden = false;
  $('sideName').textContent = user.full_name;
  $('sideAv').textContent = initials(user.full_name);
  $('sideAv').classList.toggle('avatar-accent', user.role === 'owner');

  const terminalId = await getTerminalId();
  let shift = await getOpenShift(terminalId, user.id);
  // A shift is one day's work: one left open from an earlier day (never
  // ended) doesn't carry on. Today starts with a count like any other day.
  const stale = shift && new Date(shift.started_at).toDateString() !== new Date().toDateString() ? shift : null;
  const resumed = !!shift && !stale;
  if (!resumed) {
    // A blind count: no amount is suggested, so what's entered is what was counted.
    // Nothing can be sold until it's done: there's no Cancel, and Escape does nothing.
    const cash = await showPrompt(`Hi, ${user.full_name.split(' ')[0]}! Start your shift`, {
      message: stale
        ? `Your shift from ${new Date(stale.started_at).toLocaleDateString('en-PH', { month: 'long', day: 'numeric' })} was never ended. Count all the money in the drawer and enter the total: this ends that shift and starts today's.`
        : 'Count all the money in the drawer and enter the total (0 if it is empty).',
      placeholder: '0.00',
      inputmode: 'decimal',
      confirmLabel: 'Start shift',
      cancelLabel: null,
      onConfirm: (value) => (sanitizeDecimal(value).trim() ? null : 'Enter the amount you counted (0 if the drawer is empty).'),
    });
    const counted = Number(sanitizeDecimal(cash)) || 0;
    if (stale) await closeShift({ shift_id: stale.id, counted_cash: counted });
    await openShift({ cashier_id: user.id, opening_cash: counted });
    shift = await getOpenShift(terminalId, user.id);
  }

  setSession(user, shift.id, password);
  // Ready for screens that read the server, so there's no second password prompt.
  const ready = connected ? Promise.resolve(true) : password ? connectToServer() : Promise.resolve();
  if (resumed) log(logEvent); // a new shift already logs its own clock-in
  $('sideShift').textContent = `On shift since ${since(shift.started_at)}`;
  renderNav();
  showView(user.role === 'cashier' ? 'billing' : 'dashboard');
  ready.then(startVoidAlerts); // owners: voids waiting for their yes
}

function renderNav() {
  const { role } = session.user;
  $('navItems').innerHTML = NAV.map(({ section, items }) => {
    const visible = items.filter((item) => item.roles.includes(role));
    if (!visible.length) return '';
    return `${section ? `<p class="nav-section">${section}</p>` : ''}${visible.map((item) => `
      <button type="button" class="nav-item" data-view="${item.key}" title="${item.label}">${icon(item.icon)}<span class="nav-label">${item.label}</span></button>`).join('')}`;
  }).join('');
}

function showView(key) {
  const screen = SCREENS.find((s) => s.key === key);
  activeView = key;
  document.querySelectorAll('.view').forEach((el) => { el.hidden = el.id !== viewId(key); });
  $('navItems').querySelectorAll('[data-view]').forEach((btn) => btn.classList.toggle('active', btn.dataset.view === key));
  $('viewTitle').textContent = screen.label;
  $('pageHelpPop').textContent = screen.help;
  $('content').scrollTop = 0;
  screen.render();
}

$('navItems').addEventListener('click', (e) => {
  const key = e.target.closest('[data-view]')?.dataset.view;
  if (!key) return;
  setMenu(false);
  if (key === activeView) return;
  showView(key);
  log('view_opened', { entity_type: 'view', details: { view: key } });
});

// Phones: the menu slides in from the left, opened by the button at the top
// (style.css keeps it in place on wider screens). Picking a screen, tapping
// beside the menu, or Escape closes it.
function setMenu(open) {
  $('appShell').classList.toggle('nav-open', open);
  $('menuBtn').setAttribute('aria-expanded', String(open));
}

$('menuBtn').addEventListener('click', () => setMenu(!$('appShell').classList.contains('nav-open')));
$('navBackdrop').addEventListener('click', () => setMenu(false));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && $('appShell').classList.contains('nav-open')) setMenu(false);
});

// Dark mode on or off, for this device (theme.js): a switch in the menu,
// and a sun/moon button on the sign-in screen showing the look it switches to.
function drawThemeBtn() {
  const dark = isDark();
  $('themeBtn').setAttribute('aria-checked', String(dark));
  $('themeBtn').title = `Dark mode: ${dark ? 'on' : 'off'}`;
  $('loginThemeBtn').setAttribute('aria-checked', String(dark));
  $('loginThemeBtn').innerHTML = icon(dark ? 'sun' : 'moon');
  $('loginThemeBtn').title = dark ? 'Switch to light mode' : 'Switch to dark mode';
}
for (const id of ['themeBtn', 'loginThemeBtn']) {
  $(id).addEventListener('click', () => {
    toggleTheme();
    drawThemeBtn();
  });
}
drawThemeBtn();

// ---------------------------------------------------------------------------
// Sign out: a break keeps the shift open; ending it is a blind cash count
// (the expected amount only shows after the count is entered).
// ---------------------------------------------------------------------------

async function signOut() {
  stopVoidAlerts();
  await forgetServerLogin();
  await setSyncMeta('current_user_id', null);
  setSession(null, null);
  clearCart();
  setMenu(false);
  activeView = null;
  $('appShell').hidden = true;
  $('loginScreen').hidden = false;
  await renderStaffGrid();
}

$('logoutBtn').addEventListener('click', () => {
  setMenu(false);
  openModal('signOutOverlay');
});

$('takeBreakBtn').addEventListener('click', async () => {
  closeModal('signOutOverlay');
  log('screen_locked');
  await signOut();
});

// A till left alone locks itself after IDLE_LOCK_MINUTES with no tap, key or
// scan, the same as Take a break: the shift stays open and the next person
// signs in with their own password. Anything half done is closed first;
// nothing is charged.
const IDLE_LOCK_MINUTES = 10;
let lastInput = Date.now();
let lastSaved = 0;
for (const type of ['pointerdown', 'keydown']) {
  document.addEventListener(type, () => {
    lastInput = Date.now();
    // Kept on the device too (every 30 seconds at most), for the check at startup.
    if (session.user && lastInput - lastSaved > 30_000) {
      lastSaved = lastInput;
      setSyncMeta('last_active_at', lastInput).catch(() => {});
    }
  }, { capture: true, passive: true });
}

setInterval(async () => {
  if (!session.user || Date.now() - lastInput < IDLE_LOCK_MINUTES * 60_000) return;
  lastInput = Date.now();
  cancelCheckout();
  [...document.querySelectorAll('.overlay:not([hidden])')].reverse().forEach((overlay) => {
    const close = overlay.querySelector('[data-close]');
    if (close) close.click();
    else overlay.hidden = true;
  });
  log('screen_locked', { details: { reason: 'idle' } });
  await signOut();
  toast(`Locked after ${IDLE_LOCK_MINUTES} minutes without use. The shift is still open.`);
}, 30_000);

$('endShiftBtn').addEventListener('click', async () => {
  closeModal('signOutOverlay');
  await pullCatalog().catch(() => {}); // learns of voids approved elsewhere, so they leave the count
  $('countedCash').value = '';
  setStatus('countStatus');
  $('countStep').hidden = false;
  $('resultStep').hidden = true;
  openModal('endShiftOverlay');
});

$('countedCash').addEventListener('input', (e) => keepDecimal(e.target));
$('countedCash').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('countSubmitBtn').click(); });

$('countSubmitBtn').addEventListener('click', async () => {
  const raw = $('countedCash').value.trim();
  if (!raw) return setStatus('countStatus', 'Enter the amount you counted (0 if the drawer is empty).', 'err');

  $('countSubmitBtn').disabled = true;
  try {
    const shift = await closeShift({ shift_id: session.shiftId, counted_cash: Number(raw) });
    const diff = shift.cash_discrepancy;
    const verdict = diff === 0 ? ['Exact', 'text-ok'] : diff < 0 ? [`Short by ${peso(-diff)}`, 'text-bad'] : [`Over by ${peso(diff)}`, 'text-bad'];
    $('shiftResult').innerHTML = `
      <dt>Should be in the drawer</dt><dd>${peso(shift.expected_cash)}</dd>
      <dt>You counted</dt><dd>${peso(shift.counted_cash)}</dd>
      <dt>Difference</dt><dd class="${verdict[1]}">${verdict[0]}</dd>`;
    $('countStep').hidden = true;
    $('resultStep').hidden = false;
    $('resultDoneBtn').focus();
  } finally {
    $('countSubmitBtn').disabled = false;
  }
});

// Escape or Cancel: before the count, just closes; after it, the shift is
// already over, so it finishes signing out.
$('endShiftOverlay').querySelector('[data-close]').addEventListener('click', () => {
  if (!$('resultStep').hidden) $('resultDoneBtn').click();
});

$('resultDoneBtn').addEventListener('click', async () => {
  closeModal('endShiftOverlay');
  await signOut();
});

// ---------------------------------------------------------------------------
// Sync now: retries anything stuck, pushes what's waiting, and re-downloads
// the whole catalog. Works from the sign-in screen too.
// ---------------------------------------------------------------------------

async function syncNow() {
  const buttons = [$('syncNowBtn'), $('syncNowLoginBtn')];
  buttons.forEach((b) => { b.disabled = true; b.classList.add('is-busy'); });

  try {
    await retryFailedOutbox();
    await flushOutbox();
    if (await forceFullSync()) {
      const [items, staff] = await Promise.all([db.products.count(), db.users.count()]);
      toast(`Synced. This device has ${items} items and ${staff} staff accounts.`);
    } else {
      await tillNotConnected();
    }

    if (session.user) await SCREENS.find((s) => s.key === activeView)?.render();
    else await renderStaffGrid();
  } catch (err) {
    toast(`Could not sync. ${err.message || 'Unknown error.'}`, 'error');
  } finally {
    buttons.forEach((b) => { b.disabled = false; b.classList.remove('is-busy'); });
  }
}

$('syncNowBtn').addEventListener('click', syncNow);
$('syncNowLoginBtn').addEventListener('click', syncNow);

// The published app keeps a copy of itself, so it still opens with the
// internet down (public/sw.js). Not in development, where files change.
if ('serviceWorker' in navigator && import.meta.env.PROD) navigator.serviceWorker.register('./sw.js').catch(() => {});

boot();
