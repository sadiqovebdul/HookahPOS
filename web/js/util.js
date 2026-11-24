// Small, dependency-free helpers shared by every module (safe to import in Node tests).
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

export function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

export function uid() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return "id" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

/** Money is handled in integer cents to avoid 0.1 + 0.2 style drift. */
export const cents = (x) => Math.round((Number(x) || 0) * 100 + (Number(x) < 0 ? -1e-9 : 1e-9));
export const fromCents = (c) => c / 100;
export const r2 = (x) => {
  const v = cents(x) / 100;
  return v === 0 ? 0 : v;
};

/** Parse a user-typed number: accepts "12,5", " 1 200.50 ", returns NaN on junk. */
export function num(v) {
  if (typeof v === "number") return v;
  const s = String(v ?? "").replace(/\s/g, "").replace(",", ".");
  if (s === "") return NaN;
  return Number(s);
}
export const int = (v, d = 0) => {
  const n = Math.floor(num(v));
  return Number.isFinite(n) ? n : d;
};

export function debounce(fn, ms = 150) {
  let t;
  return (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
}

/* ---------- local-time days (the old UTC "today" bug lived here) ---------- */
const pad = (n) => String(n).padStart(2, "0");
export function dayKey(d = new Date()) {
  const x = d instanceof Date ? d : new Date(d);
  return `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}`;
}
export function startOfDay(d = new Date()) {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}
export function addDays(d, n) {
  const x = new Date(d);
  x.setDate(x.getDate() + n);
  return x;
}
export function dayKeyToDate(key) {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(y, m - 1, d);
}
export const nowIso = () => new Date().toISOString();

/* ---------- CSV ---------- */
export function parseCsv(text) {
  text = String(text).replace(/^﻿/, "");
  const first = text.split(/\r?\n/, 1)[0] || "";
  const semi = (first.match(/;/g) || []).length;
  const comma = (first.match(/,/g) || []).length;
  const tab = (first.match(/\t/g) || []).length;
  const delimiter = tab > semi && tab > comma ? "\t" : semi >= comma ? ";" : ",";
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      if (quoted && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = !quoted;
    } else if (c === delimiter && !quoted) {
      row.push(cell);
      cell = "";
    } else if ((c === "\n" || c === "\r") && !quoted) {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      if (row.some((v) => String(v).trim() !== "")) rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  row.push(cell);
  if (row.some((v) => String(v).trim() !== "")) rows.push(row);
  return rows;
}

/** Excel opens this correctly: UTF-8 BOM, semicolons, quoted cells. */
export function toCsv(rows) {
  // Spreadsheet formula injection guard: a cell starting with = + - @ is treated as text.
  const safe = (v) => {
    let s = String(v ?? "");
    if (/^[=+\-@]/.test(s) && !/^-?\d+([.,]\d+)?$/.test(s)) s = "'" + s;
    return '"' + s.replace(/"/g, '""') + '"';
  };
  return "﻿" + rows.map((r) => r.map(safe).join(";")).join("\r\n");
}

export function download(name, content, type = "text/plain;charset=utf-8") {
  const blob = content instanceof Blob ? content : new Blob([content], { type });
  const a = document.createElement("a");
  const url = URL.createObjectURL(blob);
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export const norm = (s) =>
  String(s ?? "")
    .toLocaleLowerCase()
    .replace(/ё/g, "е")
    .replace(/ə/g, "e")
    .replace(/ı/g, "i")
    .replace(/ş/g, "s")
    .replace(/ç/g, "c")
    .replace(/ğ/g, "g")
    .replace(/ö/g, "o")
    .replace(/ü/g, "u");

export const sum = (arr, f) => arr.reduce((a, x) => a + (f ? f(x) : x), 0);
export function groupBy(arr, f) {
  const m = new Map();
  for (const x of arr) {
    const k = f(x);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(x);
  }
  return m;
}

/** Local-time date ranges [from, to) for the period selectors. */
export function rangeFor(preset, customFrom, customTo) {
  const today = startOfDay();
  const tomorrow = addDays(today, 1);
  switch (preset) {
    case "today": return [today, tomorrow];
    case "yesterday": return [addDays(today, -1), today];
    case "7d": return [addDays(today, -6), tomorrow];
    case "30d": return [addDays(today, -29), tomorrow];
    case "month": return [new Date(today.getFullYear(), today.getMonth(), 1), tomorrow];
    case "lastmonth": return [new Date(today.getFullYear(), today.getMonth() - 1, 1), new Date(today.getFullYear(), today.getMonth(), 1)];
    case "year": return [new Date(today.getFullYear(), 0, 1), tomorrow];
    case "custom": {
      const f = customFrom ? dayKeyToDate(customFrom) : today;
      const t = customTo ? addDays(dayKeyToDate(customTo), 1) : tomorrow;
      return [f, t];
    }
    default: return [new Date(2000, 0, 1), tomorrow];
  }
}
