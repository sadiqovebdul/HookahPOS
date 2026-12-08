// In-memory database + incremental persistence to the local SQLite server.
//
// Pages mutate records in place and then call put()/del()/touchSettings(); only
// the changed records are sent to /api/sync, guarded by a revision counter so a
// second window can never overwrite newer data.
import { uid } from "./util.js";

export const COLLS = ["products", "customers", "suppliers", "sales", "returns", "payments", "purchases", "adjustments", "shifts", "expenses", "orders", "audit", "costs"];
const LEGACY_KEY = "hookah_pos_local_v1";

export const DEFAULT_CATEGORIES = [
  "Кальяны", "Колбы", "Чаши", "Шланги и мундштуки", "Табак", "Угли", "Фольга и аксессуары", "Щипцы и инструменты", "Жидкости и смеси", "Прочее",
];

export function defaultSettings() {
  return {
    rates: { AZN: 1, USD: 1.7, EUR: 1.85 },
    defaultCurrency: "AZN",
    defaultPaymentMethod: "cash",
    showLowStockAlert: true,
    showDaySummary: true,
    lowStockThreshold: 3,
    storeName: "Hookah POS",
    storeAddress: "",
    storePhone: "",
    storeTaxId: "",
    receiptFooter: "Спасибо за покупку!",
    receiptNonFiscal: true,
    paperWidth: 80,
    confirmSale: false,
    autoPrintReceipt: false,
    requireShift: true,
    allowOversell: false,
    costMethod: "avg",
    maxCashierDiscount: 10,
    deadStockDays: 60,
    categories: DEFAULT_CATEGORIES.slice(),
    loginRequired: false,
    users: [],
    barcodeSeq: 0,
  };
}

export const db = { settings: defaultSettings() };
for (const c of COLLS) db[c] = [];
const index = {};
for (const c of COLLS) index[c] = new Map();

let rev = 0;
const dirty = {};
const removed = {};
for (const c of COLLS) {
  dirty[c] = new Set();
  removed[c] = new Set();
}
let settingsDirty = false;
let status = "saved"; // saved | saving | error | conflict
const listeners = new Set();
export const onStatus = (fn) => (listeners.add(fn), () => listeners.delete(fn));
export const getStatus = () => status;
function setStatus(s) {
  status = s;
  listeners.forEach((f) => f(s));
}
export const hasUnsaved = () => settingsDirty || COLLS.some((c) => dirty[c].size || removed[c].size);

/* ---------------- reading ---------------- */
export const get = (coll, id) => index[coll].get(id);

function reindex() {
  for (const c of COLLS) {
    const m = new Map();
    for (const r of db[c]) m.set(r.id, r);
    index[c] = m;
  }
}

function normalizeSettings(raw) {
  const d = defaultSettings();
  const s = Object.assign(d, raw && typeof raw === "object" ? raw : {});
  s.rates = Object.assign({ AZN: 1, USD: 1.7, EUR: 1.85 }, s.rates || {});
  s.rates.AZN = 1;
  if (!Array.isArray(s.categories) || !s.categories.length) s.categories = DEFAULT_CATEGORIES.slice();
  if (!Array.isArray(s.users)) s.users = [];
  if (!Array.isArray(s.recurringCosts)) s.recurringCosts = [];
  // Old versions kept one admin password as adminHash/adminSalt (salted SHA-256).
  if (s.adminHash && s.adminSalt && !s.users.length) {
    s.users.push({ id: uid(), name: "Администратор", role: "admin", alg: "sha256", salt: s.adminSalt, hash: s.adminHash });
  }
  delete s.adminHash;
  delete s.adminSalt;
  if (!["avg", "last"].includes(s.costMethod)) s.costMethod = "avg";
  if (![58, 80].includes(Number(s.paperWidth))) s.paperWidth = 80;
  return s;
}

function applyState(data) {
  db.settings = normalizeSettings(data?.settings);
  for (const c of COLLS) db[c] = Array.isArray(data?.[c]) ? data[c].filter((r) => r && r.id) : [];
  reindex();
  for (const p of db.products) {
    p.stock = Number(p.stock) || 0; // may legitimately be negative after selling without stock
    p.price = Math.max(0, Number(p.price) || 0);
    p.cost = Math.max(0, Number(p.cost) || 0);
  }
}

/** Fills the in-memory database from a ready snapshot (read-only phone page: nothing is ever saved from it). */
export function loadSnapshot(data, newRev = 0) {
  rev = Number(newRev) || 0;
  applyState(data);
}

/** Loads the database. Returns {ok:true} or {ok:false, error}. Never falls back to
 *  writing browser storage over SQLite: if reading fails the UI must stop. */
export async function load() {
  let res;
  try {
    res = await fetch("/api/state", { cache: "no-store" });
  } catch (e) {
    return { ok: false, error: "Нет связи с программой (HookahPOS.exe): " + e.message };
  }
  if (!res.ok) return { ok: false, error: "Ошибка чтения базы данных (" + res.status + ")" };
  const body = await res.json();
  rev = Number(body.rev) || 0;
  dirty && COLLS.forEach((c) => (dirty[c].clear(), removed[c].clear()));
  settingsDirty = false;
  if (body.data) {
    applyState(body.data);
    return { ok: true, migrated: false };
  }
  // First launch of the SQLite version: bring the old browser data along.
  const legacy = readLegacy();
  if (legacy) {
    const payload = JSON.stringify(legacy);
    const r = await fetch("/api/state", { method: "POST", headers: { "Content-Type": "application/json", "X-Rev": String(rev) }, body: payload });
    if (!r.ok) return { ok: false, error: "Не удалось перенести старые данные в базу (" + r.status + ")" };
    rev = (await r.json()).rev;
    applyState(legacy);
    // The migrated settings may include a legacy admin hash: persist the converted form.
    settingsDirty = true;
    await save();
    return { ok: true, migrated: true };
  }
  applyState(null);
  settingsDirty = true;
  await save();
  return { ok: true, migrated: false };
}

function readLegacy() {
  try {
    const raw = localStorage.getItem(LEGACY_KEY);
    if (!raw) return null;
    const d = JSON.parse(raw);
    if (!d || !Array.isArray(d.products)) return null;
    const total = COLLS.reduce((n, c) => n + (Array.isArray(d[c]) ? d[c].length : 0), 0);
    return total ? d : null;
  } catch {
    return null;
  }
}

/* ---------------- writing ---------------- */
export function put(coll, rec) {
  if (!rec.id) rec.id = uid();
  const m = index[coll];
  const prev = m.get(rec.id);
  if (!prev) db[coll].push(rec);
  else if (prev !== rec) db[coll][db[coll].indexOf(prev)] = rec;
  m.set(rec.id, rec);
  dirty[coll].add(rec.id);
  removed[coll].delete(rec.id);
  scheduleSave();
  return rec;
}
export function del(coll, id) {
  const prev = index[coll].get(id);
  if (!prev) return;
  db[coll].splice(db[coll].indexOf(prev), 1);
  index[coll].delete(id);
  dirty[coll].delete(id);
  removed[coll].add(id);
  scheduleSave();
}
export function touchSettings() {
  settingsDirty = true;
  scheduleSave();
}

let timer = null;
let retryTimer = null;
function scheduleSave() {
  if (status === "conflict") return;
  setStatus("saving");
  clearTimeout(timer);
  timer = setTimeout(() => void save().catch(() => {}), 120);
}

let chain = Promise.resolve();
/** Resolves true when everything is on disk. Critical actions (finishing a sale) await it. */
export function save() {
  clearTimeout(timer);
  const run = () => flush();
  chain = chain.then(run, run);
  return chain;
}

async function flush() {
  if (status === "conflict") return false;
  if (!hasUnsaved()) {
    setStatus("saved");
    return true;
  }
  const upsert = {};
  const remove = {};
  const sentD = {};
  const sentR = {};
  for (const c of COLLS) {
    if (dirty[c].size) {
      sentD[c] = Array.from(dirty[c]);
      upsert[c] = sentD[c].map((id) => index[c].get(id)).filter(Boolean);
    }
    if (removed[c].size) {
      sentR[c] = Array.from(removed[c]);
      remove[c] = sentR[c];
    }
  }
  const sentSettings = settingsDirty;
  const body = JSON.stringify({ settings: sentSettings ? db.settings : undefined, upsert, delete: remove });
  setStatus("saving");
  let res;
  try {
    res = await fetch("/api/sync", { method: "POST", headers: { "Content-Type": "application/json", "X-Rev": String(rev) }, body });
  } catch {
    return failed();
  }
  if (res.status === 409) {
    setStatus("conflict");
    return false;
  }
  if (res.status === 402) window.dispatchEvent(new Event("hookah-license")); // trial / license is over
  if (!res.ok) return failed();
  rev = (await res.json()).rev;
  // Clear only what we actually sent (more edits may have arrived meanwhile).
  for (const c in sentD) sentD[c].forEach((id) => dirty[c].delete(id));
  for (const c in sentR) sentR[c].forEach((id) => removed[c].delete(id));
  if (sentSettings) settingsDirty = false;
  if (hasUnsaved()) return flush();
  setStatus("saved");
  return true;
}
function failed() {
  setStatus("error");
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => void save().catch(() => {}), 4000);
  return false;
}

/* ---------------- whole-database operations ---------------- */
export function exportAll() {
  const out = { app: "HookahPOS", exportedAt: new Date().toISOString(), settings: db.settings };
  for (const c of COLLS) out[c] = db[c];
  return JSON.stringify(out, null, 2);
}

/** Replace everything with the content of a JSON backup (any HookahPOS version). */
export async function importAll(data) {
  if (!data || !Array.isArray(data.products) || !Array.isArray(data.sales)) throw new Error("bad backup file");
  await save();
  const payload = { settings: data.settings && typeof data.settings === "object" ? data.settings : {} };
  for (const c of COLLS) payload[c] = Array.isArray(data[c]) ? data[c] : [];
  for (const c of COLLS) for (const r of payload[c]) if (!r || !r.id) throw new Error("record without id in " + c);
  const r = await fetch("/api/state", { method: "POST", headers: { "Content-Type": "application/json", "X-Rev": String(rev) }, body: JSON.stringify(payload) });
  if (r.status === 409) {
    setStatus("conflict");
    throw new Error("conflict");
  }
  if (!r.ok) throw new Error("save failed " + r.status);
  rev = (await r.json()).rev;
  applyState(payload);
  setStatus("saved");
}

/** After a server-side restore the revision changed: everything must be re-read. */
export async function reloadFromServer() {
  return load();
}

/* ---------------- helpers used by many pages ---------------- */
export function nextNumber(list, field = "number", width = 5) {
  let max = 0;
  for (const x of list) {
    const n = parseInt(String(x[field] ?? "").replace(/\D/g, ""), 10);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return String(max + 1).padStart(width, "0");
}

/** Test hook: lets Node unit tests start from a clean in-memory state. */
export function _resetForTests(data) {
  applyState(data || null);
  rev = 0;
  for (const c of COLLS) (dirty[c].clear(), removed[c].clear());
  settingsDirty = false;
}
