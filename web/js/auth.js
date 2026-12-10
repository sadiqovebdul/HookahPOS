// Users, roles and the admin override. Secrets are PBKDF2-hashed; the salted SHA-256
// of the old versions is accepted once and silently upgraded on first successful login.
import { db, put, touchSettings } from "./store.js";
import { uid, esc, nowIso, num } from "./util.js";
import { t } from "./i18n.js";
import { modal, promptBox, toast, blockScreen, unblock } from "./ui.js";

export const session = { user: null, elevatedUntil: 0 };
const ITER = 150000;

const b64 = (bytes) => btoa(String.fromCharCode(...bytes));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const hex = (buf) => Array.from(new Uint8Array(buf)).map((x) => x.toString(16).padStart(2, "0")).join("");

async function pbkdf2(secret, saltBytes, iter) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: saltBytes, iterations: iter }, key, 256);
  return b64(new Uint8Array(bits));
}

export async function makeSecret(secret) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return { alg: "pbkdf2", iter: ITER, salt: b64(salt), hash: await pbkdf2(secret, salt, ITER) };
}

export async function verifySecret(user, secret) {
  if (!user?.hash) return false;
  try {
    if (user.alg === "sha256") {
      const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(user.salt) + "|" + secret));
      if (hex(d) !== user.hash) return false;
      Object.assign(user, await makeSecret(secret)); // upgrade the legacy hash
      return true;
    }
    return (await pbkdf2(secret, unb64(user.salt), user.iter || ITER)) === user.hash;
  } catch {
    return false;
  }
}

export const users = () => db.settings.users || [];
export const hasAdmin = () => users().some((u) => u.role === "admin");
export const isAdmin = () => session.user?.role === "admin";
export const isCashier = () => session.user?.role === "cashier";
export const userName = () => session.user?.name || "";
/** A cashier sees only the records (sales, returns, cash moves…) made under their own name; the administrator sees everything. */
export const mine = (rec) => !isCashier() || (rec.user || "") === userName();

export function audit(action, details = "") {
  put("audit", { id: uid(), at: nowIso(), user: userName(), action, details: String(details) });
}

async function tryVerify(user, secret) {
  const legacy = user.alg === "sha256";
  const ok = await verifySecret(user, secret);
  if (ok && legacy) touchSettings();
  return ok;
}

/**
 * Gate for sensitive actions. Passes when an admin is signed in, when no admin has been
 * configured yet, or after the admin password was typed (valid for 3 minutes). With {fresh:true} the
 * password is asked every time.
 */
export async function requireAdmin(reason = "", { fresh = false } = {}) {
  if (!hasAdmin()) return true;
  // fresh: always ask (used when opening Settings), even for a signed-in admin and even right after a previous entry.
  if (!fresh && (isAdmin() || Date.now() < session.elevatedUntil)) return true;
  const secret = await promptBox(t("Пароль администратора"), {
    type: "password",
    title: reason ? t("Требуется администратор: {r}", { r: reason }) : t("Требуется администратор"),
    ok: t("Подтвердить"),
  });
  if (!secret) return false;
  for (const u of users().filter((x) => x.role === "admin")) {
    if (await tryVerify(u, secret)) {
      session.elevatedUntil = Date.now() + 3 * 60 * 1000;
      audit("admin_override", reason);
      return true;
    }
  }
  toast(t("Неверный пароль"), "bad");
  return false;
}

/** Start-up lock screen (only when login is switched on and users exist). */
export function loginScreen() {
  return new Promise((resolve) => {
    let selected = users()[0]?.id;
    const draw = () => {
      blockScreen(t("Вход в кассу"), "", "", null);
      const box = document.querySelector("#blockRoot .blockbox");
      box.innerHTML = `<h2 style="margin-top:0">${esc(t("Вход в кассу"))}</h2><div class="loginusers">${users()
        .map((u) => `<button data-u="${u.id}" class="${u.id === selected ? "active" : ""}">${esc(u.name)}${u.role === "admin" ? " ★" : ""}</button>`)
        .join("")}</div><div class="field"><input id="loginSecret" type="password" placeholder="${esc(t("Пароль или PIN"))}" autocomplete="off" style="text-align:center;font-size:20px;letter-spacing:4px"></div><p id="loginErr" class="muted" style="min-height:20px"></p><button class="primary big" id="loginGo">${esc(t("Войти"))}</button>`;
      box.querySelectorAll("[data-u]").forEach((b) => (b.onclick = () => ((selected = b.dataset.u), draw())));
      const input = box.querySelector("#loginSecret");
      input.focus();
      const go = async () => {
        const u = users().find((x) => x.id === selected);
        if (u && (await tryVerify(u, input.value))) {
          session.user = u;
          audit("login");
          unblock();
          resolve(u);
        } else {
          box.querySelector("#loginErr").textContent = t("Неверный пароль");
          input.value = "";
          input.focus();
        }
      };
      box.querySelector("#loginGo").onclick = go;
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") go();
      });
    };
    draw();
  });
}

export function logout() {
  audit("logout");
  session.user = null;
  session.elevatedUntil = 0;
}

/** Form for creating/editing a user. */
export async function userDialog(user) {
  const isNew = !user;
  const u = user || { id: uid(), name: "", role: users().length ? "cashier" : "admin" };
  return modal({
    title: isNew ? t("Новый пользователь") : t("Пользователь: {n}", { n: u.name }),
    size: "narrow",
    body: `<div class="grid"><div class="field"><label>${esc(t("Имя"))}</label><input id="uName" value="${esc(u.name)}"></div><div class="field"><label>${esc(t("Роль"))}</label><select id="uRole"><option value="admin" ${u.role === "admin" ? "selected" : ""}>${esc(t("Администратор"))}</option><option value="cashier" ${u.role === "cashier" ? "selected" : ""}>${esc(t("Кассир"))}</option></select></div><div class="field"><label>${esc(t("Ставка за смену, AZN"))}</label><input id="uRate" inputmode="decimal" value="${u.salaryShift || ""}" placeholder="0"></div><div class="field"><label>${esc(t("Процент с продаж, %"))}</label><input id="uPct" inputmode="decimal" value="${u.salaryPct || ""}" placeholder="0"></div><div class="field"><label>${esc(isNew ? t("Пароль или PIN (мин. 4 символа)") : t("Новый пароль или PIN (пусто = не менять)"))}</label><input id="uSecret" type="password" autocomplete="new-password"></div></div>`,
    onOk: async (box) => {
      const name = box.querySelector("#uName").value.trim();
      const role = box.querySelector("#uRole").value;
      const secret = box.querySelector("#uSecret").value;
      const rate = num(box.querySelector("#uRate").value || 0), pct = num(box.querySelector("#uPct").value || 0);
      if (!name) return toast(t("Укажите имя"), "bad"), false;
      if (!(rate >= 0) || !(pct >= 0) || pct > 100) return toast(t("Ставка не может быть отрицательной, процент — от 0 до 100"), "bad"), false;
      if ((isNew || secret) && secret.length < 4) return toast(t("Минимум 4 символа"), "bad"), false;
      if (users().some((x) => x.id !== u.id && x.name.toLowerCase() === name.toLowerCase())) return toast(t("Такое имя уже есть"), "bad"), false;
      if (!isNew && u.role === "admin" && role !== "admin" && users().filter((x) => x.role === "admin").length === 1) return toast(t("Нельзя убрать последнего администратора"), "bad"), false;
      u.name = name;
      u.role = role;
      u.salaryShift = rate || 0;
      u.salaryPct = pct || 0;
      if (secret) Object.assign(u, await makeSecret(secret));
      delete u.legacy;
      if (isNew) db.settings.users.push(u);
      touchSettings();
      audit(isNew ? "user_add" : "user_edit", name + " / " + role);
      return true;
    },
  });
}

/** Gate for everyday management actions: only a signed-in cashier is asked for the admin password. */
export async function requireManager(reason = "") {
  if (!isCashier()) return true;
  return requireAdmin(reason);
}
