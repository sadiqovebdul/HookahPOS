import * as store from "./store.js";
import { $, $$, esc } from "./util.js";
import { t, getLang, setLang, fmtLongDate, money } from "./i18n.js";
import { toast, blockScreen, unblock, on } from "./ui.js";
import { setRoot, go, rerender, allPages, currentPage, setBeforeGo, onNavigate } from "./router.js";
import { session, isCashier, isAdmin, hasAdmin, requireAdmin, loginScreen, logout, users, audit, userName, mine } from "./auth.js";
import { currentShift, shiftStats, refreshBundles, applyRecurringCosts } from "./domain.js";
import * as license from "./license.js";
import * as updates from "./updates.js";
import * as scheduler from "./scheduler.js";
import { iconChat } from "./icons.js";
import { installCashHotkeys, resetCashSearch } from "./pages/cash.js";
import "./pages/products.js";
import "./pages/customers.js";
import "./pages/suppliers.js";
import "./pages/history.js";
import "./pages/shifts.js";
import "./pages/costs.js";
import "./pages/reports.js";
import "./pages/settings.js";

const THEMES = ["light", "dark", "midnight"];
const THEME_ICON = { light: "☀️", dark: "🌙", midnight: "🌌" };
const NAV = ["cash", "products", "customers", "suppliers", "history", "shift", "costs", "reports", "settings"];
const MANAGE = ["costs", "reports", "settings"];
const ADMIN_PAGES = new Set(["reports", "settings", "suppliers", "costs"]); // cashiers must not see purchase prices / supplier turnover

const theme = () => document.documentElement.getAttribute("data-theme") || "light";
function setTheme(v) {
  if (v === "light") document.documentElement.removeAttribute("data-theme");
  else document.documentElement.setAttribute("data-theme", v);
  try { localStorage.setItem("hookah_pos_theme", v); } catch {}
}

function chromeHtml() {
  const pages = new Map(allPages().map((p) => [p.id, p]));
  const visible = NAV.filter((id) => pages.has(id) && !(isCashier() && ADMIN_PAGES.has(id)));
  const lang = getLang();
  const stat = store.getStatus();
  return `<header class="topbar"><div class="brand"><div class="logo"><img src="/img/logo.png" alt="Hookah POS"></div><span>Hookah POS</span></div><div class="topmeta" id="todayLabel">${esc(fmtLongDate())}</div>
<div class="topright"><span id="updSlot">${updates.chipHtml()}</span><span id="licSlot">${license.chipHtml()}</span><button class="statusbtn" id="saveStatus" title="${esc(t("Состояние записи в базу данных"))}"></button>${session.user ? `<button class="chip-btn" id="userBtn" title="${esc(t("Сменить пользователя"))}">👤 ${esc(session.user.name)} ⎋</button>` : ""}<button id="themeToggle" class="chip-btn" title="${esc(t("Тема оформления"))}">${THEME_ICON[theme()]}</button>${["az", "en", "ru"].map((l) => `<button class="chip-btn ${l === lang ? "active" : ""}" data-lang="${l}">${l.toUpperCase()}</button>`).join("")}</div></header>
<div class="layout"><aside><div class="navlabel">${esc(t("РАБОЧЕЕ МЕСТО"))}</div>${visible.filter((id) => !MANAGE.includes(id)).map((id) => navBtn(pages.get(id))).join("")}${MANAGE.some((id) => visible.includes(id)) ? `<div class="navlabel" style="margin-top:14px">${esc(t("УПРАВЛЕНИЕ"))}</div>` : ""}${MANAGE.filter((id) => visible.includes(id)).map((id) => navBtn(pages.get(id))).join("")}<div class="shiftbox" id="shiftBox"></div></aside><main class="main" id="main"></main></div><footer class="app-footer">© Abo Team MMC 2026 · ${esc(t("Все права защищены"))} · <span class="support">${esc(t("Техподдержка"))}: <a href="tel:+994553292530">+994-55-329-25-30</a> <a class="wa" href="https://wa.me/994553292530" target="_blank" rel="noopener noreferrer" title="WhatsApp" aria-label="WhatsApp">${iconChat(16)}</a></span></footer>`;
}
const navBtn = (p) => `<button class="navbtn ${p.id === currentPage() ? "active" : ""}" data-page="${p.id}"><span class="ico">${p.icon}</span><span>${esc(p.title())}</span></button>`;

function statusText() {
  const s = store.getStatus();
  const el = $("#saveStatus");
  if (!el) return;
  const map = { saved: [t("Сохранено"), ""], saving: [t("Сохраняется…"), "saving"], error: [t("Ошибка записи — повтор…"), "error"], conflict: [t("Конфликт"), "error"] };
  const [text, cls] = map[s] || map.saved;
  el.innerHTML = `<span class="status-dot ${cls}"></span>${esc(text)}`;
}

function shiftBox() {
  const el = $("#shiftBox");
  if (!el) return;
  const sh = currentShift();
  if (!sh) {
    el.innerHTML = `<b>${esc(t("Смена не открыта"))}</b><button class="small primary" data-page-go="shift" style="margin-top:6px">${esc(t("Открыть смену"))}</button>`;
    return;
  }
  const st = shiftStats(sh, isCashier() ? mine : null);
  el.innerHTML = `<b>${esc(t("Смена №{n}", { n: sh.number }))} <span class="pill green">${esc(t("открыта"))}</span></b><div class="muted">${esc(t("Чеков"))}: ${st.count} · ${money(st.net)}</div>`;
}

function drawChrome() {
  $("#app").innerHTML = chromeHtml();
  setRoot($("#main"));
  statusText();
  shiftBox();
}

function bindChrome() {
  const app = $("#app");
  on(app, "click", "[data-page]", (el) => go(el.dataset.page));
  on(app, "click", "[data-page-go]", (el) => go(el.dataset.pageGo));
  on(app, "click", "[data-lang]", (el) => {
    setLang(el.dataset.lang);
    drawChrome();
    rerender();
  });
  on(app, "click", "#themeToggle", () => {
    setTheme(THEMES[(THEMES.indexOf(theme()) + 1) % THEMES.length]);
    $("#themeToggle").textContent = THEME_ICON[theme()];
  });
  on(app, "click", "#licChip", () => go("settings"));
  on(app, "click", "#updChip", () => void updates.showUpdateDialog());
  on(app, "click", "#saveStatus", () => {
    if (store.getStatus() === "error") store.save();
  });
  on(app, "click", "#userBtn", async () => {
    if (store.hasUnsaved()) await store.save();
    logout();
    await loginScreen();
    drawChrome();
    await go("cash");
  });
}

setBeforeGo(async (id) => {
  if (ADMIN_PAGES.has(id)) {
    if (isCashier()) return false;
    if (id === "settings") return id === currentPage() || requireAdmin(t("настройки"), { fresh: true }); // password on every entry
    if (hasAdmin() && !isAdmin()) return requireAdmin(id === "suppliers" ? t("поставщики") : t("отчёты"));
  }
  return true;
});

let lastPage = "";
onNavigate((id) => {
  if (lastPage === "cash" && id !== "cash") resetCashSearch();
  lastPage = id;
  $$(".navbtn").forEach((b) => b.classList.toggle("active", b.dataset.page === id));
  shiftBox();
});
store.onStatus(() => {
  statusText();
  if (store.getStatus() === "conflict")
    blockScreen(t("Данные изменены в другом окне"), t("HookahPOS открыт в другом окне, и там уже сохранены новые данные. Чтобы ничего не потерять, перезагрузите страницу."), t("Перезагрузить"), () => location.reload());
  if (store.getStatus() === "saved") shiftBox();
});

window.addEventListener("beforeunload", (e) => {
  if (store.hasUnsaved()) {
    e.preventDefault();
    e.returnValue = "";
  }
});
window.addEventListener("error", (e) => console.error("UI error:", e.message));
window.addEventListener("unhandledrejection", (e) => console.error("Unhandled:", e.reason));

let clockWarned = false;
async function checkLicense() {
  const l = await license.fetchLic();
  if (!l) return true;
  license.refreshChip();
  if (!l.active) {
    license.lockScreen();
    return false;
  }
  if (l.clockBack && !clockWarned) {
    clockWarned = true;
    toast(t("Дата на компьютере сдвинута назад. Верните правильную дату."), "bad");
  }
  return true;
}
window.addEventListener("hookah-license", () => void checkLicense());

// The program can be restarted under an open window (update, reinstall): when the server
// comes back as a new process, this window reloads onto it instead of staying dead.
function watchRestart() {
  let first = "";
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {}); // friendly page when the program is off
  setInterval(async () => {
    try {
      const i = await fetch("/api/info", { cache: "no-store" }).then((r) => r.json());
      if (!i.boot) return;
      if (!first) first = i.boot;
      else if (i.boot !== first) location.reload();
      lost = 0;
      hideLost();
    } catch {
      if (++lost === 3) showLost();
    }
  }, 1500);
}
let lost = 0;
// The program itself stopped while the window stays open: say so (the cart is kept), offer to start it, and reconnect by itself.
function showLost() {
  if (document.getElementById("lostBar")) return;
  const d = document.createElement("div");
  d.id = "lostBar";
  d.style.cssText = "position:fixed;left:0;right:0;top:0;z-index:99999;background:#b3261e;color:#fff;padding:10px 16px;display:flex;gap:14px;align-items:center;justify-content:center;flex-wrap:wrap;font-weight:600";
  d.innerHTML = `<span>${esc(t("Нет связи с программой HookahPOS. Данные не сохраняются!"))}</span><a href="hookahpos://start" style="color:#b3261e;background:#fff;padding:5px 14px;border-radius:7px;text-decoration:none">${esc(t("Запустить программу"))}</a>`;
  document.body.appendChild(d);
}
function hideLost() { document.getElementById("lostBar")?.remove(); }

async function boot() {
  watchRestart();
  // No valid license: only the key screen is shown, nothing of the database is opened.
  if (!(await checkLicense())) return;
  const res = await store.load();
  if (!res.ok) {
    blockScreen(t("Не удалось открыть базу данных"), res.error + "\n\n" + t("Данные не изменены. Закройте окно и запустите HookahPOS заново."), t("Повторить"), () => location.reload());
    return;
  }
  if (res.migrated) setTimeout(() => toast(t("Данные из старой версии перенесены в базу SQLite")), 400);
  if (store.db.settings.loginRequired && users().length) await loginScreen();
  refreshBundles(); // bundle stock/cost follow their components
  applyRecurringCosts(); // monthly costs (rent…) that have become due
  drawChrome();
  bindChrome();
  installCashHotkeys(currentPage);
  await go("cash");
  const l = license.lic;
  if (l?.state === "trial") setTimeout(() => toast(t("Пробный период: осталось дней: {n}. Ключ вводится в Настройки → Лицензия.", { n: l.daysLeft })), 800);
  else if (l?.state === "licensed" && !l.unlimited && l.daysLeft <= 7) setTimeout(() => toast(t("Лицензия заканчивается через дней: {n}. Продлите её в Настройки → Лицензия.", { n: l.daysLeft }), "bad"), 800);
  setInterval(() => void checkLicense(), 60000);
  void updates.autoCheck(); // a newer version shows as a badge at the top
  setInterval(() => void updates.autoCheck(), 6 * 3600000);
  setInterval(() => { if (applyRecurringCosts()) rerender(); }, 3600000);
  scheduler.start();
  // A second backup folder that stopped working must not go unnoticed.
  fetch("/api/info").then((r) => r.json()).then((i) => { if (i.extra?.dir && i.extra.lastError) toast(t("Копия в папку не создана") + ": " + i.extra.lastError, "bad"); }).catch(() => {});
  setInterval(() => {
    const el = $("#todayLabel");
    if (el) el.textContent = fmtLongDate();
  }, 10000);
}

boot().catch((e) => {
  console.error(e);
  blockScreen("Hookah POS", String(e?.message || e), "OK", () => location.reload());
});
