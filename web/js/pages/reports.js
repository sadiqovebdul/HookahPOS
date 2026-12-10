import { db } from "../store.js";
import { esc, rangeFor, dayKey, dayKeyToDate, toCsv, download, cents, sum } from "../util.js";
import { t, money, fmtNum, fmtDate, fmtDateTime, locale } from "../i18n.js";
import { head, on } from "../ui.js";
import { register, rerender } from "../router.js";
import { periodSummaryText, shareReport } from "../reporttext.js";
import { iconSend, iconChat } from "../icons.js";
import { payrollReport, previousPeriod, pctChange, periodReport, stockValue, deadStock, debtMap, assortment, isBundle } from "../domain.js";

const st = { range: "7d", from: dayKey(), to: dayKey(), tab: "overview", afilter: "all", alimit: 60 };

function barChart(items, { alt = null, height = 180 } = {}) {
  // items: [{label, value, value2?}]
  const W = 720, H = height, padL = 44, padB = 22, padT = 8;
  const max = Math.max(1, ...items.map((i) => Math.max(i.value, i.value2 ?? 0)));
  const nice = (() => { const p = Math.pow(10, Math.floor(Math.log10(max))); const m = max / p; return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p; })();
  const bw = (W - padL) / Math.max(1, items.length);
  const grid = [0, 0.5, 1].map((f) => { const y = padT + (H - padB - padT) * (1 - f); return `<line class="gridline" x1="${padL}" x2="${W}" y1="${y}" y2="${y}"/><text x="${padL - 6}" y="${y + 3}" text-anchor="end">${fmtNum(nice * f, 0)}</text>`; }).join("");
  const step = Math.ceil(items.length / 12);
  const bars = items.map((it, i) => {
    const x = padL + i * bw;
    const h1 = ((H - padB - padT) * it.value) / nice;
    const w = Math.max(2, bw * (alt ? 0.38 : 0.7));
    let out = `<rect class="barrect" x="${x + bw * 0.12}" y="${H - padB - h1}" width="${w}" height="${Math.max(0, h1)}" rx="2"><title>${esc(it.label)}: ${fmtNum(it.value)}</title></rect>`;
    if (alt && it.value2 !== undefined) {
      const h2 = ((H - padB - padT) * Math.max(0, it.value2)) / nice;
      out += `<rect class="barrect alt" x="${x + bw * 0.12 + w + 1}" y="${H - padB - h2}" width="${w}" height="${h2}" rx="2"><title>${esc(it.label)}: ${fmtNum(it.value2)}</title></rect>`;
    }
    if (i % step === 0) out += `<text x="${x + bw / 2}" y="${H - 6}" text-anchor="middle">${esc(it.label)}</text>`;
    return out;
  }).join("");
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img">${grid}${bars}</svg>`;
}

function daysBetween(from, to) {
  const out = [];
  for (let d = new Date(from); d < to; d.setDate(d.getDate() + 1)) out.push(dayKey(d));
  return out;
}

const RANGE_OPTS = () => [["today", t("Сегодня")], ["yesterday", t("Вчера")], ["7d", t("7 дней")], ["30d", t("30 дней")], ["month", t("Этот месяц")], ["lastmonth", t("Прошлый месяц")], ["year", t("Этот год")], ["all", t("Всё время")], ["custom", t("Период…")]];
const tabButtons = () => `<button class="${st.tab === "overview" ? "primary" : ""}" data-rtab="overview">${esc(t("Обзор"))}</button><button class="${st.tab === "assortment" ? "primary" : ""}" data-rtab="assortment">${esc(t("Анализ ассортимента"))}</button><button class="${st.tab === "payroll" ? "primary" : ""}" data-rtab="payroll">${esc(t("Зарплата"))}</button>`;
const toolbarHtml = () => `<div class="toolbar"><select id="rRange" class="searchbox">${RANGE_OPTS().map(([v, l]) => `<option value="${v}" ${st.range === v ? "selected" : ""}>${esc(l)}</option>`).join("")}</select>${st.range === "custom" ? `<input type="date" id="rFrom" class="searchbox" value="${st.from}"><input type="date" id="rTo" class="searchbox" value="${st.to}">` : ""}</div>`;

const FLAG_INFO = () => ({
  out: [t("Нет в наличии, а продаётся"), "red"],
  soon: [t("Скоро закончится (≤ 7 дней)"), "amber"],
  dead: [t("Не продаётся"), ""],
  over: [t("Слишком много (> 90 дней)"), ""],
  lowmargin: [t("Низкая маржа (< 15%)"), "amber"],
});

function assortmentView() {
  const [from, to] = rangeFor(st.range, st.from, st.to);
  const a = assortment(from, to);
  const info = FLAG_INFO();
  const chips = [["all", t("Все"), a.rows.length], ["hit", t("Хиты по прибыли"), Math.min(10, a.rows.filter((r) => r.profit > 0).length)], ...Object.keys(info).map((k) => [k, info[k][0], a.counts[k]])];
  let rows = a.rows;
  if (st.afilter === "hit") rows = rows.filter((r) => r.profit > 0).slice(0, 10);
  else if (st.afilter !== "all") rows = rows.filter((r) => r.flags.includes(st.afilter));
  const shown = rows.slice(0, st.alimit);
  const frozenAll = sum(a.rows, (r) => cents(r.frozen)) / 100;
  const tip = { all: t("Все активные товары: от самых прибыльных к менее прибыльным."), hit: t("10 товаров, которые принесли больше всего прибыли. Их нельзя допускать к нулю."), out: t("Эти товары продавались, но закончились — теряете продажи. Закажите."), soon: t("Остатка хватит меньше чем на неделю при нынешних продажах — пора заказывать."), dead: t("Лежат без продаж за период: деньги заморожены. Рассмотрите скидку, набор или возврат поставщику."), over: t("Запас больше чем на 90 дней продаж: не закупайте больше."), lowmargin: t("Наценка мала: проверьте цену или закупку.") }[st.afilter];
  return `${head(t("Анализ ассортимента"), `${fmtDate(from)} — ${fmtDate(new Date(to.getTime() - 1))} · ${t("дней в расчёте")}: ${a.span}`, `${tabButtons()}<button data-act="aexport">⇩ ${esc(t("Экспорт CSV"))}</button>`)}
${toolbarHtml()}
<div class="chips" style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px">${chips.map(([k, l, n]) => `<button class="small ${st.afilter === k ? "primary" : ""}" data-af="${k}">${esc(l)} <b>${n}</b></button>`).join("")}</div>
<div class="muted" style="margin-bottom:10px">${esc(tip || "")}${frozenAll ? ` · ${esc(t("Всего товара на складе по закупке"))}: ${esc(money(sum(a.rows, (r) => cents(r.stock * (r.bundle ? 0 : r.product.cost || 0))) / 100))}` : ""}</div>
<div class="panel tablewrap"><table><thead><tr><th>${esc(t("Товар"))}</th><th class="num">${esc(t("Продано"))}</th><th class="num">${esc(t("Выручка"))}</th><th class="num">${esc(t("Прибыль"))}</th><th class="num">${esc(t("Маржа"))}</th><th class="num">${esc(t("Остаток"))}</th><th class="num">${esc(t("Хватит на, дн."))}</th><th class="num">${esc(t("Заморожено"))}</th><th>${esc(t("Заметки"))}</th></tr></thead><tbody>${shown.length ? shown.map((r) => `<tr><td><b>${esc(r.product.name)}</b>${r.bundle ? ` <span class="pill">📦</span>` : ""}</td><td class="num">${r.qty}</td><td class="num">${money(r.revenue)}</td><td class="num">${money(r.profit)}</td><td class="num">${r.product.price > 0 && r.product.cost > 0 ? `<span class="pill ${r.marginPct < 15 ? "amber" : "green"}">${fmtNum(r.marginPct, 0)}%</span>` : "—"}</td><td class="num">${r.stock}</td><td class="num">${r.cover === null ? "—" : r.cover > 999 ? "999+" : fmtNum(r.cover, 0)}</td><td class="num">${r.frozen ? money(r.frozen) : "—"}</td><td>${r.flags.map((f) => `<span class="pill ${info[f][1]}" style="margin-right:4px">${esc(info[f][0])}</span>`).join("")}</td></tr>`).join("") : `<tr><td colspan="9" class="empty">${esc(t("Нет товаров в этой группе"))}</td></tr>`}</tbody></table></div>${rows.length > shown.length ? `<div style="text-align:center;margin-top:12px"><button data-act="amore">${esc(t("Показать ещё"))} (${rows.length - shown.length})</button></div>` : ""}
<div class="muted" style="font-size:12px;margin-top:10px">${esc(t("«Хватит на» — сколько дней хватит остатка при средних продажах за выбранный период. Товары из наборов учитываются по тому, что реально ушло со склада. Прибыль набора записана на сам набор."))}</div>`;
}

function payrollView() {
  const [from, to] = rangeFor(st.range, st.from, st.to);
  const p = payrollReport(from, to);
  const body = p.rows.length ? p.rows.map((r) => `<tr><td><b>${esc(r.name)}</b>${r.configured ? "" : ` <span class="muted" style="font-size:11px">${esc(t("ставка не задана"))}</span>`}</td><td class="num">${r.shifts}</td><td class="num">${r.checks}</td><td class="num">${esc(money(r.net))}</td><td class="num">${esc(money(r.shiftPay))}${r.rate ? `<div class="muted" style="font-size:11px">${esc(money(r.rate))} × ${r.shifts}</div>` : ""}</td><td class="num">${esc(money(r.pctPay))}${r.pct ? `<div class="muted" style="font-size:11px">${fmtNum(r.pct, 2)}%</div>` : ""}</td><td class="num"><b>${esc(money(r.total))}</b></td></tr>`).join("") : `<tr><td colspan="7" class="empty">${esc(t("Нет данных за период. Задайте ставку и процент в Настройки → Пользователи."))}</td></tr>`;
  return `${head(t("Зарплата"), `${fmtDate(from)} — ${fmtDate(new Date(to.getTime() - 1))}`, `${tabButtons()}<button data-act="pexport">⇩ ${esc(t("Экспорт CSV"))}</button>`)}
${toolbarHtml()}
<div class="panel tablewrap"><table><thead><tr><th>${esc(t("Сотрудник"))}</th><th class="num">${esc(t("Смен"))}</th><th class="num">${esc(t("Чеков"))}</th><th class="num">${esc(t("Продажи (чистые)"))}</th><th class="num">${esc(t("За смены"))}</th><th class="num">${esc(t("С продаж"))}</th><th class="num">${esc(t("К выплате"))}</th></tr></thead><tbody>${body}</tbody>${p.rows.length ? `<tfoot><tr><td colspan="6"><b>${esc(t("Итого к выплате"))}</b></td><td class="num"><b>${esc(money(p.total))}</b></td></tr></tfoot>` : ""}</table></div>
<div class="muted" style="font-size:12px;margin-top:10px">${esc(t("Смена засчитывается тому, кто её открыл. Продажи — чеки сотрудника без аннулированных, за вычетом возвратов по его чекам, выплаченных в этом периоде. Сотрудники сопоставляются по имени: если переименовать человека, старые чеки останутся на старом имени."))}</div>`;
}

function render() {
  if (st.tab === "payroll") return payrollView();
  return st.tab === "assortment" ? assortmentView() : overviewView();
}

function overviewView() {
  const [from, to] = rangeFor(st.range, st.from, st.to);
  const rep = periodReport(from, to);
  const days = daysBetween(from, to > new Date(Date.now() + 86400000) ? new Date(Date.now() + 86400000) : to);
  const showDays = days.length <= 92 ? days : [];
  const dayItems = showDays.map((k) => { const d = rep.byDay.get(k); const dt = dayKeyToDate(k); return { label: new Intl.DateTimeFormat(locale(), { day: "2-digit", month: "2-digit" }).format(dt), value: d?.revenue || 0, value2: d?.profit || 0 }; });
  const sv = stockValue();
  const dead = deadStock(Number(db.settings.deadStockDays) || 60);
  const deadCost = sum(dead, (x) => cents(x.frozen));
  const dm = debtMap();
  let debtTotal = 0;
  for (const v of dm.values()) debtTotal += cents(v);
  const hourMax = Math.max(1, ...rep.byHour);
  const cmpHtml = st.range === "all" ? "" : (() => {
    const [pf, pt] = previousPeriod(from, to);
    const prev = periodReport(pf, pt);
    const row = (label, a, b, fmt) => { const ch = pctChange(a, b); return `<tr><td>${esc(label)}</td><td class="num"><b>${fmt(a)}</b></td><td class="num">${fmt(b)}</td><td class="num">${ch === null ? "—" : `<span class="pill ${ch >= 0 ? "green" : "red"}">${ch >= 0 ? "▲" : "▼"} ${fmtNum(Math.abs(ch), 1)}%</span>`}</td></tr>`; };
    return `<section class="panel pad"><h3 style="margin:0 0 4px">${esc(t("Сравнение с прошлым периодом"))}</h3><div class="muted" style="font-size:12px;margin-bottom:8px">${esc(t("Прошлый период"))}: ${esc(fmtDate(pf))} — ${esc(fmtDate(new Date(pt.getTime() - 1)))}</div><div class="tablewrap"><table><thead><tr><th></th><th class="num">${esc(t("Сейчас"))}</th><th class="num">${esc(t("Раньше"))}</th><th class="num">Δ</th></tr></thead><tbody>${row(t("Выручка (чистая)"), rep.net, prev.net, money)}${row(t("Валовая прибыль"), rep.profit, prev.profit, money)}${row(t("Чеков"), rep.count, prev.count, (v) => String(v))}${row(t("Средний чек"), rep.avgCheck, prev.avgCheck, money)}</tbody></table></div></section>`;
  })();
  const wdNames = [t("Пн"), t("Вт"), t("Ср"), t("Чт"), t("Пт"), t("Сб"), t("Вс")];
  const wdItems = rep.byWeekday.map((v, i) => ({ label: wdNames[i], value: rep.weekdayDays[i] ? v / rep.weekdayDays[i] : 0 }));
  const wdHtml = `<section class="panel pad"><h3 style="margin:0 0 8px">${esc(t("По дням недели (в среднем за день)"))}</h3>${rep.count ? barChart(wdItems, { height: 170 }) : `<div class="empty">—</div>`}<div class="muted" style="font-size:12px;margin-top:6px">${esc(t("Средняя выручка в этот день недели за выбранный период"))}</div></section>`;
  const catTotal = sum(rep.byCategory, (c) => c.revenue) || 1;
  // ABC: A = products making the first 80% of revenue, B = next 15%, C = rest
  let acc = 0;
  const totalRev = sum(rep.byProduct, (p) => Math.max(0, p.revenue)) || 1;
  const abc = rep.byProduct.map((p) => { acc += Math.max(0, p.revenue); const share = acc / totalRev; return { ...p, cls: share - Math.max(0, p.revenue) / totalRev < 0.8 ? "A" : share - Math.max(0, p.revenue) / totalRev < 0.95 ? "B" : "C" }; });
  const counts = { A: abc.filter((x) => x.cls === "A").length, B: abc.filter((x) => x.cls === "B").length, C: abc.filter((x) => x.cls === "C").length };
  const opts = [["today", t("Сегодня")], ["yesterday", t("Вчера")], ["7d", t("7 дней")], ["30d", t("30 дней")], ["month", t("Этот месяц")], ["lastmonth", t("Прошлый месяц")], ["year", t("Этот год")], ["all", t("Всё время")], ["custom", t("Период…")]];
  const stat = (label, value, hint = "", color = "") => `<div class="panel stat"><div class="label">${esc(label)}</div><div class="value" ${color ? `style="color:var(--${color})"` : ""}>${value}</div>${hint ? `<div class="hint">${esc(hint)}</div>` : ""}</div>`;
  const M = rep.byMethod;
  const methodTotal = Math.max(1, M.cash + M.card + M.transfer + M.debt);
  const bar = (v, tot) => `<div class="bar"><i style="width:${Math.min(100, Math.round((v / (tot || 1)) * 100))}%"></i></div>`;
  return `${head(t("Отчёты"), `${fmtDate(from)} — ${fmtDate(new Date(to.getTime() - 1))}`, `${tabButtons()}<button data-act="export">⇩ ${esc(t("Экспорт CSV"))}</button><button data-share="tg" title="${esc(t("Отправить сводку в Telegram"))}">${iconSend()} Telegram</button><button data-share="wa" title="${esc(t("Отправить в WhatsApp"))}">${iconChat()} WhatsApp</button>`)}
${toolbarHtml()}
<div class="stats">${stat(t("Выручка (чистая)"), money(rep.net), `${t("продажи")} ${fmtNum(rep.total)} − ${t("возвраты")} ${fmtNum(rep.refunds)}`)}${stat(t("Валовая прибыль"), money(rep.profit), t("маржа") + " " + fmtNum(rep.margin * 100, 1) + "%", rep.profit < 0 ? "red" : "green")}${stat(t("Чеков"), rep.count, t("средний чек") + " " + money(rep.avgCheck))}${stat(t("Продано штук"), rep.units, t("скидок на") + " " + money(rep.discount))}${stat(t("Расходы из кассы"), money(rep.spent), t("списания по закупке") + " " + money(rep.writeoffCost))}${stat(t("Расходы магазина"), money(rep.bizSpent), t("аренда, зарплата и т.п. (страница «Расходы»)"))}${stat(t("Чистая прибыль"), money(rep.netProfit), t("прибыль − все расходы и списания"), rep.netProfit < 0 ? "red" : "green")}</div>
<div class="grid cols2"><section class="panel pad"><h3 style="margin:0 0 8px">${esc(t("Выручка и прибыль по дням"))}</h3>${dayItems.length ? barChart(dayItems, { alt: true }) : `<div class="empty">${esc(t("Слишком длинный период для графика по дням"))}</div>`}<div class="legend"><span><i></i>${esc(t("Выручка"))}</span><span><i class="alt"></i>${esc(t("Прибыль"))}</span></div></section>
<section class="panel pad"><h3 style="margin:0 0 8px">${esc(t("Когда покупают (выручка по часам)"))}</h3><div class="heat">${rep.byHour.map((v, h) => `<div style="--p:${v ? Math.round(15 + 85 * (v / hourMax)) : 6}%" title="${h}:00 — ${fmtNum(v)}">${h}</div>`).join("")}</div><div class="muted" style="font-size:12px;margin-top:8px">${esc(t("Тёмнее — больше выручки. Подойдёт, чтобы планировать смены."))}</div>
<h3 style="margin:16px 0 8px">${esc(t("Способы оплаты"))}</h3>${[["cash", t("Наличные")], ["card", t("Карта")], ["transfer", t("Перевод")], ["debt", t("В долг")]].map(([k, l]) => `<div class="kv"><span>${esc(l)}</span><span style="display:flex;align-items:center;gap:10px"><span style="width:110px">${bar(M[k], methodTotal)}</span><b>${money(M[k])}</b></span></div>`).join("")}</section></div>
<div class="grid cols2" style="margin-top:14px">${cmpHtml}${wdHtml}</div>
<div class="grid cols2" style="margin-top:14px"><section class="panel"><div class="pad"><h3 style="margin:0">${esc(t("По категориям"))}</h3></div><div class="tablewrap"><table><thead><tr><th>${esc(t("Категория"))}</th><th class="num">${esc(t("Шт"))}</th><th class="num">${esc(t("Выручка"))}</th><th class="num">${esc(t("Прибыль"))}</th><th>${esc(t("Доля"))}</th></tr></thead><tbody>${rep.byCategory.length ? rep.byCategory.map((c) => `<tr><td>${esc(t(c.name))}</td><td class="num">${c.qty}</td><td class="num">${money(c.revenue)}</td><td class="num">${money(c.profit)}</td><td style="min-width:90px">${bar(c.revenue, catTotal)}</td></tr>`).join("") : `<tr><td colspan="5" class="empty">${esc(t("Нет продаж за период"))}</td></tr>`}</tbody></table></div></section>
<section class="panel"><div class="pad"><h3 style="margin:0">${esc(t("Топ товаров"))}</h3></div><div class="tablewrap"><table><thead><tr><th>${esc(t("Товар"))}</th><th class="num">${esc(t("Шт"))}</th><th class="num">${esc(t("Выручка"))}</th><th class="num">${esc(t("Прибыль"))}</th><th>ABC</th></tr></thead><tbody>${abc.length ? abc.slice(0, 15).map((p) => `<tr><td>${esc(p.name)}</td><td class="num">${p.qty}</td><td class="num">${money(p.revenue)}</td><td class="num">${money(p.profit)}</td><td><span class="pill ${p.cls === "A" ? "green" : p.cls === "B" ? "amber" : ""}">${p.cls}</span></td></tr>`).join("") : `<tr><td colspan="5" class="empty">${esc(t("Нет продаж за период"))}</td></tr>`}</tbody></table></div>${abc.length ? `<div class="pad muted" style="font-size:12px">${esc(t("ABC: A ({a} товаров) дают 80% выручки — их нельзя допускать к нулю; C ({c}) — «хвост», его можно сократить.", { a: counts.A, c: counts.C }))}</div>` : ""}</section></div>
<div class="grid cols2" style="margin-top:14px"><section class="panel pad"><h3 style="margin-top:0">${esc(t("Склад сейчас"))}</h3><div class="kv"><span>${esc(t("Единиц на складе"))}</span><b>${sv.units}</b></div><div class="kv"><span>${esc(t("По закупочным ценам"))}</span><b>${money(sv.cost)}</b></div><div class="kv"><span>${esc(t("По розничным ценам"))}</span><b>${money(sv.retail)}</b></div><div class="kv"><span>${esc(t("Потенциальная наценка"))}</span><b>${money(sv.retail - sv.cost)}</b></div><div class="kv"><span>${esc(t("Долги клиентов"))}</span><b style="color:var(--red)">${money(debtTotal / 100)}</b></div></section>
<section class="panel"><div class="pad"><h3 style="margin:0">${esc(t("Залежавшийся товар"))}</h3><div class="muted" style="font-size:12px">${esc(t("Не продавался {d} дней, деньги заморожены: {x}", { d: db.settings.deadStockDays, x: money(deadCost / 100) }))}</div></div><div class="tablewrap" style="max-height:300px"><table><thead><tr><th>${esc(t("Товар"))}</th><th class="num">${esc(t("Остаток"))}</th><th class="num">${esc(t("Заморожено"))}</th><th>${esc(t("Последняя продажа"))}</th></tr></thead><tbody>${dead.length ? dead.slice(0, 25).map((x) => `<tr><td>${esc(x.product.name)}</td><td class="num">${x.product.stock}</td><td class="num">${money(x.frozen)}</td><td>${x.lastSale ? esc(fmtDate(new Date(x.lastSale))) : esc(t("никогда"))}</td></tr>`).join("") : `<tr><td colspan="4" class="empty">✔ ${esc(t("Всё продаётся"))}</td></tr>`}</tbody></table></div></section></div>
${rep.byUser.length > 1 ? `<section class="panel pad" style="margin-top:14px"><h3 style="margin-top:0">${esc(t("По кассирам"))}</h3>${rep.byUser.map((u) => `<div class="kv"><span>${esc(u.name)}</span><b>${money(u.revenue)}</b></div>`).join("")}</section>` : ""}`;
}

function mount(root) {
  on(root, "click", "[data-share]", (el) => {
    const [from, to] = rangeFor(st.range, st.from, st.to);
    shareReport(periodSummaryText(from, to), el.dataset.share);
  });
  on(root, "click", "[data-rtab]", (el) => { st.tab = el.dataset.rtab; rerender(); });
  on(root, "click", "[data-af]", (el) => { st.afilter = el.dataset.af; st.alimit = 60; rerender(); });
  on(root, "click", "[data-act=amore]", () => { st.alimit += 100; rerender(); });
  on(root, "click", "[data-act=pexport]", () => {
    const [from, to] = rangeFor(st.range, st.from, st.to);
    const p = payrollReport(from, to);
    download(`HookahPOS_payroll_${dayKey(from)}_${dayKey(new Date(to.getTime() - 1))}.csv`, toCsv([[t("Сотрудник"), t("Смен"), t("Чеков"), t("Продажи (чистые)"), t("Ставка за смену, AZN"), t("Процент с продаж, %"), t("За смены"), t("С продаж"), t("К выплате")], ...p.rows.map((r) => [r.name, r.shifts, r.checks, r.net, r.rate, r.pct, r.shiftPay, r.pctPay, r.total]), [t("Итого к выплате"), "", "", "", "", "", "", "", p.total]]));
  });
  on(root, "click", "[data-act=aexport]", () => {
    const [from, to] = rangeFor(st.range, st.from, st.to);
    const a = assortment(from, to);
    const info = FLAG_INFO();
    download(`HookahPOS_assortment_${dayKey(from)}_${dayKey(new Date(to.getTime() - 1))}.csv`, toCsv([[t("Товар"), t("Продано"), t("Выручка"), t("Прибыль"), t("Маржа, %"), t("Остаток"), t("Хватит на, дн."), t("Заморожено"), t("Заметки")], ...a.rows.map((r) => [r.product.name, r.qty, r.revenue, r.profit, Math.round(r.marginPct), r.stock, r.cover === null ? "" : Math.round(r.cover), r.frozen, r.flags.map((f) => info[f][0]).join("; ")])]), "text/csv;charset=utf-8");
  });
  on(root, "change", "#rRange", (el) => { st.range = el.value; rerender(); });
  on(root, "change", "#rFrom", (el) => { st.from = el.value || dayKey(); rerender(); });
  on(root, "change", "#rTo", (el) => { st.to = el.value || dayKey(); rerender(); });
  on(root, "click", "[data-act=export]", () => {
    const [from, to] = rangeFor(st.range, st.from, st.to);
    const rep = periodReport(from, to);
    download(`HookahPOS_report_${dayKey(from)}_${dayKey(new Date(to.getTime() - 1))}.csv`, toCsv([[t("Товар"), t("Шт"), t("Выручка"), t("Прибыль")], ...rep.byProduct.map((p) => [p.name, p.qty, p.revenue, p.profit])]), "text/csv;charset=utf-8");
  });
}

register({ id: "reports", icon: "▥", title: () => t("Отчёты"), render, mount });
