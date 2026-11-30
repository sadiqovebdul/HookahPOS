import * as store from "./store.js";
import { $, $$, esc } from "./util.js";
import { t, getLang, setLang, fmtLongDate, money } from "./i18n.js";
import { toast, blockScreen, unblock, on } from "./ui.js";
import { setRoot, go, rerender, allPages, currentPage, setBeforeGo, onNavigate } from "./router.js";
import { session, isCashier, isAdmin, hasAdmin, requireAdmin, loginScreen, logout, users, audit, userName, mine } from "./auth.js";
import { currentShift, shiftStats } from "./domain.js";
import { installCashHotkeys, resetCashSearch } from "./pages/cash.js";
import "./pages/products.js";
import "./pages/customers.js";
import "./pages/suppliers.js";
import "./pages/history.js";
import "./pages/shifts.js";
import "./pages/reports.js";
import "./pages/settings.js";

const THEMES = ["light", "dark", "midnight"];
const THEME_ICON = { light: "☀️", dark: "🌙", midnight: "🌌" };
const NAV = ["cash", "products", "customers", "suppliers", "history", "shift", "reports", "settings"];
const ADMIN_PAGES = new Set(["reports", "settings", "suppliers"]); // cashiers must not see purchase prices / supplier turnover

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
<div class="topright"><button class="statusbtn" id="saveStatus" title="${esc(t("Состояние записи в базу данных"))}"></button>${session.user ? `<button class="chip-btn" id="userBtn" title="${esc(t("Сменить пользователя"))}">👤 ${esc(session.user.name)} ⎋</button>` : ""}<button id="themeToggle" class="chip-btn" title="${esc(t("Тема оформления"))}">${THEME_ICON[theme()]}</button>${["az", "en", "ru"].map((l) => `<button class="chip-btn ${l === lang ? "active" : ""}" data-lang="${l}">${l.toUpperCase()}</button>`).join("")}</div></header>
<div class="layout"><aside><div class="navlabel">${esc(t("РАБОЧЕЕ МЕСТО"))}</div>${visible.filter((id) => id !== "settings" && id !== "reports").map((id) => navBtn(pages.get(id))).join("")}${visible.includes("reports") || visible.includes("settings") ? `<div class="navlabel" style="margin-top:14px">${esc(t("УПРАВЛЕНИЕ"))}</div>` : ""}${["reports", "settings"].filter((id) => visible.includes(id)).map((id) => navBtn(pages.get(id))).join("")}<div class="shiftbox" id="shiftBox"></div></aside><main class="main" id="main"></main></div><footer class="app-footer">© Abo Team MMC 2026 · All rights reserved</footer>`;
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

async function boot() {
  const res = await store.load();
  if (!res.ok) {
    blockScreen(t("Не удалось открыть базу данных"), res.error + "\n\n" + t("Данные не изменены. Закройте окно и запустите HookahPOS заново."), t("Повторить"), () => location.reload());
    return;
  }
  if (res.migrated) setTimeout(() => toast(t("Данные из старой версии перенесены в базу SQLite")), 400);
  if (store.db.settings.loginRequired && users().length) await loginScreen();
  drawChrome();
  bindChrome();
  installCashHotkeys(currentPage);
  await go("cash");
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
