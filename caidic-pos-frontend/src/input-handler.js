// input-handler.js — barcode scanner detection, catalog lookups, and the
// offline PIN check. Everything here reads this device's own copy of the
// catalog, so none of it needs the internet.

import bcrypt from 'bcryptjs';
import { db, getSyncMeta, setSyncMeta } from './local-db.js';

// A missing is_active counts as active; only an explicit false hides an item.
const isSellable = (p) => p?.is_active !== false;

// ---------------------------------------------------------------------------
// Barcode scanner. A HID scanner "types" very fast and ends with Enter.
// Keystrokes aimed at a form field are ignored, so typing a code into a field
// and pressing Enter is never mistaken for a scan.
// ---------------------------------------------------------------------------

const SCANNER_MAX_INTERVAL_MS = 50;
const SCANNER_MIN_LENGTH = 6;

const isField = (el) => el && (['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) || el.isContentEditable);

export function attachScannerListener(onScan) {
  let buffer = '';
  let lastKeyTime = 0;

  document.addEventListener('keydown', (event) => {
    if (isField(event.target)) return;

    const now = performance.now();
    const gap = now - lastKeyTime;
    lastKeyTime = now;

    if (event.key === 'Enter') {
      if (buffer.length >= SCANNER_MIN_LENGTH) {
        event.preventDefault();
        onScan(buffer);
      }
      buffer = '';
      return;
    }

    if (event.key.length !== 1) return;
    buffer = gap <= SCANNER_MAX_INTERVAL_MS ? buffer + event.key : event.key;
  }, true);
}

// ---------------------------------------------------------------------------
// Catalog lookups
// ---------------------------------------------------------------------------

// Bisaya (Cebuano) words, and other names staff use, for what the item names
// say in English, so a search works either way: "kabilya 10mm" finds Rebar
// 10mm. lansang also finds the CWN, and sin, yero or atop the roofing sheets
// named by brand. A meaning with a space on each side must be a whole word
// (" pe " is PE, not the end of "pipe").
const ROOFING = ['roofing', 'sheet', 'lume', 'tamaraw'];
const GI = [' gi ', 'galvanized'];
const BISAYA = {
  semento: ['cement'], cemento: ['cement'], kabilya: ['rebar'], tubo: ['pipe', 'tube'], siko: ['elbow'],
  lansang: ['nail', 'cwn'], payong: ['umbrella'], alambre: ['wire'], sin: ROOFING, yero: ROOFING, atop: ROOFING,
  lababo: ['wash basin'], inidoro: ['toilet'], inodoro: ['toilet'], yahong: ['bowl'], pultahan: ['door'], trapal: ['tarpaulin'],
  dugtong: ['coupling'], polyethylene: [' pe '], gi: GI, galvanized: GI, iron: GI, dressing: ['island adhesive'],
  baga: ['thick'], nipis: ['thin'], dako: ['large'], gamay: ['small'],
  pula: ['red'], asul: ['blue'], berde: ['green'], puti: ['white'], itom: ['black'], dalag: ['yellow'],
};
// Cebuano links words with nga ("tubo nga PE": a PE pipe) and sa ("dugtong sa
// tubo": a pipe's joint, the joint being the item). So after the first word,
// nga is skipped, and so is sa with the word after it.
const skipped = (word, i, words) => i > 0 && (word === 'nga' || word === 'sa' || (i > 1 && words[i - 1] === 'sa'));
// Bisaya spells e/i and o/u either way (kabelya, kabilya), so they count as one.
const fold = (word) => word.replace(/e/g, 'i').replace(/o/g, 'u');
const BISAYA_FOLDED = Object.entries(BISAYA).map(([word, means]) => [fold(word), means]);

// Whether a text fits the search: every word of it has to be there, in any
// order. A Bisaya word, or the start of one while it's still being typed, also
// counts as its English meaning.
export function searchMatcher(query) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean).filter((word, i, all) => !skipped(word, i, all)).map((word) => [word,
    ...BISAYA_FOLDED.filter(([bisaya]) => bisaya.startsWith(fold(word))).flatMap(([, means]) => means)]);
  return (text) => {
    const haystack = ` ${text.toLowerCase()} `;
    return words.every((alternatives) => alternatives.some((alt) => haystack.includes(alt)));
  };
}

export async function searchProducts(query, limit = 20) {
  const raw = query.trim();
  if (!raw) return [];
  const isMatch = searchMatcher(raw);

  const matches = await db.products
    .filter((p) => isSellable(p) && (isMatch(`${p.name ?? ''} ${p.sku ?? ''}`) || p.barcode === raw))
    .toArray();

  return matches.sort((a, b) => (a.name ?? '').localeCompare(b.name ?? '')).slice(0, limit);
}

// Exact barcode, then exact SKU — what a scan or a typed code should hit.
export async function findExactProduct(code) {
  const c = code.trim();
  if (!c) return null;
  const product = (await db.products.where('barcode').equals(c).first())
    ?? (await db.products.where('sku').equalsIgnoreCase(c).first());
  return isSellable(product) ? product : null;
}

// A fresh cart line for one unit of a product, with the details the checkout
// and the printed slip need snapshotted at the moment it was added.
export async function makeCartLine(productId) {
  const product = await db.products.get(productId);
  if (!product || !isSellable(product)) return null;

  const category = product.category_id ? await db.categories.get(product.category_id) : null;
  const price = Number(product.unit_price);
  // Store and warehouse, on this device's copy: whatever is sold beyond this goes on order.
  const batches = await db.stock_batches.where('product_id').equals(product.id).toArray();
  const inStock = Math.round(batches.reduce((sum, b) => sum + Math.max(0, b.qty_good_remaining), 0) * 1000) / 1000;

  return {
    product_id: product.id,
    sku_snapshot: product.sku,
    name_snapshot: product.name,
    category_name: category?.name ?? 'Uncategorized',
    unit_price_snapshot: price,
    unit_snapshot: product.unit,
    quantity: 1,
    line_discount: 0,
    line_total: price,
    in_stock: inStock,
  };
}

// ---------------------------------------------------------------------------
// Staff login — fully offline on purpose, so the till opens even when the
// store's internet is down. Checks the PIN against the bcrypt hash synced in
// the last catalog pull. It only unlocks this screen; server-gated actions
// ask for the PIN again (see session.js).
// ---------------------------------------------------------------------------

// Five wrong in a row lock the account on this device for a minute, then the
// count starts over (the same rule as the server). The counts are kept on the
// device, so reloading the page doesn't start them over.
const MAX_LOGIN_ATTEMPTS = 5;
const LOGIN_LOCKOUT_MS = 60_000;

export async function verifyStaffLogin(userId, pin) {
  const now = Date.now();
  const user = await db.users.get(userId);
  if (!user || user.is_active === false) return { approved: false, user: null };

  const attempts = await getSyncMeta('sign_in_attempts', {}); // user id -> { count, lockedUntil }
  const state = attempts[userId];
  if (state?.lockedUntil > now) return { approved: false, user: null, locked: true };

  if (await bcrypt.compare(pin, user.pin_hash)) {
    if (state) {
      delete attempts[userId];
      await setSyncMeta('sign_in_attempts', attempts);
    }
    return { approved: true, user };
  }

  const count = (state?.lockedUntil ? 0 : state?.count ?? 0) + 1;
  attempts[userId] = { count, lockedUntil: count >= MAX_LOGIN_ATTEMPTS ? now + LOGIN_LOCKOUT_MS : null };
  await setSyncMeta('sign_in_attempts', attempts);
  return { approved: false, user: null, locked: count >= MAX_LOGIN_ATTEMPTS };
}
