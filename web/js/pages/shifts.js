import { db, get } from "../store.js";
import { esc, num, r2 } from "../util.js";
import { t, money, fmtDateTime, fmtNum } from "../i18n.js";
import { modal, toast, head, on, confirmBox } from "../ui.js";
import { register, rerender } from "../router.js";
import { currentShift, openShift, closeShift, shiftStats, addCashMove } from "../domain.js";
import { audit, userName, requireManager, isCashier, mine } from "../auth.js";
import { printZReport } from "../print.js";
import { autoShiftReport, shiftReportText, shareReport } from "../reporttext.js";
import { iconSend, iconChat } from "../icons.js";

export async function openShiftDialog() {
  if (currentShift()) return toast(t("Смена уже открыта")), true;
  const last = db.shifts.filter((s) => s.closedAt).slice(-1)[0];
  const suggested = last?.countedCash ?? "";
  const r = await modal({
    title: t("Открыть смену"),
    size: "narrow",
    ok: t("Открыть"),
    body: `<div class="field"><label>${esc(t("Наличных в кассе на начало, ₼"))}</label><input id="sFloat" inputmode="decimal" value="${suggested}" placeholder="0.00" autofocus><span class="hint">${esc(t("Размен, который лежит в ящике. Предлагается остаток после прошлой смены."))}</span></div>`,
    onOk: (box) => {
      const v = box.querySelector("#sFloat").value.trim();
      const n = v === "" ? 0 : num(v);
      if (!(n >= 0)) return toast(t("Неверная сумма"), "bad"), false;
      const res = openShift(n, userName());
      if (res.error) return toast(t("Смена уже открыта"), "bad"), false;
      audit("shift_open", "№" + res.shift.number + " / " + n);
      toast(t("Смена №{n} открыта", { n: res.shift.number }));
      return true;
    },
  });
  return r === true;
}

export async function closeShiftDialog() {
  const sh = currentShift();
  if (!sh) return false;
  const st = shiftStats(sh);
  const own = shiftStats(sh, mine); // a cashier sees only own sales in the list, but the amount expected in the drawer is for everyone
  const r = await modal({
    title: t("Закрыть смену №{n}", { n: sh.number }),
    ok: t("Закрыть смену"),
    body: `<div class="grid"><div class="panel pad" style="box-shadow:none">${summaryRows(isCashier() ? own : st, sh, isCashier())}${isCashier() ? `<div class="kv strong"><span>${esc(t("Должно быть наличными"))}</span><b>${money(st.expectedCash)}</b></div>` : ""}</div><div class="formgrid"><div class="field"><label>${esc(t("Посчитано наличными в ящике, ₼"))} *</label><input id="cCount" inputmode="decimal" autofocus placeholder="${fmtNum(st.expectedCash)}"></div><div class="field"><label>${esc(t("Комментарий"))}</label><input id="cNote" maxlength="200"></div></div><div id="diffBox" class="notice">${esc(t("Пересчитайте деньги и введите сумму — программа покажет расхождение."))}</div></div>`,
    onOpen: (box) => {
      const inp = box.querySelector("#cCount");
      inp.addEventListener("input", () => {
        const n = num(inp.value);
        const d = box.querySelector("#diffBox");
        if (!(n >= 0)) return;
        const diff = r2(n - st.expectedCash);
        d.className = "notice " + (diff === 0 ? "good" : diff > 0 ? "warn" : "bad");
        d.textContent = diff === 0 ? t("Сходится ✔") : (diff > 0 ? t("Излишек: ") : t("Недостача: ")) + money(Math.abs(diff));
      });
    },
    onOk: async (box) => {
      const n = num(box.querySelector("#cCount").value);
      if (!(n >= 0)) return toast(t("Введите посчитанную сумму"), "bad"), false;
      const res = closeShift(sh, n, box.querySelector("#cNote").value.trim(), userName());
      if (res.error) return toast(t("Смена уже закрыта"), "bad"), false;
      audit("shift_close", `№${sh.number}: ${sh.diff >= 0 ? "+" : ""}${sh.diff}`);
      return true;
    },
  });
  if (r === true) {
    toast(t("Смена закрыта"));
    autoShiftReport(sh); // Telegram, if set up
    // a fresh copy (also into the extra folder) at the end of every shift, after the closing is on disk
    import("../store.js").then((m) => m.save()).then(() => fetch("/api/backups", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).catch(() => {});
    if (!isCashier() && (await confirmBox(t("Распечатать Z-отчёт?"), { ok: t("Печать"), cancel: t("Позже") }))) printZReport(sh);
    return true;
  }
  return false;
}

export async function cashMoveDialog(type) {
  const titles = { expense: t("Расход из кассы"), withdrawal: t("Изъятие (инкассация)"), deposit: t("Внесение в кассу") };
  const hints = {
    expense: t("Деньги потрачены на нужды магазина (вода, доставка, аренда…). Уменьшает прибыль."),
    withdrawal: t("Владелец забрал выручку. Деньги из ящика уходят, но это не расход."),
    deposit: t("Положили деньги в ящик (размен). Не является продажей."),
  };
  const r = await modal({
    title: titles[type],
    size: "narrow",
    body: `<div class="grid"><div class="notice">${esc(hints[type])}</div><div class="field"><label>${esc(t("Сумма"))}, ₼ *</label><input id="mAmt" inputmode="decimal" autofocus></div><div class="field"><label>${esc(t("Причина"))} *</label><input id="mWhy" maxlength="120"></div></div>`,
    onOk: (box) => {
      const a = num(box.querySelector("#mAmt").value);
      const why = box.querySelector("#mWhy").value.trim();
      if (!(a > 0)) return toast(t("Укажите сумму"), "bad"), false;
      if (!why) return toast(t("Укажите причину"), "bad"), false;
      if (!currentShift() && db.settings.requireShift) return toast(t("Сначала откройте смену"), "bad"), false;
      addCashMove({ type, amount: a, reason: why, user: userName() });
      audit("cash_" + type, `${a} — ${why}`);
      toast(t("Записано"));
      return true;
    },
  });
  return r === true;
}

function summaryRows(st, sh, own = false) {
  const kv = (k, v, cls = "") => `<div class="kv ${cls}"><span>${esc(k)}</span><b>${v}</b></div>`;
  return (
    kv(t("Чеков"), st.count) + kv(t("Продажи"), money(st.total)) + kv(t("Возвраты"), "−" + money(st.refunds)) + kv(t("Итого выручка"), money(st.net)) +
    kv(t("Наличные"), money(st.byMethod.cash)) + kv(t("Карта"), money(st.byMethod.card)) + kv(t("Перевод"), money(st.byMethod.transfer)) +
    (st.debt ? kv(t("Продано в долг"), money(st.debt)) : "") +
    (st.debtByMethod.cash ? kv(t("Погашения долгов наличными"), money(st.debtByMethod.cash)) : "") +
    (own ? "" : kv(t("Размен на начало"), money(sh.openingCash))) +
    (st.refundByMethod.cash ? kv(t("Возвраты наличными"), "−" + money(st.refundByMethod.cash)) : "") +
    (st.cashOut ? kv(t("Расходы и изъятия"), "−" + money(st.cashOut)) : "") + (st.cashIn ? kv(t("Внесения"), money(st.cashIn)) : "") +
    (own ? "" : kv(t("Должно быть наличными"), money(st.expectedCash), "strong"))
  );
}

const TYPE_LABEL = () => ({ expense: t("Расход"), withdrawal: t("Изъятие"), deposit: t("Внесение") });

function render() {
  const sh = currentShift();
  const closed = db.shifts.filter((s) => s.closedAt).slice().reverse().slice(0, 40);
  let cur = "";
  if (sh) {
    const st = shiftStats(sh, isCashier() ? mine : null);
    const moves = st.expenses.slice().reverse();
    cur = `<div class="grid cols2"><section class="panel pad"><h3 style="margin-top:0">${esc(t("Смена №{n}", { n: sh.number }))} <span class="pill green">${esc(t("открыта"))}</span></h3><div class="muted" style="margin-bottom:8px">${esc(fmtDateTime(sh.openedAt))}${sh.openedBy ? " · " + esc(sh.openedBy) : ""}</div>${summaryRows(st, sh, isCashier())}<div class="actions" style="margin-top:14px"><button class="primary" data-act="close">${esc(t("Закрыть смену"))}</button>${isCashier() ? "" : `<button data-act="x">🖨 ${esc(t("X-отчёт"))}</button>`}</div></section>
<section class="panel pad"><h3 style="margin-top:0">${esc(t("Движение денег в кассе"))}</h3><div class="actions" style="margin-bottom:12px"><button data-act="expense">− ${esc(t("Расход"))}</button><button data-act="withdrawal">⇩ ${esc(t("Изъятие"))}</button><button data-act="deposit">＋ ${esc(t("Внесение"))}</button></div>${moves.length ? `<div class="tablewrap"><table><tbody>${moves.map((e) => `<tr><td>${esc(fmtDateTime(e.date))}</td><td>${esc(TYPE_LABEL()[e.type] || e.type)}</td><td>${esc(e.reason)}</td><td class="num">${e.type === "deposit" ? "+" : "−"}${money(e.amountAzn)}</td></tr>`).join("")}</tbody></table></div>` : `<div class="empty">${esc(t("Пока нет расходов, изъятий и внесений"))}</div>`}</section></div>`;
  } else {
    cur = `<div class="panel pad" style="text-align:center;padding:36px"><h3 style="margin-top:0">${esc(t("Смена не открыта"))}</h3><p class="muted">${esc(t("Откройте смену, укажите размен — и можно продавать."))}</p><button class="primary big" data-act="open">${esc(t("Открыть смену"))}</button></div>`;
  }
  return `${head(t("Смена и касса"), t("Открытие, закрытие, расходы, Z-отчёт"))}${cur}${isCashier() ? "" : `<h2 class="section-title">${esc(t("Прошлые смены"))}</h2><div class="panel tablewrap"><table><thead><tr><th>№</th><th>${esc(t("Открыта"))}</th><th>${esc(t("Закрыта"))}</th><th>${esc(t("Кассир"))}</th><th class="num">${esc(t("Выручка"))}</th><th class="num">${esc(t("Расхождение"))}</th><th></th></tr></thead><tbody>${closed.length ? closed.map((s) => `<tr><td><b>${esc(s.number)}</b></td><td>${esc(fmtDateTime(s.openedAt))}</td><td>${esc(fmtDateTime(s.closedAt))}</td><td>${esc(s.closedBy || s.openedBy || "")}</td><td class="num">${money(s.summary?.net ?? 0)}</td><td class="num">${s.diff ? `<span class="pill ${s.diff < 0 ? "red" : "amber"}">${s.diff > 0 ? "+" : ""}${fmtNum(s.diff)}</span>` : `<span class="pill green">0</span>`}</td><td><button class="small" data-z="${s.id}">🖨 Z</button><button class="small" data-share="tg:${s.id}" title="${esc(t("Отправить отчёт в Telegram"))}">${iconSend()}</button><button class="small" data-share="wa:${s.id}" title="${esc(t("Отправить в WhatsApp"))}">${iconChat()}</button></td></tr>`).join("") : `<tr><td colspan="7" class="empty">${esc(t("Закрытых смен пока нет"))}</td></tr>`}</tbody></table></div>`}`;
}

function mount(root) {
  on(root, "click", "[data-act]", async (el) => {
    const a = el.dataset.act;
    if (a === "open") await openShiftDialog();
    else if (a === "close") await closeShiftDialog();
    else if (a === "x") currentShift() && printZReport(currentShift());
    else if (["expense", "withdrawal", "deposit"].includes(a)) {
      if (a !== "expense" && !(await requireManager(t("изъятие и внесение")))) return;
      await cashMoveDialog(a);
    }
    rerender();
  });
  on(root, "click", "[data-share]", (el) => {
    const [via, id] = el.dataset.share.split(":");
    const s = get("shifts", id);
    if (s) shareReport(shiftReportText(s), via);
  });
  on(root, "click", "[data-z]", (el) => {
    const s = get("shifts", el.dataset.z);
    if (s) printZReport(s);
  });
}

register({ id: "shift", icon: "◴", title: () => t("Смена"), render, mount });
