// Program updates: checking for a new version (shown as a badge on the main screen), installing it,
// and rolling back to an older version. Shared by the main screen and the settings panel.
import { esc } from "./util.js";
import { db } from "./store.js";
import { t } from "./i18n.js";
import { toast, modal, blockScreen } from "./ui.js";
import { requireAdmin, audit } from "./auth.js";

const J = { "Content-Type": "application/json" };
export const post = (url, body = {}) => fetch(url, { method: "POST", headers: J, body: JSON.stringify(body) }).then((r) => r.json().catch(() => ({})).then((j) => ({ ok: r.ok, status: r.status, ...j })));

export let avail = null; // {latest, notes} when a newer version exists
export const enabled = () => db.settings.updateCheck !== false;

const seen = () => { try { return localStorage.getItem("hookah_upd_seen") || ""; } catch { return ""; } };
const markSeen = (v) => { try { localStorage.setItem("hookah_upd_seen", v); } catch {} };

export function chipHtml() {
  if (!avail || !enabled()) return "";
  return `<button class="chip-btn upd" id="updChip" title="${esc(t("Доступна новая версия"))}">⬆ ${esc(t("Версия {v} доступна", { v: avail.latest }))}</button>`;
}
export function refreshChip() {
  const el = document.getElementById("updSlot");
  if (el) el.innerHTML = chipHtml();
}

/** Asks the program (and through it GitHub) for the newest version. Never throws. */
export async function check() {
  const r = await post("/api/update/check").catch(() => ({ error: "?" }));
  if (!r.error && r.newer) avail = { latest: r.latest, notes: r.notes || "" };
  else if (!r.error) avail = null;
  refreshChip();
  return r;
}

/** Background check at start and every few hours: silent when offline. */
export async function autoCheck() {
  if (!enabled()) return;
  const r = await check();
  if (r.newer && seen() !== r.latest) {
    markSeen(r.latest);
    toast(t("Доступна новая версия {v}. Нажмите на значок вверху, чтобы обновить.", { v: r.latest }));
  }
}

export function updateDone(version, rollback = false) {
  blockScreen(
    rollback ? t("Откат запущен") : t("Обновление запущено"),
    t("Устанавливается версия {v}. Программа закроется и запустится заново — это займёт около минуты. Данные не потеряются.", { v: version }),
    "OK",
    () => {}
  );
  // When the new process answers with that version, reload this window onto it.
  setTimeout(() => {
    const iv = setInterval(async () => {
      try {
        const i = await fetch("/api/info", { cache: "no-store" }).then((r) => r.json());
        if (i.version === version) { clearInterval(iv); location.reload(); }
      } catch {}
    }, 2500);
  }, 6000);
}

/** Downloads and starts the newest installer. Resolves {ok} or {ok:false, error}. */
export async function installLatest() {
  if (!(await requireAdmin(t("обновление программы")))) return { ok: false, cancelled: true };
  toast(t("Загрузка…"));
  const r = await post("/api/update/install");
  if (!r.ok) return { ok: false, error: r.error || String(r.status) };
  audit("update", r.version);
  updateDone(r.version);
  return { ok: true };
}

/** Rolls back to an older version (online). */
export async function rollbackTo(version) {
  if (!(await requireAdmin(t("откат версии")))) return { ok: false, cancelled: true };
  toast(t("Загрузка…"));
  const r = await post("/api/update/install", { version });
  if (!r.ok) return { ok: false, error: r.error || String(r.status) };
  audit("rollback", version);
  updateDone(r.version, true);
  return { ok: true };
}

/** Dialog from the badge: what is new, update now or later. */
export async function showUpdateDialog() {
  if (!avail) return;
  const ok = await modal({
    title: t("Доступна новая версия"),
    ok: t("Обновить сейчас"),
    cancel: t("Позже"),
    body: `<div class="grid"><div class="notice good">⬆ <b>${esc(avail.latest)}</b></div>${avail.notes ? `<div class="muted" style="white-space:pre-wrap;max-height:260px;overflow:auto;font-size:12.5px">${esc(avail.notes.slice(0, 1500))}</div>` : ""}<div class="muted" style="font-size:12.5px">${esc(t("Перед обновлением программа сама делает резервную копию. Данные не потеряются. Если что-то пойдёт не так, можно вернуться на прежнюю версию: Настройки → Обновление → Откат версии."))}</div></div>`,
  });
  if (ok !== true) return;
  const r = await installLatest();
  if (!r.ok && !r.cancelled) toast(r.error, "bad");
}
