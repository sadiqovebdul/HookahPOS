// Russian text is the key. t("Касса") returns the text in the active language,
// falling back to the Russian original when a translation is missing.
import { DICT } from "./dict.js";

const LANGS = ["ru", "az", "en"];
let lang = "ru";
try {
  const saved = globalThis.localStorage?.getItem("hookah_pos_lang");
  if (LANGS.includes(saved)) lang = saved;
} catch {}

export const getLang = () => lang;
export function setLang(l) {
  if (!LANGS.includes(l)) return;
  lang = l;
  try {
    globalThis.localStorage?.setItem("hookah_pos_lang", l);
  } catch {}
}

export function t(ru, params) {
  let s = ru;
  if (lang !== "ru") {
    const hit = DICT[ru];
    if (hit) s = hit[lang === "az" ? 0 : 1] || ru;
  }
  if (params) s = s.replace(/\{(\w+)\}/g, (m, k) => (k in params ? params[k] : m));
  return s;
}

const LOCALES = { ru: "ru-RU", az: "az-Latn-AZ", en: "en-GB" };
export const locale = () => LOCALES[lang];

const nf2 = {};
export function fmtNum(n, digits = 2) {
  const key = lang + digits;
  nf2[key] ||= new Intl.NumberFormat(locale(), { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return nf2[key].format(Number.isFinite(n) ? n : 0);
}
export const money = (n) => fmtNum(n) + " ₼";
export const moneyPlain = (n) => (Number.isFinite(n) ? n : 0).toFixed(2);

const SYMBOL = { AZN: "₼", USD: "$", EUR: "€" };
export const fmtCur = (n, cur = "AZN") => fmtNum(n) + " " + (SYMBOL[cur] || cur);

export function fmtDateTime(v) {
  const d = new Date(v);
  if (isNaN(d)) return "—";
  return new Intl.DateTimeFormat(locale(), { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }).format(d);
}
export function fmtDate(v) {
  const d = v instanceof Date ? v : new Date(v);
  if (isNaN(d)) return "—";
  return new Intl.DateTimeFormat(locale(), { day: "2-digit", month: "2-digit", year: "numeric" }).format(d);
}
export function fmtTime(v) {
  const d = new Date(v);
  if (isNaN(d)) return "—";
  return new Intl.DateTimeFormat(locale(), { hour: "2-digit", minute: "2-digit" }).format(d);
}
export function fmtLongDate(d = new Date()) {
  return new Intl.DateTimeFormat(locale(), { weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(d);
}
