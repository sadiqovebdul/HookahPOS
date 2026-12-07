// Timed jobs that run while the program is open: the daily summary at a set time and the "shift is open too long" reminder.
import { db, save, touchSettings } from "./store.js";
import { dayKey } from "./util.js";
import { t } from "./i18n.js";
import { toast } from "./ui.js";
import { currentShift, dailySummaryDue, shiftOpenHours } from "./domain.js";
import { periodSummaryText, telegramState, whatsappState, sendTelegram, sendWhatsApp } from "./reporttext.js";

export const LONG_SHIFT_HOURS = 16;
let busy = false;

/** Sends text to every messenger that is set up. Resolves the number of messengers that accepted it. */
async function broadcast(text) {
  let n = 0;
  try { if (db.settings.telegramAuto !== false && (await telegramState(true)).configured && (await sendTelegram(text)).ok) n++; } catch {}
  try { if (db.settings.whatsappAuto !== false && (await whatsappState(true)).configured && (await sendWhatsApp(text)).ok) n++; } catch {}
  return n;
}

export async function tick(now = new Date()) {
  if (busy) return;
  busy = true;
  try {
    const s = db.settings;
    if (dailySummaryDue(s, now, s.dailySummaryLast)) {
      const from = new Date(now); from.setHours(0, 0, 0, 0);
      const to = new Date(from); to.setDate(to.getDate() + 1);
      const text = "🌙 " + t("Итог дня") + "\n" + periodSummaryText(from, to);
      const sent = await broadcast(text);
      if (sent > 0) { s.dailySummaryLast = dayKey(now); touchSettings(); await save(); toast(t("Итог дня отправлен")); }
    }
    const sh = currentShift();
    if (sh && s.longShiftRemind !== false && s.longShiftRemindedId !== sh.id && shiftOpenHours(sh, now) >= LONG_SHIFT_HOURS) {
      s.longShiftRemindedId = sh.id; touchSettings(); await save();
      const msg = t("Смена №{n} открыта уже больше {h} ч. Не забыли закрыть?", { n: sh.number, h: LONG_SHIFT_HOURS });
      toast(msg, "bad");
      await broadcast("⏰ " + (s.storeName || "Hookah POS") + ": " + msg);
    }
  } catch (e) { console.error("scheduler", e); }
  busy = false;
}

export function start() {
  setTimeout(() => void tick(), 15000);
  setInterval(() => void tick(), 60000);
}
