import { db, touchSettings, save, exportAll, importAll, COLLS, put } from "../store.js";
import { esc, num, int, dayKey, download, norm } from "../util.js";
import { t, fmtNum, fmtDateTime } from "../i18n.js";
import { modal, toast, confirmBox, promptBox, head, on } from "../ui.js";
import { register, rerender } from "../router.js";
import { users, hasAdmin, userDialog, audit, requireAdmin, session } from "../auth.js";
import { printReceipt } from "../print.js";
import { extraHtml, loadExtra, mountExtra } from "./settings_extra.js";

let info = null;
let backups = null;
let auditQ = "";

function auditRows() {
  const q = norm(auditQ);
  const list = db.audit.filter((a) => !q || norm(`${a.action} ${a.details} ${a.user}`).includes(q)).slice().reverse().slice(0, 300);
  return list.length ? list.map((a) => `<tr><td>${esc(fmtDateTime(a.at))}</td><td>${esc(a.user || "—")}</td><td><span class="pill">${esc(a.action)}</span></td><td>${esc(a.details || "")}</td></tr>`).join("") : `<tr><td colspan="4" class="empty">—</td></tr>`;
}


async function loadBackups() {
  try {
    const [b, i] = await Promise.all([fetch("/api/backups").then((r) => r.json()), fetch("/api/info").then((r) => r.json())]);
    backups = b.backups || [];
    info = { ...i, dir: b.dir };
  } catch {
    backups = [];
  }
  const box = document.getElementById("backupBox");
  if (box) box.innerHTML = backupHtml();
}

const fmtSize = (n) => (n > 1048576 ? fmtNum(n / 1048576, 1) + " MB" : fmtNum(n / 1024, 0) + " KB");

function backupHtml() {
  if (!backups) return `<div class="muted">…</div>`;
  return `${info ? `<div class="muted" style="font-size:12px;margin-bottom:8px">${esc(t("Версия"))}: ${esc(info.version)} · ${esc(t("База данных"))}: <span class="mono">${esc(info.dataDir)}</span></div>` : ""}<div class="tablewrap" style="max-height:230px"><table><tbody>${backups.length ? backups.map((b) => `<tr><td class="mono">${esc(b.name.slice(10, 14) + "-" + b.name.slice(14, 16) + "-" + b.name.slice(16, 18) + " " + b.name.slice(19, 21) + ":" + b.name.slice(21, 23))}</td><td class="num">${fmtSize(b.size)}</td><td><button class="small" data-restore="${esc(b.name)}">${esc(t("Восстановить"))}</button></td></tr>`).join("") : `<tr><td class="empty">${esc(t("Копий пока нет"))}</td></tr>`}</tbody></table></div>`;
}

const check = (id, label, checked, hint = "") => `<div class="checkrow"><input type="checkbox" id="${id}" ${checked ? "checked" : ""}><label for="${id}">${esc(label)}${hint ? `<div class="muted" style="font-size:11.5px">${esc(hint)}</div>` : ""}</label></div>`;
const field = (id, label, value, attrs = "", hint = "") => `<div class="field"><label for="${id}">${esc(label)}</label><input id="${id}" value="${esc(value ?? "")}" ${attrs}>${hint ? `<span class="hint">${esc(hint)}</span>` : ""}</div>`;

function render() {
  const s = db.settings;
  const U = users();
  queueMicrotask(loadBackups);
  queueMicrotask(loadExtra);
  return `${head(t("Настройки"), "HookahPOS " + (info?.version || ""))}
<div class="grid cols2">
<section class="panel pad"><h3 style="margin-top:0">${esc(t("Магазин и чек"))}</h3><div class="grid">${field("sStore", t("Название магазина"), s.storeName, 'maxlength="60"')}${field("sAddr", t("Адрес"), s.storeAddress, 'maxlength="100"')}${field("sPhone", t("Телефон"), s.storePhone, 'maxlength="40"')}${field("sTax", t("VÖEN (налоговый номер)"), s.storeTaxId, 'maxlength="20"')}${field("sFoot", t("Текст внизу чека"), s.receiptFooter, 'maxlength="100"')}<div class="field"><label>${esc(t("Ширина чековой ленты"))}</label><select id="sPaper"><option value="80" ${s.paperWidth == 80 ? "selected" : ""}>80 мм</option><option value="58" ${s.paperWidth == 58 ? "selected" : ""}>58 мм</option></select></div>${check("sNonFiscal", t("Печатать «Не является фискальным документом»"), s.receiptNonFiscal, t("В Азербайджане продажи с оплатой наличными/картой обычно требуют контрольно-кассового аппарата, подключённого к налоговой. Эта программа его не заменяет."))}${check("sAutoPrint", t("Печатать чек автоматически после продажи"), s.autoPrintReceipt)}<div class="actions"><button data-act="test-print">🖨 ${esc(t("Пробная печать чека"))}</button></div></div></section>
<section class="panel pad"><h3 style="margin-top:0">${esc(t("Продажи"))}</h3><div class="grid">${check("sShift", t("Требовать открытую смену для продаж"), s.requireShift, t("Рекомендуется: тогда видно, сколько денег должно быть в ящике."))}${check("sConfirm", t("Спрашивать подтверждение перед оплатой"), s.confirmSale)}${check("sOversell", t("Разрешать продажу при нулевом остатке"), s.allowOversell, t("Остаток не уйдёт в минус; событие попадёт в журнал."))}<div class="formgrid"><div class="field"><label>${esc(t("Валюта по умолчанию"))}</label><select id="sCur">${["AZN", "USD", "EUR"].map((c) => `<option ${s.defaultCurrency === c ? "selected" : ""}>${c}</option>`).join("")}</select></div><div class="field"><label>${esc(t("Оплата по умолчанию"))}</label><select id="sPay">${[["cash", t("Наличные")], ["card", t("Карта")], ["transfer", t("Перевод")]].map(([v, l]) => `<option value="${v}" ${s.defaultPaymentMethod === v ? "selected" : ""}>${esc(l)}</option>`).join("")}</select></div>${field("sUsd", "1 USD = ? AZN", s.rates.USD, 'inputmode="decimal"')}${field("sEur", "1 EUR = ? AZN", s.rates.EUR, 'inputmode="decimal"')}${field("sMaxDisc", t("Макс. скидка кассира, %"), s.maxCashierDiscount, 'inputmode="numeric"', t("Больше — только с паролем администратора"))}${field("sLow", t("Мин. остаток по умолчанию"), s.lowStockThreshold, 'inputmode="numeric"')}${field("sDead", t("Залежавшимся считать после, дней"), s.deadStockDays, 'inputmode="numeric"')}<div class="field"><label>${esc(t("Себестоимость при приёмке"))}</label><select id="sCost"><option value="avg" ${s.costMethod === "avg" ? "selected" : ""}>${esc(t("Средневзвешенная"))}</option><option value="last" ${s.costMethod === "last" ? "selected" : ""}>${esc(t("Последняя закупка"))}</option></select></div></div>${check("sLowAlert", t("Показывать на кассе предупреждение о малом остатке"), s.showLowStockAlert !== false)}${check("sDaySum", t("Показывать администратору сводку дня на экране кассы"), s.showDaySummary !== false)}</div></section>
<section class="panel pad"><h3 style="margin-top:0">${esc(t("Категории товаров"))}</h3><div class="actions" style="margin-bottom:10px">${s.categories.map((c) => `<span class="pill" style="padding:6px 10px">${esc(t(c))} <button class="linkbtn" data-catren="${esc(c)}" title="${esc(t("Переименовать"))}">✎</button> <button class="linkbtn" style="color:var(--red)" data-catdel="${esc(c)}" title="${esc(t("Удалить"))}">×</button></span>`).join("")}</div><button data-act="cat-add">＋ ${esc(t("Добавить категорию"))}</button></section>
<section class="panel pad"><h3 style="margin-top:0">${esc(t("Пользователи и безопасность"))}</h3>${U.length ? `<div class="tablewrap"><table><tbody>${U.map((u) => `<tr><td><b>${esc(u.name)}</b></td><td>${u.role === "admin" ? `<span class="pill green">${esc(t("Администратор"))}</span>` : `<span class="pill">${esc(t("Кассир"))}</span>`}</td><td><div class="actions"><button class="small" data-uedit="${u.id}">${esc(t("Изменить"))}</button><button class="small danger" data-udel="${u.id}">×</button></div></td></tr>`).join("")}</tbody></table></div>` : `<div class="notice warn">${esc(t("Пароль администратора не задан: удаление чеков, возвраты и настройки открыты всем. Добавьте администратора."))}</div>`}<div class="actions" style="margin:12px 0"><button class="primary" data-act="user-add">＋ ${esc(t("Добавить пользователя"))}</button></div>${check("sLogin", t("Спрашивать пароль при запуске (экран входа)"), s.loginRequired, t("Кассиры видят только кассу, товары и клиентов; отчёты, настройки и цены закупки скрыты."))}<div class="muted" style="font-size:12px">${esc(t("Администратор подтверждает чувствительные действия паролем. Пароли хранятся только в виде хэша."))}</div></section>
<section class="panel pad"><h3 style="margin-top:0">${esc(t("Резервные копии"))}</h3><p class="muted" style="margin-top:0">${esc(t("Программа сама делает копию базы при запуске и раз в сутки (хранится 14 последних)."))}</p><div id="backupBox">${backupHtml()}</div><div class="actions" style="margin-top:12px"><button class="primary" data-act="backup-now">⛁ ${esc(t("Сделать копию сейчас"))}</button><button data-act="json-export">⇩ ${esc(t("Скачать JSON"))}</button><button data-act="json-import">⇧ ${esc(t("Загрузить JSON"))}</button><input type="file" id="jsonFile" accept=".json,application/json" class="hidden"></div><div class="muted" style="font-size:12px;margin-top:8px">${esc(t("Раз в неделю скачивайте JSON и храните на флешке или в облаке — это защита от поломки компьютера."))}</div></section>
${extraHtml()}
<section class="panel pad" style="grid-column:1/-1"><h3 style="margin-top:0">${esc(t("Журнал действий"))}</h3><div class="toolbar"><input id="auditQ" class="searchbox" placeholder="${esc(t("Поиск по журналу…"))}" value="${esc(auditQ)}"><span class="muted">${esc(t("Последние 300 записей: вход, смены, цены, скидки, аннулирования, списания."))}</span></div><div class="tablewrap" style="max-height:340px"><table><thead><tr><th>${esc(t("Время"))}</th><th>${esc(t("Кто"))}</th><th>${esc(t("Действие"))}</th><th>${esc(t("Детали"))}</th></tr></thead><tbody id="auditBody">${auditRows()}</tbody></table></div></section>
<section class="panel pad"><h3 style="margin-top:0">${esc(t("Опасная зона"))}</h3><p class="muted" style="margin-top:0">${esc(t("Удаляет товары, клиентов, продажи и всю историю. Настройки и пользователи сохраняются. Перед очисткой автоматически создаётся копия."))}</p><button class="danger" data-act="wipe">${esc(t("Очистить все данные"))}</button></section>
</div>`;
}

function setting(fn) {
  fn(db.settings);
  touchSettings();
  toast(t("Сохранено"));
}

function mount(root) {
  mountExtra(root);
  const text = (id, key, trim = true) => on(root, "change", "#" + id, (el) => setting((s) => (s[key] = trim ? el.value.trim() : el.value)));
  text("sStore", "storeName"); text("sAddr", "storeAddress"); text("sPhone", "storePhone"); text("sTax", "storeTaxId"); text("sFoot", "receiptFooter");
  on(root, "change", "#sPaper", (el) => setting((s) => (s.paperWidth = Number(el.value))));
  const chk = (id, key) => on(root, "change", "#" + id, (el) => setting((s) => (s[key] = el.checked)));
  chk("sNonFiscal", "receiptNonFiscal"); chk("sAutoPrint", "autoPrintReceipt"); chk("sShift", "requireShift"); chk("sConfirm", "confirmSale"); chk("sOversell", "allowOversell"); chk("sLowAlert", "showLowStockAlert"); chk("sDaySum", "showDaySummary");
  on(root, "change", "#sCur", (el) => setting((s) => (s.defaultCurrency = el.value)));
  on(root, "change", "#sPay", (el) => setting((s) => (s.defaultPaymentMethod = el.value)));
  on(root, "change", "#sCost", (el) => setting((s) => (s.costMethod = el.value)));
  const numField = (id, apply, ok, msg) => on(root, "change", "#" + id, (el) => { const v = num(el.value); if (!ok(v)) { toast(msg, "bad"); rerender(); return; } setting((s) => apply(s, v)); });
  numField("sUsd", (s, v) => (s.rates.USD = v), (v) => v > 0, t("Курс должен быть больше 0"));
  numField("sEur", (s, v) => (s.rates.EUR = v), (v) => v > 0, t("Курс должен быть больше 0"));
  numField("sMaxDisc", (s, v) => (s.maxCashierDiscount = Math.min(100, v)), (v) => v >= 0, t("Неверное значение"));
  numField("sLow", (s, v) => (s.lowStockThreshold = Math.floor(v)), (v) => v >= 0, t("Неверное значение"));
  numField("sDead", (s, v) => (s.deadStockDays = Math.max(1, Math.floor(v))), (v) => v >= 1, t("Неверное значение"));

  on(root, "click", "[data-catren]", async (el) => {
    const old = el.dataset.catren;
    const name = (await promptBox(t("Новое название категории"), { value: old }))?.trim();
    if (!name || name === old) return;
    if (db.settings.categories.includes(name)) return toast(t("Такая категория уже есть"), "bad");
    setting((s) => (s.categories = s.categories.map((c) => (c === old ? name : c))));
    for (const p of db.products) if (p.category === old) { p.category = name; put("products", p); }
    rerender();
  });
  on(root, "click", "[data-catdel]", async (el) => {
    const c = el.dataset.catdel;
    const n = db.products.filter((p) => p.category === c).length;
    if (!(await confirmBox(n ? t("В категории «{c}» {n} товаров — они станут «без категории». Удалить?", { c, n }) : t("Удалить категорию «{c}»?", { c })))) return;
    setting((s) => (s.categories = s.categories.filter((x) => x !== c)));
    for (const p of db.products) if (p.category === c) { p.category = ""; put("products", p); }
    rerender();
  });
  on(root, "click", "[data-uedit]", async (el) => { await userDialog(users().find((u) => u.id === el.dataset.uedit)); rerender(); });
  on(root, "click", "[data-udel]", async (el) => {
    const u = users().find((x) => x.id === el.dataset.udel);
    if (!u) return;
    if (u.role === "admin" && users().filter((x) => x.role === "admin").length === 1 && users().length > 1) return toast(t("Сначала назначьте другого администратора"), "bad");
    if (!(await requireAdmin(t("удаление пользователя")))) return;
    if (!(await confirmBox(t("Удалить пользователя «{n}»?", { n: u.name })))) return;
    db.settings.users = users().filter((x) => x.id !== u.id);
    if (!hasAdmin()) db.settings.loginRequired = false;
    touchSettings();
    audit("user_delete", u.name);
    rerender();
  });
  on(root, "input", "#auditQ", (el) => { auditQ = el.value; const b = document.getElementById("auditBody"); if (b) b.innerHTML = auditRows(); });
  on(root, "change", "#sLogin", (el) => {
    if (el.checked && !hasAdmin()) { el.checked = false; return toast(t("Сначала добавьте администратора"), "bad"); }
    setting((s) => (s.loginRequired = el.checked));
  });
  on(root, "click", "[data-act]", async (el) => {
    const a = el.dataset.act;
    if (a === "test-print") printReceipt({ id: "t", number: "00000", date: new Date().toISOString(), lines: [{ name: "Test", qty: 2, priceAzn: 1.5 }], grossAzn: 3, discountAzn: 0, totalAzn: 3, paidAzn: 5, debtAzn: 0, changeAzn: 2, payments: [{ method: "cash", amountAzn: 3 }], currency: "AZN", totalCurrency: 3, user: "" });
    else if (a === "cat-add") { const n = (await promptBox(t("Название категории")))?.trim(); if (n && !db.settings.categories.includes(n)) { setting((s) => s.categories.push(n)); rerender(); } }
    else if (a === "user-add") { if (hasAdmin() && !(await requireAdmin(t("добавление пользователя")))) return; await userDialog(null); rerender(); }
    else if (a === "backup-now") { const r = await fetch("/api/backups", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }); toast(r.ok ? t("Копия создана") : t("Не удалось создать копию"), r.ok ? "" : "bad"); loadBackups(); }
    else if (a === "json-export") { download(`HookahPOS_backup_${dayKey()}.json`, exportAll(), "application/json"); toast(t("Файл сохранён в «Загрузки»")); }
    else if (a === "json-import") { if (await requireAdmin(t("загрузка копии"))) document.getElementById("jsonFile").click(); }
    else if (a === "wipe") await wipe();
  });
  on(root, "click", "[data-restore]", async (el) => {
    if (!(await requireAdmin(t("восстановление копии")))) return;
    if (!(await confirmBox(t("Все текущие данные будут заменены копией от {d}. Перед этим программа сохранит копию текущих данных. Продолжить?", { d: el.dataset.restore.slice(10, 14) + "-" + el.dataset.restore.slice(14, 16) + "-" + el.dataset.restore.slice(16, 18) })))) return;
    await save();
    const r = await fetch("/api/backups/restore", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: el.dataset.restore }) });
    if (!r.ok) return toast(t("Не удалось восстановить: ") + (await r.text()), "bad");
    location.reload();
  });
  on(root, "change", "#jsonFile", async (el) => {
    const f = el.files?.[0];
    el.value = "";
    if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      if (!Array.isArray(data.products) || !Array.isArray(data.sales)) throw new Error("format");
      if (!(await confirmBox(t("Загрузить копию: товаров {p}, чеков {s}? Все текущие данные будут заменены.", { p: data.products.length, s: data.sales.length })))) return;
      await fetch("/api/backups", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      await importAll(data);
      audit("json_import", f.name);
      await save();
      location.reload();
    } catch (e) {
      toast(t("Некорректный файл копии"), "bad");
    }
  });
}

async function wipe() {
  if (!(await requireAdmin(t("очистка данных")))) return;
  if (!(await confirmBox(t("Будут удалены ВСЕ товары, клиенты, продажи и история. Это нельзя отменить (кроме восстановления из копии). Продолжить?"), { danger: true }))) return;
  const typed = await promptBox(t("Введите CLEAN для подтверждения"));
  if (typed !== "CLEAN") return;
  await save();
  await fetch("/api/backups", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  const data = { settings: db.settings, products: [], sales: [] };
  for (const c of COLLS) data[c] ??= [];
  await importAll(data);
  location.reload();
}

register({ id: "settings", icon: "⚙", title: () => t("Настройки"), render, mount });
