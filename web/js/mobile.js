// Read-only reports for a phone on the shop's Wi-Fi. The data comes from /m/data (the
// computer sends it only to whoever knows the secret from the link) and is never written back.
import { db, loadSnapshot } from "./store.js";
import { esc, rangeFor, dayKey, dayKeyToDate, cents, sum } from "./util.js";
import { t, getLang, setLang, money, fmtNum, fmtTime, fmtDateTime, locale } from "./i18n.js";
import { periodReport, shiftStats, currentShift, debtMap, lowStock, minOf, salePayments } from "./domain.js";

const KEY = "hookah_m_token";
const st = { range: "today", error: "", loaded: 0, busy: false };
let token = "";

function readToken() {
  const h = decodeURIComponent((location.hash || "").replace(/^#/, "")).trim();
  if (h) {
    token = h;
    try { localStorage.setItem(KEY, h); } catch {}
    history.replaceState(null, "", location.pathname);
  } else {
    try { token = localStorage.getItem(KEY) || ""; } catch {}
  }
}

async function refresh() {
  if (!token) { st.error = t("Откройте ссылку из настроек кассы (раздел «Отчёты на телефоне»)."); draw(); return; }
  st.busy = true;
  try {
    const r = await fetch("/m/data", { headers: { "X-Token": token }, cache: "no-store" });
    if (r.status === 403) st.error = t("Ссылка устарела или отключена. Откройте новую ссылку из настроек кассы.");
    else if (r.status === 429) st.error = t("Слишком много попыток. Подождите минуту.");
    else if (!r.ok) st.error = t("Ошибка чтения данных") + " (" + r.status + ")";
    else {
      const body = await r.json();
      if (body.data) loadSnapshot(body.data, body.rev);
      st.error = "";
      st.loaded = Date.now();
    }
  } catch {
    st.error = t("Нет связи с кассой: компьютер выключен или телефон не в Wi-Fi магазина.");
  }
  st.busy = false;
  draw();
}

function chart(days) {
  if (days.length < 2) return "";
  const W = 320, H = 150, padL = 34, padB = 18, padT = 6;
  const max = Math.max(1, ...days.map((d) => Math.max(d.revenue, d.profit)));
  const bw = (W - padL) / days.length;
  const grid = [0, 0.5, 1].map((f) => { const y = padT + (H - padB - padT) * (1 - f); return `<line class="gl" x1="${padL}" x2="${W}" y1="${y}" y2="${y}"/><text x="${padL - 4}" y="${y + 3}" text-anchor="end">${fmtNum(max * f, 0)}</text>`; }).join("");
  const step = Math.ceil(days.length / 6);
  const bars = days.map((d, i) => {
    const x = padL + i * bw, w = Math.max(2, bw * 0.38);
    const h1 = ((H - padB - padT) * d.revenue) / max, h2 = ((H - padB - padT) * Math.max(0, d.profit)) / max;
    return `<rect class="b1" x="${x + bw * 0.1}" y="${H - padB - h1}" width="${w}" height="${Math.max(0, h1)}" rx="2"/><rect class="b2" x="${x + bw * 0.1 + w + 1}" y="${H - padB - h2}" width="${w}" height="${h2}" rx="2"/>${i % step === 0 ? `<text x="${x + bw / 2}" y="${H - 5}" text-anchor="middle">${esc(d.label)}</text>` : ""}`;
  }).join("");
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img">${grid}${bars}</svg><div class="legend"><span><i style="background:var(--accent)"></i>${esc(t("Выручка"))}</span><span><i style="background:var(--green)"></i>${esc(t("Прибыль"))}</span></div>`;
}

function body() {
  const [from, to] = rangeFor(st.range);
  const rep = periodReport(from, to);
  const kpi = (l, v, h = "") => `<div class="card"><div class="lbl">${esc(l)}</div><div class="val">${v}</div>${h ? `<div class="hint">${esc(h)}</div>` : ""}</div>`;
  const dayList = [];
  for (const [k, v] of rep.byDay) dayList.push({ label: new Intl.DateTimeFormat(locale(), { day: "2-digit", month: "2-digit" }).format(dayKeyToDate(k)), revenue: v.revenue, profit: v.profit });
  const M = rep.byMethod;
  const mTot = Math.max(1, M.cash + M.card + M.transfer + M.debt);
  const bar = (v) => `<div class="bar"><i style="width:${Math.min(100, Math.round((v / mTot) * 100))}%"></i></div>`;
  const methods = [["cash", t("Наличные")], ["card", t("Карта")], ["transfer", t("Перевод")], ["debt", t("В долг")]].map(([k, l]) => `<div><div class="kv"><span>${esc(l)}</span><b>${money(M[k] || 0)}</b></div>${bar(M[k] || 0)}</div>`).join("");

  // current shift
  const sh = currentShift();
  let shiftHtml = `<div class="muted">${esc(t("Смена не открыта"))}</div>`;
  if (sh) {
    const ss = shiftStats(sh);
    shiftHtml = `<div class="kv"><span>${esc(t("Смена №{n}", { n: sh.number }))}</span><b><span class="pill green">${esc(t("открыта"))}</span></b></div><div class="kv"><span>${esc(t("Открыта"))}</span><b>${esc(fmtDateTime(sh.openedAt))}</b></div><div class="kv"><span>${esc(t("Чеков"))}</span><b>${ss.count}</b></div><div class="kv"><span>${esc(t("Выручка (чистая)"))}</span><b>${money(ss.net)}</b></div><div class="kv"><span>${esc(t("Должно быть наличными"))}</span><b>${money(ss.expectedCash)}</b></div>`;
  }

  // debts
  const dm = debtMap();
  let debtTotal = 0;
  for (const v of dm.values()) debtTotal += cents(v);
  const debtors = db.customers.map((c) => ({ c, d: dm.get(c.id) || 0 })).filter((x) => x.d > 0).sort((a, b) => b.d - a.d);
  const debtHtml = debtors.length ? debtors.slice(0, 6).map((x) => `<div class="kv"><span>${esc(x.c.name)}${x.c.phone ? ` <a class="muted" href="tel:${esc(x.c.phone)}">${esc(x.c.phone)}</a>` : ""}</span><b style="color:var(--red)">${money(x.d)}</b></div>`).join("") + (debtors.length > 6 ? `<div class="hint">+${debtors.length - 6}</div>` : "") : `<div class="muted">${esc(t("Долгов нет"))}</div>`;

  // low stock
  const low = lowStock().sort((a, b) => a.stock - b.stock).slice(0, 15);
  const lowHtml = low.length ? low.map((p) => `<div class="kv"><span>${esc(p.name)}</span><b><span class="pill ${p.stock <= 0 ? "red" : "amber"}">${fmtNum(p.stock, 0)}</span> <span class="muted">/ ${fmtNum(minOf(p), 0)}</span></b></div>`).join("") : `<div class="muted">${esc(t("Всё в наличии"))}</div>`;

  // top products
  const top = rep.byProduct.slice(0, 10);
  const topHtml = top.length ? top.map((p) => `<div class="kv"><span>${esc(p.name)} <span class="muted">×${p.qty}</span></span><b>${money(p.revenue)}</b></div>`).join("") : `<div class="muted">—</div>`;

  // latest receipts
  const last = db.sales.filter((s) => !s.voided).slice().sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, 10);
  const methodName = { cash: t("Наличные"), card: t("Карта"), transfer: t("Перевод") };
  const lastHtml = last.length ? last.map((s) => { const pm = salePayments(s)[0]?.method; return `<div class="kv"><span>№${esc(s.number)} <span class="muted">${esc([fmtDateTime(s.date), s.user, pm ? methodName[pm] || pm : "", s.debtAzn > 0 ? t("В долг") : ""].filter(Boolean).join(" · "))}</span></span><b>${money(s.totalAzn)}</b></div>`; }).join("") : `<div class="muted">—</div>`;

  const users = rep.byUser.length > 1 ? `<div class="card"><h2>${esc(t("По кассирам"))}</h2>${rep.byUser.map((u) => `<div class="kv"><span>${esc(u.name || "—")}</span><b>${money(u.revenue)}</b></div>`).join("")}</div>` : "";

  return `<div class="kpis">${kpi(t("Выручка (чистая)"), money(rep.net), `${t("продажи")} ${fmtNum(rep.total)} − ${t("возвраты")} ${fmtNum(rep.refunds)}`)}${kpi(t("Валовая прибыль"), money(rep.profit))}${kpi(t("Чеков"), String(rep.count))}${kpi(t("Средний чек"), money(rep.avgCheck))}</div>
${dayList.length > 1 ? `<div class="card"><h2>${esc(t("Выручка и прибыль по дням"))}</h2>${chart(dayList)}</div>` : ""}
<div class="card"><h2>${esc(t("Способы оплаты"))}</h2>${methods}</div>
<div class="card"><h2>${esc(t("Текущая смена"))}</h2>${shiftHtml}</div>
<div class="card"><h2>${esc(t("Должны магазину"))}: ${money(debtTotal / 100)}</h2>${debtHtml}</div>
<div class="card"><h2>${esc(t("Заканчивается на складе"))}</h2>${lowHtml}</div>
<div class="card"><h2>${esc(t("Топ товаров"))}</h2>${topHtml}</div>
${users}
<div class="card"><h2>${esc(t("Последние чеки"))}</h2>${lastHtml}</div>`;
}

function draw() {
  const opts = [["today", t("Сегодня")], ["yesterday", t("Вчера")], ["7d", t("7 дней")], ["month", t("Этот месяц")], ["lastmonth", t("Прошлый месяц")]];
  const hasData = st.loaded > 0;
  const upd = hasData ? `${t("Обновлено")}: ${fmtTime(st.loaded)}` : "";
  document.documentElement.lang = getLang();
  document.getElementById("app").innerHTML = `<header><h1>${esc(hasData ? db.settings.storeName || "Hookah POS" : "Hookah POS")}</h1>${["ru", "az", "en"].map((l) => `<button data-lang="${l}" class="${l === getLang() ? "on" : ""}" style="padding:6px 9px;min-height:36px">${l.toUpperCase()}</button>`).join("")}<button data-act="refresh" aria-label="${esc(t("Обновить"))}">${st.busy ? "…" : "⟳"}</button></header>
${st.error ? `<div class="err">${esc(st.error)}</div>` : ""}
${hasData ? `<div class="row" role="tablist">${opts.map(([v, l]) => `<button data-range="${v}" class="${st.range === v ? "on" : ""}">${esc(l)}</button>`).join("")}</div><div class="hint" style="margin:-4px 0 10px">${esc(upd)}</div>${body()}` : ""}
<div class="hint" style="text-align:center;margin-top:18px">${esc(t("Техподдержка"))}: <a href="tel:+994553292530" style="color:inherit">+994-55-329-25-30</a> · <a href="https://wa.me/994553292530" target="_blank" rel="noopener noreferrer" style="color:inherit">WhatsApp</a></div>`;
}

document.addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  if (b.dataset.lang) { setLang(b.dataset.lang); draw(); }
  else if (b.dataset.range) { st.range = b.dataset.range; draw(); }
  else if (b.dataset.act === "refresh") refresh();
});
document.addEventListener("visibilitychange", () => { if (!document.hidden && Date.now() - st.loaded > 20000) refresh(); });
setInterval(() => { if (!document.hidden) refresh(); }, 60000);

window.addEventListener("hashchange", () => { readToken(); st.loaded = 0; refresh(); }); // a new link opened in the same tab
readToken();
draw();
refresh();
