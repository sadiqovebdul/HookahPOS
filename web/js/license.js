// License status, the lock screen shown when the trial/license is over, and the activation form.
import { esc } from "./util.js";
import { t, locale } from "./i18n.js";

export let lic = null; // last answer of /api/license

export async function fetchLic() {
  try {
    const r = await fetch("/api/license", { cache: "no-store" });
    if (r.ok) lic = await r.json();
  } catch {}
  return lic;
}

const fmtD = (s) => (s ? new Date(s + "T00:00:00").toLocaleDateString(locale()) : "");

const ERRORS = {
  format: "Это не похоже на ключ. Скопируйте его целиком, начиная с HP1.",
  signature: "Ключ недействителен (подпись не подходит). Проверьте, что скопировали его без изменений.",
  machine: "Этот ключ выдан для другого компьютера. Сообщите код этого компьютера, чтобы получить новый ключ.",
  expired: "Срок этого ключа уже истёк. Нужен новый ключ.",
};

/** Sends the key to the program. Resolves {ok:true, license} or {ok:false, message}. */
export async function activate(key) {
  key = String(key || "").trim();
  if (!key) return { ok: false, message: t("Вставьте ключ") };
  try {
    const r = await fetch("/api/license/activate", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key }) });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j.ok) {
      lic = j.license;
      return { ok: true, license: lic };
    }
    return { ok: false, message: t(ERRORS[j.error] || "Не удалось проверить ключ") };
  } catch {
    return { ok: false, message: t("Нет связи с программой") };
  }
}

/** Small chip in the top bar: always during the trial, near the end of a license. */
export function chipHtml() {
  if (!lic) return "";
  if (lic.state === "trial") return `<button class="chip-btn lic ${lic.daysLeft <= 3 ? "warn" : ""}" id="licChip" title="${esc(t("Лицензия"))}">🔑 ${esc(t("Пробный период: {n} дн.", { n: lic.daysLeft }))}</button>`;
  if (lic.state === "licensed" && !lic.unlimited && lic.daysLeft <= 14) return `<button class="chip-btn lic ${lic.daysLeft <= 3 ? "warn" : ""}" id="licChip" title="${esc(t("Лицензия"))}">🔑 ${esc(t("Лицензия: {n} дн.", { n: lic.daysLeft }))}</button>`;
  return "";
}

export function refreshChip() {
  const el = document.getElementById("licSlot");
  if (el) el.innerHTML = chipHtml();
}

const REASONS = {
  trial_over: "Пробный период (14 дней) закончился",
  key_expired: "Срок лицензии истёк",
  wrong_machine: "Ключ выдан для другого компьютера",
};

const SUPPORT = () => `${esc(t("Техподдержка"))}: <a href="tel:+994553292530">+994-55-329-25-30</a> · <a href="https://wa.me/994553292530" target="_blank" rel="noopener noreferrer">WhatsApp</a>`;

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** A copy of all data as a JSON file: the owner must never be locked out of his own records. */
async function downloadData() {
  const r = await fetch("/api/state", { cache: "no-store" });
  const b = await r.json();
  const text = JSON.stringify({ app: "HookahPOS", exportedAt: new Date().toISOString(), ...(b.data || {}) }, null, 2);
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const d = new Date();
  a.download = "HookahPOS_data_" + d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0") + ".json";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

/** Full-screen lock: the program does not work until a valid key is entered. */
export function lockScreen() {
  let el = document.getElementById("licLock");
  if (!el) {
    el = document.createElement("div");
    el.id = "licLock";
    document.body.appendChild(el);
  } else if (el.firstChild) return; // already shown
  const reason = REASONS[lic?.reason] || REASONS.trial_over;
  el.innerHTML = `<div class="blockback lic-lock"><div class="blockbox" style="max-width:580px;text-align:left;width:100%">
<h2 style="margin-top:0">🔒 ${esc(t(reason))}</h2>
<p class="muted">${esc(t("Чтобы продолжить работу, введите лицензионный ключ. Ваши данные в безопасности и ничего не потеряется."))}</p>
<div class="field"><label>${esc(t("Код этого компьютера — сообщите его, чтобы получить ключ"))}</label><div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><span class="mono" style="font-size:19px;font-weight:700;user-select:all;letter-spacing:.5px">${esc(lic?.machineId || "")}</span><button class="small" id="licCopy">${esc(t("Копировать"))}</button></div></div>
<div class="field"><label for="licKey">${esc(t("Лицензионный ключ"))}</label><textarea id="licKey" rows="4" spellcheck="false" autocomplete="off" placeholder="HP1.…"></textarea></div>
<div class="notice bad hidden" id="licErr" style="margin-bottom:10px"></div>
<div class="actions"><button class="primary big" id="licGo">${esc(t("Активировать"))}</button><button id="licSave">${esc(t("Скачать копию данных"))}</button></div>
<p class="muted" style="font-size:12.5px;margin-bottom:0">${SUPPORT()}</p></div></div>`;
  const $ = (id) => document.getElementById(id);
  $("licCopy").addEventListener("click", async () => {
    $("licCopy").textContent = (await copyText(lic?.machineId || "")) ? "✓" : t("Выделите и скопируйте вручную");
  });
  $("licSave").addEventListener("click", () => downloadData().catch(() => {}));
  const go = async () => {
    const res = await activate($("licKey").value);
    if (res.ok) return location.reload();
    $("licErr").textContent = res.message;
    $("licErr").classList.remove("hidden");
  };
  $("licGo").addEventListener("click", go);
  $("licKey").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || !e.shiftKey)) {
      e.preventDefault();
      go();
    }
  });
  setTimeout(() => $("licKey")?.focus(), 50);
}

/** Panel in Settings. */
export function panelHtml() {
  if (!lic) return `<h3 style="margin-top:0">${esc(t("Лицензия"))}</h3>`;
  let status;
  if (lic.state === "licensed") {
    status = `<div class="notice good">✓ ${esc(t("Лицензия активна"))}${lic.customer ? " · " + esc(lic.customer) : ""}<div style="margin-top:2px">${lic.unlimited ? esc(t("Бессрочная")) : esc(t("Действует до {d} (осталось дней: {n})", { d: fmtD(lic.expires), n: lic.daysLeft }))}</div></div>`;
  } else if (lic.state === "trial") {
    status = `<div class="notice warn">${esc(t("Пробный период: осталось дней: {n} (до {d}). После этого программа перестанет работать без ключа.", { n: lic.daysLeft, d: fmtD(lic.expires) }))}</div>`;
  } else {
    status = `<div class="notice bad">${esc(t(REASONS[lic.reason] || REASONS.trial_over))}</div>`;
  }
  return `<h3 style="margin-top:0">${esc(t("Лицензия"))}</h3>${status}
<div class="grid cols2" style="margin-top:12px"><div class="field"><label>${esc(t("Код этого компьютера — сообщите его, чтобы получить ключ"))}</label><div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><span class="mono" style="font-size:18px;font-weight:700;user-select:all">${esc(lic.machineId)}</span><button class="small" data-x="lic-copy">${esc(t("Копировать"))}</button></div><div class="muted" style="font-size:12px;margin-top:6px">${SUPPORT()}</div></div>
<div class="field"><label for="xLicKey">${esc(t("Новый ключ (продление)"))}</label><textarea id="xLicKey" rows="3" spellcheck="false" autocomplete="off" placeholder="HP1.…"></textarea><div class="actions" style="margin-top:8px"><button class="primary" data-x="lic-go">${esc(t("Активировать"))}</button></div></div></div>`;
}
