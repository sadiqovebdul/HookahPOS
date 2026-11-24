// Tiny UI kit: toast, modal dialogs, confirm/prompt, blocking overlay, event delegation.
import { $, esc } from "./util.js";
import { t } from "./i18n.js";

let toastTimer;
export function toast(msg, kind = "") {
  const el = $("#toast");
  if (!el) return;
  el.textContent = msg;
  el.className = "toast" + (kind ? " " + kind : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), kind === "bad" ? 5000 : 2800);
}

/** Delegated event listener: on(root, "click", "[data-act]", (el, ev) => …) */
export function on(root, type, selector, fn) {
  root.addEventListener(type, (ev) => {
    const el = ev.target.closest(selector);
    if (el && root.contains(el)) fn(el, ev);
  });
}

let modalDepth = 0;
/**
 * modal({title, body, ok, cancel, size, onOpen, onOk}) -> Promise<result|null>
 * onOk may return false to keep the dialog open, or a value to close with.
 */
export function modal({ title, body, ok = t("Сохранить"), cancel = t("Отмена"), size = "", onOpen, onOk, extra = "" }) {
  return new Promise((resolve) => {
    const root = $("#modalRoot");
    const wrap = document.createElement("div");
    wrap.className = "modalback";
    wrap.style.zIndex = String(40 + modalDepth * 2);
    wrap.innerHTML = `<div class="modal ${size}" role="dialog" aria-modal="true"><div class="modalhead"><h3>${esc(title)}</h3><button class="small ghost" data-x aria-label="${esc(t("Закрыть"))}">✕</button></div><div class="modalbody">${body}</div><div class="modalfoot">${extra}${cancel ? `<button data-cancel>${esc(cancel)}</button>` : ""}${ok ? `<button class="primary" data-ok>${esc(ok)}</button>` : ""}</div></div>`;
    root.appendChild(wrap);
    modalDepth++;
    const box = wrap.querySelector(".modal");
    let closed = false;
    const close = (value) => {
      if (closed) return;
      closed = true;
      document.removeEventListener("keydown", onKey, true);
      wrap.remove();
      modalDepth--;
      resolve(value);
    };
    const submit = async () => {
      const btn = box.querySelector("[data-ok]");
      if (btn?.disabled) return;
      if (btn) btn.disabled = true;
      try {
        const r = onOk ? await onOk(box, close) : true;
        if (r !== false) close(r === undefined ? true : r);
      } finally {
        if (btn && !closed) btn.disabled = false;
      }
    };
    const onKey = (e) => {
      if (wrap !== root.lastElementChild) return;
      if (e.key === "Escape") {
        e.stopPropagation();
        close(null);
      } else if (e.key === "Enter" && box.querySelector("[data-ok]") && !e.shiftKey && e.target.tagName !== "TEXTAREA" && e.target.tagName !== "BUTTON" && !e.target.closest("[data-noenter]")) {
        e.preventDefault();
        submit();
      }
    };
    document.addEventListener("keydown", onKey, true);
    box.querySelector("[data-x]").onclick = () => close(null);
    box.querySelector("[data-cancel]")?.addEventListener("click", () => close(null));
    box.querySelector("[data-ok]")?.addEventListener("click", submit);
    wrap.addEventListener("mousedown", (e) => {
      if (e.target === wrap && size !== "sticky") wrap._down = true;
    });
    onOpen?.(box, close);
    const first = box.querySelector("[autofocus], input:not([type=hidden]):not([disabled]), select, textarea");
    (first || box.querySelector("[data-ok]"))?.focus();
    if (first && first.select && first.tagName === "INPUT") first.select();
  });
}

export function confirmBox(message, { ok = t("Да"), cancel = t("Отмена"), danger = false, title = t("Подтверждение") } = {}) {
  return modal({ title, body: `<p style="margin:0;white-space:pre-line">${esc(message)}</p>`, ok, cancel, size: "narrow" }).then((r) => r === true);
}

/** Masked text/number prompt. Resolves to the string or null. */
export function promptBox(label, { title = "", type = "text", value = "", ok = t("OK"), hint = "", placeholder = "" } = {}) {
  return modal({
    title: title || label,
    size: "narrow",
    ok,
    body: `<div class="field"><label>${esc(label)}</label><input id="pbInput" type="${type}" value="${esc(value)}" placeholder="${esc(placeholder)}" autocomplete="off">${hint ? `<span class="hint">${esc(hint)}</span>` : ""}</div>`,
    onOk: (box) => box.querySelector("#pbInput").value,
  }).then((r) => (r === null || r === true ? null : r));
}

/** Full-screen blocking message (database unreachable, conflict with another window). */
export function blockScreen(title, text, buttonText, onClick) {
  let el = $("#blockRoot");
  if (!el) {
    el = document.createElement("div");
    el.id = "blockRoot";
    document.body.appendChild(el);
  }
  el.innerHTML = `<div class="blockback"><div class="blockbox"><h2 style="margin-top:0">${esc(title)}</h2><p class="muted" style="white-space:pre-line">${esc(text)}</p>${buttonText ? `<button class="primary big" id="blockBtn">${esc(buttonText)}</button>` : ""}</div></div>`;
  $("#blockBtn")?.addEventListener("click", onClick);
}
export const unblock = () => $("#blockRoot")?.replaceChildren();

export const pill = (text, kind = "") => `<span class="pill ${kind}">${esc(text)}</span>`;

export function head(title, sub = "", actions = "") {
  return `<div class="pagehead"><div><h1>${esc(title)}</h1>${sub ? `<div class="sub">${esc(sub)}</div>` : ""}</div><div class="head-actions">${actions}</div></div>`;
}

export function tabs(items, active, attr = "data-tab") {
  return `<div class="tabs" role="tablist">${items.map((it) => `<button class="tab ${it.id === active ? "active" : ""} ${it.hot ? "hot" : ""}" ${attr}="${it.id}" role="tab">${it.icon ? it.icon + " " : ""}${esc(it.label)}${it.badge ? `<span class="badge">${it.badge}</span>` : ""}</button>`).join("")}</div>`;
}
