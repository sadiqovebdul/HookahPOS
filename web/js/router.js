// Page registry, navigation and re-rendering. Pages register themselves on import.
const pages = new Map();
let current = "cash";
let rootEl = null;
let beforeGo = null;

export const register = (page) => pages.set(page.id, page);
export const allPages = () => Array.from(pages.values());
export const currentPage = () => current;
export const setRoot = (el) => (rootEl = el);
export const setBeforeGo = (fn) => (beforeGo = fn);
const listeners = new Set();
export const onNavigate = (fn) => (listeners.add(fn), () => listeners.delete(fn));

export function rerender() {
  const page = pages.get(current);
  if (!page || !rootEl) return;
  // A fresh wrapper per render: delegated listeners are bound to it and die with it,
  // so they can never pile up on the long-lived #main element.
  const wrap = document.createElement("div");
  wrap.className = "page page-" + current;
  wrap.innerHTML = page.render();
  rootEl.replaceChildren(wrap);
  page.mount?.(wrap);
  listeners.forEach((f) => f(current));
}

export async function go(id, opts = {}) {
  if (!pages.has(id)) return;
  if (beforeGo && !(await beforeGo(id))) return;
  pages.get(current)?.unmount?.();
  current = id;
  pages.get(id).onEnter?.(opts);
  rerender();
  window.scrollTo(0, 0);
}
