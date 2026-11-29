import { db } from "../store.js";
import { esc, rangeFor, dayKey, dayKeyToDate, toCsv, download, cents, sum } from "../util.js";
import { t, money, fmtNum, fmtDate, fmtDateTime, locale } from "../i18n.js";
import { head, on } from "../ui.js";
import { register, rerender } from "../router.js";
import { periodReport, stockValue, deadStock, debtMap } from "../domain.js";

const st = { range: "7d", from: dayKey(), to: dayKey() };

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

function render() {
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
  return `${head(t("Отчёты"), `${fmtDate(from)} — ${fmtDate(new Date(to.getTime() - 1))}`, `<button data-act="export">⇩ ${esc(t("Экспорт CSV"))}</button>`)}
<div class="toolbar"><select id="rRange" class="searchbox">${opts.map(([v, l]) => `<option value="${v}" ${st.range === v ? "selected" : ""}>${esc(l)}</option>`).join("")}</select>${st.range === "custom" ? `<input type="date" id="rFrom" class="searchbox" value="${st.from}"><input type="date" id="rTo" class="searchbox" value="${st.to}">` : ""}</div>
<div class="stats">${stat(t("Выручка (чистая)"), money(rep.net), `${t("продажи")} ${fmtNum(rep.total)} − ${t("возвраты")} ${fmtNum(rep.refunds)}`)}${stat(t("Валовая прибыль"), money(rep.profit), t("маржа") + " " + fmtNum(rep.margin * 100, 1) + "%", rep.profit < 0 ? "red" : "green")}${stat(t("Чеков"), rep.count, t("средний чек") + " " + money(rep.avgCheck))}${stat(t("Продано штук"), rep.units, t("скидок на") + " " + money(rep.discount))}${stat(t("Расходы из кассы"), money(rep.spent), t("списания по закупке") + " " + money(rep.writeoffCost))}${stat(t("Прибыль после расходов"), money(rep.profitAfterCosts), t("прибыль − расходы − списания"), rep.profitAfterCosts < 0 ? "red" : "")}</div>
<div class="grid cols2"><section class="panel pad"><h3 style="margin:0 0 8px">${esc(t("Выручка и прибыль по дням"))}</h3>${dayItems.length ? barChart(dayItems, { alt: true }) : `<div class="empty">${esc(t("Слишком длинный период для графика по дням"))}</div>`}<div class="legend"><span><i></i>${esc(t("Выручка"))}</span><span><i class="alt"></i>${esc(t("Прибыль"))}</span></div></section>
<section class="panel pad"><h3 style="margin:0 0 8px">${esc(t("Когда покупают (выручка по часам)"))}</h3><div class="heat">${rep.byHour.map((v, h) => `<div style="--p:${v ? Math.round(15 + 85 * (v / hourMax)) : 6}%" title="${h}:00 — ${fmtNum(v)}">${h}</div>`).join("")}</div><div class="muted" style="font-size:12px;margin-top:8px">${esc(t("Тёмнее — больше выручки. Подойдёт, чтобы планировать смены."))}</div>
<h3 style="margin:16px 0 8px">${esc(t("Способы оплаты"))}</h3>${[["cash", t("Наличные")], ["card", t("Карта")], ["transfer", t("Перевод")], ["debt", t("В долг")]].map(([k, l]) => `<div class="kv"><span>${esc(l)}</span><span style="display:flex;align-items:center;gap:10px"><span style="width:110px">${bar(M[k], methodTotal)}</span><b>${money(M[k])}</b></span></div>`).join("")}</section></div>
<div class="grid cols2" style="margin-top:14px"><section class="panel"><div class="pad"><h3 style="margin:0">${esc(t("По категориям"))}</h3></div><div class="tablewrap"><table><thead><tr><th>${esc(t("Категория"))}</th><th class="num">${esc(t("Шт"))}</th><th class="num">${esc(t("Выручка"))}</th><th class="num">${esc(t("Прибыль"))}</th><th>${esc(t("Доля"))}</th></tr></thead><tbody>${rep.byCategory.length ? rep.byCategory.map((c) => `<tr><td>${esc(t(c.name))}</td><td class="num">${c.qty}</td><td class="num">${money(c.revenue)}</td><td class="num">${money(c.profit)}</td><td style="min-width:90px">${bar(c.revenue, catTotal)}</td></tr>`).join("") : `<tr><td colspan="5" class="empty">${esc(t("Нет продаж за период"))}</td></tr>`}</tbody></table></div></section>
<section class="panel"><div class="pad"><h3 style="margin:0">${esc(t("Топ товаров"))}</h3></div><div class="tablewrap"><table><thead><tr><th>${esc(t("Товар"))}</th><th class="num">${esc(t("Шт"))}</th><th class="num">${esc(t("Выручка"))}</th><th class="num">${esc(t("Прибыль"))}</th><th>ABC</th></tr></thead><tbody>${abc.length ? abc.slice(0, 15).map((p) => `<tr><td>${esc(p.name)}</td><td class="num">${p.qty}</td><td class="num">${money(p.revenue)}</td><td class="num">${money(p.profit)}</td><td><span class="pill ${p.cls === "A" ? "green" : p.cls === "B" ? "amber" : ""}">${p.cls}</span></td></tr>`).join("") : `<tr><td colspan="5" class="empty">${esc(t("Нет продаж за период"))}</td></tr>`}</tbody></table></div>${abc.length ? `<div class="pad muted" style="font-size:12px">${esc(t("ABC: A ({a} товаров) дают 80% выручки — их нельзя допускать к нулю; C ({c}) — «хвост», его можно сократить.", { a: counts.A, c: counts.C }))}</div>` : ""}</section></div>
<div class="grid cols2" style="margin-top:14px"><section class="panel pad"><h3 style="margin-top:0">${esc(t("Склад сейчас"))}</h3><div class="kv"><span>${esc(t("Единиц на складе"))}</span><b>${sv.units}</b></div><div class="kv"><span>${esc(t("По закупочным ценам"))}</span><b>${money(sv.cost)}</b></div><div class="kv"><span>${esc(t("По розничным ценам"))}</span><b>${money(sv.retail)}</b></div><div class="kv"><span>${esc(t("Потенциальная наценка"))}</span><b>${money(sv.retail - sv.cost)}</b></div><div class="kv"><span>${esc(t("Долги клиентов"))}</span><b style="color:var(--red)">${money(debtTotal / 100)}</b></div></section>
<section class="panel"><div class="pad"><h3 style="margin:0">${esc(t("Залежавшийся товар"))}</h3><div class="muted" style="font-size:12px">${esc(t("Не продавался {d} дней, деньги заморожены: {x}", { d: db.settings.deadStockDays, x: money(deadCost / 100) }))}</div></div><div class="tablewrap" style="max-height:300px"><table><thead><tr><th>${esc(t("Товар"))}</th><th class="num">${esc(t("Остаток"))}</th><th class="num">${esc(t("Заморожено"))}</th><th>${esc(t("Последняя продажа"))}</th></tr></thead><tbody>${dead.length ? dead.slice(0, 25).map((x) => `<tr><td>${esc(x.product.name)}</td><td class="num">${x.product.stock}</td><td class="num">${money(x.frozen)}</td><td>${x.lastSale ? esc(fmtDate(new Date(x.lastSale))) : esc(t("никогда"))}</td></tr>`).join("") : `<tr><td colspan="4" class="empty">✔ ${esc(t("Всё продаётся"))}</td></tr>`}</tbody></table></div></section></div>
${rep.byUser.length > 1 ? `<section class="panel pad" style="margin-top:14px"><h3 style="margin-top:0">${esc(t("По кассирам"))}</h3>${rep.byUser.map((u) => `<div class="kv"><span>${esc(u.name)}</span><b>${money(u.revenue)}</b></div>`).join("")}</section>` : ""}`;
}

function mount(root) {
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
