import { db, get, put, del } from "../store.js";
import { esc, uid, cents } from "../util.js";
import { t, money, fmtDateTime } from "../i18n.js";
import { modal, toast, confirmBox, head, on } from "../ui.js";
import { register, rerender, go } from "../router.js";
import { requireAdmin, audit } from "../auth.js";

export async function supplierDialog(s) {
  const x = s || { id: uid() };
  const r = await modal({
    title: s ? t("Поставщик: {n}", { n: s.name }) : t("Новый поставщик"),
    body: `<div class="formgrid"><div class="field wide"><label>${esc(t("Название"))} *</label><input id="sName" value="${esc(x.name || "")}" maxlength="80"></div><div class="field"><label>${esc(t("Телефон"))}</label><input id="sPhone" value="${esc(x.phone || "")}" maxlength="30"></div><div class="field"><label>${esc(t("Контактное лицо"))}</label><input id="sContact" value="${esc(x.contact || "")}" maxlength="60"></div><div class="field wide"><label>${esc(t("Заметка (условия, сроки доставки…)"))}</label><input id="sNote" value="${esc(x.note || "")}" maxlength="200"></div></div>`,
    onOk: (box) => {
      const name = box.querySelector("#sName").value.trim();
      if (!name) return toast(t("Укажите название"), "bad"), false;
      Object.assign(x, { name, phone: box.querySelector("#sPhone").value.trim(), contact: box.querySelector("#sContact").value.trim(), note: box.querySelector("#sNote").value.trim() });
      put("suppliers", x);
      toast(t("Поставщик сохранён"));
      return x;
    },
  });
  return r && r !== true ? r : null;
}

function render() {
  const stats = new Map();
  for (const p of db.purchases) {
    const k = p.supplierId || "";
    const s = stats.get(k) || { total: 0, last: "" };
    s.total += cents(p.costAzn) * p.qty;
    if (p.date > s.last) s.last = p.date;
    stats.set(k, s);
  }
  return `${head(t("Поставщики"), t("Кто поставляет товар и сколько закуплено"), `<button class="primary" data-act="new">＋ ${esc(t("Новый поставщик"))}</button><button data-act="recv" class="success">📥 ${esc(t("Принять товар"))}</button>`)}
<div class="panel tablewrap"><table><thead><tr><th>${esc(t("Поставщик"))}</th><th>${esc(t("Телефон"))}</th><th>${esc(t("Контакт"))}</th><th class="num">${esc(t("Закуплено"))}</th><th>${esc(t("Последняя приёмка"))}</th><th></th></tr></thead><tbody>${db.suppliers.length ? db.suppliers.slice().sort((a, b) => a.name.localeCompare(b.name)).map((s) => { const x = stats.get(s.id); return `<tr><td><b>${esc(s.name)}</b>${s.note ? `<div class="muted" style="font-size:11px">${esc(s.note)}</div>` : ""}</td><td>${esc(s.phone || "—")}</td><td>${esc(s.contact || "—")}</td><td class="num">${money((x?.total || 0) / 100)}</td><td>${x?.last ? esc(fmtDateTime(x.last)) : "—"}</td><td><div class="actions"><button class="small" data-edit="${s.id}">${esc(t("Изменить"))}</button><button class="small danger" data-del="${s.id}">×</button></div></td></tr>`; }).join("") : `<tr><td colspan="6" class="empty">${esc(t("Поставщиков пока нет"))}</td></tr>`}</tbody></table></div>`;
}
function mount(root) {
  on(root, "click", "[data-act]", async (el) => {
    if (el.dataset.act === "new") { await supplierDialog(null); rerender(); }
    else go("products", { tab: "receive" });
  });
  on(root, "click", "[data-edit]", async (el) => { await supplierDialog(get("suppliers", el.dataset.edit)); rerender(); });
  on(root, "click", "[data-del]", async (el) => {
    const s = get("suppliers", el.dataset.del);
    if (!s) return;
    if (!(await requireAdmin(t("удаление поставщика")))) return;
    if (!(await confirmBox(t("Удалить поставщика «{n}»? В старых приёмках название сохранится.", { n: s.name })))) return;
    for (const p of db.products) if (p.supplierId === s.id) { p.supplierId = ""; put("products", p); }
    del("suppliers", s.id);
    audit("supplier_delete", s.name);
    rerender();
  });
}
register({ id: "suppliers", icon: "▤", title: () => t("Поставщики"), render, mount });
