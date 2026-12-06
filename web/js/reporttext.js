// Plain-text reports for messengers (Telegram, WhatsApp) and the helpers that send them.
import { db } from "./store.js";
import { t, money, fmtNum, fmtDate, fmtDateTime } from "./i18n.js";
import { shiftStats, periodReport, lowStock, minOf, stockValue } from "./domain.js";
import { toast } from "./ui.js";

const title = () => `📊 ${db.settings.storeName || "Hookah POS"}`;

function lowStockLines(max = 8) {
  const low = lowStock().sort((a, b) => (Number(a.stock) || 0) - (Number(b.stock) || 0));
  if (!low.length) return [];
  return ["", `⚠ ${t("Заканчивается")} (${low.length}):`, ...low.slice(0, max).map((p) => `• ${p.name}: ${Number(p.stock) || 0} ${t("шт")} (${t("мин.")} ${minOf(p)})`), ...(low.length > max ? [`… ${t("и ещё")} ${low.length - max}`] : [])];
}

/** End-of-shift report for the owner. */
export function shiftReportText(sh) {
  const st = shiftStats(sh);
  const who = [sh.openedBy, sh.closedBy].filter(Boolean).filter((x, i, a) => a.indexOf(x) === i).join(", ");
  const L = [title(), `${t("Смена №{n}", { n: sh.number })} · ${fmtDateTime(sh.openedAt)} → ${sh.closedAt ? fmtDateTime(sh.closedAt) : t("открыта")}`];
  if (who) L.push(`${t("Кассир")}: ${who}`);
  L.push("", `${t("Чеков")}: ${st.count}`, `${t("Продажи")}: ${money(st.total)}`);
  if (st.refunds) L.push(`${t("Возвраты")}: −${money(st.refunds)}`);
  L.push(`💰 ${t("Итого выручка")}: ${money(st.net)}`, `📈 ${t("Прибыль")}: ${money(st.profit)}`, "", `${t("Наличные")}: ${money(st.byMethod.cash)}`, `${t("Карта")}: ${money(st.byMethod.card)}`, `${t("Перевод")}: ${money(st.byMethod.transfer)}`);
  if (st.debt) L.push(`${t("Продано в долг")}: ${money(st.debt)}`);
  if (st.spent) L.push(`${t("Расходы из кассы")}: ${money(st.spent)}`);
  const out = st.cashOut - st.spent;
  if (out > 0) L.push(`${t("Изъятия")}: ${money(out)}`);
  if (sh.closedAt) {
    L.push("", `${t("Должно быть наличными")}: ${money(sh.expectedCash ?? st.expectedCash)}`, `${t("Посчитано")}: ${money(sh.countedCash ?? 0)}`);
    const d = Number(sh.diff) || 0;
    L.push(d === 0 ? `✅ ${t("Сходится")}` : `${d > 0 ? "⚠ " + t("Излишек") : "❗ " + t("Недостача")}: ${money(Math.abs(d))}`);
    if (sh.note) L.push(`${t("Комментарий")}: ${sh.note}`);
  }
  return [...L, ...lowStockLines()].join("\n");
}

/** Summary of any period (reports page). */
export function periodSummaryText(from, to) {
  const rep = periodReport(from, to);
  const L = [title(), `${fmtDate(from)} — ${fmtDate(new Date(to.getTime() - 1))}`, "", `${t("Чеков")}: ${rep.count} · ${t("средний чек")} ${money(rep.avgCheck)}`, `💰 ${t("Выручка (чистая)")}: ${money(rep.net)}`, `📈 ${t("Валовая прибыль")}: ${money(rep.profit)} (${fmtNum(rep.margin * 100, 1)}%)`];
  if (rep.spent || rep.writeoffCost) L.push(`${t("Расходы из кассы и списания")}: ${money(rep.spent + rep.writeoffCost)}`);
  if (rep.bizSpent) L.push(`${t("Расходы магазина")}: ${money(rep.bizSpent)}`);
  L.push(`✅ ${t("Чистая прибыль")}: ${money(rep.netProfit)}`);
  if (rep.byProduct.length) L.push("", `${t("Топ товаров")}:`, ...rep.byProduct.slice(0, 5).map((p, i) => `${i + 1}. ${p.name} — ${p.qty} ${t("шт")}, ${money(p.revenue)}`));
  const sv = stockValue();
  L.push("", `${t("Склад по закупке")}: ${money(sv.cost)}`);
  return [...L, ...lowStockLines()].join("\n");
}

let tgCache = null;
export async function telegramState(force = false) {
  if (tgCache && !force) return tgCache;
  try {
    tgCache = await fetch("/api/telegram", { cache: "no-store" }).then((r) => r.json());
  } catch {
    tgCache = { configured: false };
  }
  return tgCache;
}

/** Sends text to the owner's Telegram. Resolves {ok, error?}. */
export async function sendTelegram(text) {
  try {
    const r = await fetch("/api/telegram/send", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) });
    return await r.json();
  } catch {
    return { ok: false, error: t("Нет связи с программой") };
  }
}

let waCache = null;
export async function whatsappState(force = false) {
  if (waCache && !force) return waCache;
  try {
    waCache = await fetch("/api/whatsapp", { cache: "no-store" }).then((r) => r.json());
  } catch {
    waCache = { configured: false };
  }
  return waCache;
}

/** Sends text to the owner's WhatsApp through the Business API. Resolves {ok, error?}. */
export async function sendWhatsApp(text) {
  try {
    const r = await fetch("/api/whatsapp/send", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) });
    return await r.json();
  } catch {
    return { ok: false, error: t("Нет связи с программой") };
  }
}

/** After closing a shift: sends the report to Telegram and/or WhatsApp if they are set up and automatic sending is on. Never throws. */
export async function autoShiftReport(sh) {
  const text = shiftReportText(sh);
  try {
    if (db.settings.telegramAuto !== false && (await telegramState(true)).configured) {
      const r = await sendTelegram(text);
      toast(r.ok ? t("Отчёт отправлен в Telegram") : t("Отчёт в Telegram не отправлен") + ": " + (r.error || ""), r.ok ? "" : "bad");
    }
  } catch {}
  try {
    if (db.settings.whatsappAuto !== false && (await whatsappState(true)).configured) {
      const r = await sendWhatsApp(text);
      toast(r.ok ? t("Отчёт отправлен в WhatsApp") : t("Отчёт в WhatsApp не отправлен") + ": " + (r.error || ""), r.ok ? "" : "bad");
    }
  } catch {}
}

export function openWhatsApp(text) {
  const short = text.length > 1800 ? text.slice(0, 1797) + "…" : text;
  window.open("https://wa.me/?text=" + encodeURIComponent(short), "_blank", "noopener");
}

/** Buttons "Telegram" / "WhatsApp" for a report: sends by itself when the messenger is set up, otherwise (WhatsApp) opens a ready message. */
export async function shareReport(text, via) {
  if (via === "wa") {
    if (!(await whatsappState(true)).configured) return openWhatsApp(text);
    const r = await sendWhatsApp(text);
    return toast(r.ok ? t("Отправлено в WhatsApp") : t("Не отправлено") + ": " + (r.error || ""), r.ok ? "" : "bad");
  }
  if (!(await telegramState(true)).configured) return toast(t("Telegram не настроен: Настройки → Отчёт в Telegram"), "bad");
  const r = await sendTelegram(text);
  toast(r.ok ? t("Отправлено в Telegram") : t("Не отправлено") + ": " + (r.error || ""), r.ok ? "" : "bad");
}
