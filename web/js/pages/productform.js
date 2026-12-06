// Product dialog, stock adjustment dialog and label printing dialog (used from several pages).
import { db, get, put, del, touchSettings } from "../store.js";
import { esc, uid, num, int, r2, norm } from "../util.js";
import { t, money } from "../i18n.js";
import { modal, toast, confirmBox, promptBox } from "../ui.js";
import { audit, userName, isCashier } from "../auth.js";
import { nextInternalBarcode, adjustStock, WRITEOFF_REASONS, productHasHistory, isBundle, bundleCost, bundleUsedBy, refreshBundles } from "../domain.js";
import { printLabels, LABEL_LAYOUTS } from "../print.js";

function categoryOptions(selected) {
  const cats = db.settings.categories.slice();
  if (selected && !cats.includes(selected)) cats.push(selected);
  return `<option value="">—</option>${cats.map((c) => `<option value="${esc(c)}" ${c === selected ? "selected" : ""}>${esc(t(c))}</option>`).join("")}<option value="__new">＋ ${esc(t("Новая категория…"))}</option>`;
}

/** Returns the saved product, or null when cancelled. */
export async function productDialog(product, preset = {}) {
  const p = product || { id: uid(), active: true, stock: 0, price: 0, cost: 0, ...preset };
  const isNew = !product;
  const hideCost = isCashier();
  const suppliers = db.suppliers.slice().sort((a, b) => a.name.localeCompare(b.name));
  // Bundle (набор): components with quantities. A stocked product can not be turned into a bundle (its stock would be lost),
  // and a product that sits inside a bundle can not become a bundle itself.
  let parts = (p.bundle || []).map((x) => ({ productId: x.productId, qty: x.qty }));
  const wasBundle = isBundle(p);
  const lockBundle = !wasBundle && (!isNew && (Number(p.stock) || 0) > 0 || bundleUsedBy(p.id).length > 0);
  const body = `<div class="formgrid">
<div class="field wide"><label>${esc(t("Название"))} *</label><input id="fName" value="${esc(p.name || "")}" maxlength="120"></div>
<div class="field wide"><div class="checkrow"><input type="checkbox" id="fBundle" ${wasBundle ? "checked" : ""} ${lockBundle ? "disabled" : ""}><label for="fBundle">📦 ${esc(t("Это набор (комплект из нескольких товаров)"))}</label></div>${lockBundle ? `<span class="hint">${esc(t("Товар с остатком или входящий в другой набор нельзя превратить в набор"))}</span>` : ""}</div>
<div class="field wide hidden" id="bundleBox"><label>${esc(t("Состав набора"))}</label><div class="notice" style="margin-bottom:8px">${esc(t("Остаток и себестоимость набора считаются автоматически из входящих товаров. При продаже набора они списываются со склада."))}</div><input id="fBSearch" placeholder="${esc(t("Найти товар для набора…"))}" autocomplete="off" data-noenter><div id="fBRes" style="margin:6px 0"></div><div id="fBList"></div></div>
<div class="field"><label>${esc(t("Штрихкод"))}</label><div data-noenter style="display:flex;gap:6px"><input id="fBarcode" value="${esc(p.barcode || "")}" maxlength="40"><button type="button" id="genBarcode" title="${esc(t("Создать внутренний штрихкод для печати этикетки"))}">⚙</button></div></div>
<div class="field"><label>${esc(t("Артикул"))}</label><input id="fSku" value="${esc(p.sku || "")}" maxlength="40"></div>
<div class="field"><label>${esc(t("Категория"))}</label><select id="fCat">${categoryOptions(p.category)}</select></div>
<div class="field"><label>${esc(t("Бренд / производитель"))}</label><input id="fBrand" value="${esc(p.brand || "")}" maxlength="60"></div>
<div class="field"><label>${esc(t("Цена продажи"))}, ₼ *</label><input id="fPrice" inputmode="decimal" value="${p.price ?? ""}"></div>
${hideCost ? "" : `<div class="field nb"><label>${esc(t("Закупка"))}, ₼</label><input id="fCost" inputmode="decimal" value="${p.cost ?? ""}"><span class="hint" id="marginHint"></span></div>`}
${isNew ? `<div class="field nb"><label>${esc(t("Начальный остаток"))}</label><input id="fStock" inputmode="numeric" value="${p.stock ?? 0}"></div>` : `<div class="field"><label>${esc(t("Остаток"))}</label><input id="fStockShow" value="${p.stock}" disabled><span class="hint">${esc(t("Остаток меняется приёмкой, продажей, списанием или инвентаризацией"))}</span></div>`}
<div class="field nb"><label>${esc(t("Минимальный остаток"))}</label><input id="fMin" inputmode="numeric" value="${p.minStock ?? ""}" placeholder="${db.settings.lowStockThreshold}"><span class="hint">${esc(t("Ниже этого количества товар попадает в «Заказ поставщику»"))}</span></div>
<div class="field nb"><label>${esc(t("Поставщик по умолчанию"))}</label><select id="fSup"><option value="">—</option>${suppliers.map((s) => `<option value="${s.id}" ${p.supplierId === s.id ? "selected" : ""}>${esc(s.name)}</option>`).join("")}</select></div>
<div class="field"><label>&nbsp;</label><div class="checkrow"><input type="checkbox" id="fFav" ${p.favorite ? "checked" : ""}><label for="fFav">★ ${esc(t("Показывать в «Избранном» на кассе"))}</label></div></div>
${isNew ? "" : `<div class="field"><label>&nbsp;</label><div class="checkrow"><input type="checkbox" id="fActive" ${p.active !== false ? "checked" : ""}><label for="fActive">${esc(t("Активен (виден на кассе)"))}</label></div></div>`}
</div>`;
  return modal({
    title: isNew ? t("Новый товар") : t("Товар: {n}", { n: p.name }),
    body,
    size: "",
    onOpen: (box) => {
      const hint = () => {
        const price = num(box.querySelector("#fPrice").value);
        const costEl = box.querySelector("#fCost");
        const cost = box.querySelector("#fBundle").checked ? bundleCost({ bundle: parts }) : costEl ? num(costEl.value) : NaN;
        const h = box.querySelector("#marginHint");
        if (h) h.textContent = price > 0 && cost >= 0 ? t("Наценка {m}% · маржа {g}%", { m: Math.round(((price - cost) / (cost || price)) * 100), g: Math.round(((price - cost) / price) * 100) }) : "";
      };
      const cb = box.querySelector("#fBundle");
      const drawParts = () => {
        box.querySelector("#fBList").innerHTML = parts.length
          ? `<div class="tablewrap"><table><thead><tr><th>${esc(t("Товар"))}</th><th class="num">${esc(t("На складе"))}</th><th>${esc(t("Штук в наборе"))}</th><th></th></tr></thead><tbody>${parts.map((x, i) => { const c = get("products", x.productId); return `<tr><td>${esc(c?.name || "?")}</td><td class="num">${c?.stock ?? 0}</td><td><input class="cell" data-bq="${i}" value="${esc(x.qty)}" style="width:70px" inputmode="numeric"></td><td><button type="button" class="small danger" data-bdel="${i}">×</button></td></tr>`; }).join("")}</tbody></table></div><div class="muted" style="margin-top:6px">${esc(t("Себестоимость набора"))}: <b>${money(bundleCost({ bundle: parts }))}</b></div>`
          : `<div class="muted">${esc(t("Добавьте товары, из которых состоит набор."))}</div>`;
        hint();
      };
      const toggle = () => {
        const on = cb.checked;
        box.querySelector("#bundleBox").classList.toggle("hidden", !on);
        box.querySelectorAll(".nb").forEach((el) => el.classList.toggle("hidden", on));
        if (on) drawParts();
        hint();
      };
      cb.addEventListener("change", toggle);
      box.querySelector("#fBSearch").addEventListener("input", (e) => {
        const q = norm(e.target.value.trim());
        const found = q ? db.products.filter((c) => c.active !== false && !isBundle(c) && c.id !== p.id && q.split(/\s+/).every((w) => norm(`${c.name} ${c.barcode || ""} ${c.sku || ""}`).includes(w))).slice(0, 6) : [];
        box.querySelector("#fBRes").innerHTML = found.map((c) => `<button type="button" class="small" data-badd="${c.id}" style="margin:0 6px 6px 0">＋ ${esc(c.name)} <span class="muted">(${c.stock})</span></button>`).join("");
      });
      box.addEventListener("click", (e) => {
        const add = e.target.closest("[data-badd]");
        const del_ = e.target.closest("[data-bdel]");
        if (add) {
          const have = parts.find((x) => x.productId === add.dataset.badd);
          if (have) have.qty = int(have.qty) + 1;
          else parts.push({ productId: add.dataset.badd, qty: 1 });
          box.querySelector("#fBSearch").value = "";
          box.querySelector("#fBRes").innerHTML = "";
          drawParts();
        } else if (del_) {
          parts.splice(int(del_.dataset.bdel), 1);
          drawParts();
        }
      });
      box.addEventListener("change", (e) => {
        const q = e.target.closest("[data-bq]");
        if (q) parts[int(q.dataset.bq)].qty = Math.max(1, int(q.value, 1));
      });
      box.addEventListener("input", (e) => { if (!e.target.closest("[data-bq]")) hint(); else { const q = e.target; parts[int(q.dataset.bq)].qty = Math.max(1, int(q.value, 1)); } });
      toggle();
      box.querySelector("#genBarcode").onclick = async () => {
        const el = box.querySelector("#fBarcode");
        if (!el.value || (await confirmBox(t("Заменить текущий штрихкод внутренним?")))) el.value = nextInternalBarcode();
      };
      box.querySelector("#fCat").onchange = async (e) => {
        if (e.target.value !== "__new") return;
        const name = ((await promptBox(t("Название категории"))) || "").trim();
        if (name && !db.settings.categories.includes(name)) {
          db.settings.categories.push(name);
          touchSettings();
        }
        e.target.innerHTML = categoryOptions(name || "");
      };
    },
    onOk: async (box) => {
      const v = (id) => box.querySelector(id)?.value ?? "";
      const name = v("#fName").trim();
      const price = num(v("#fPrice"));
      const costEl = box.querySelector("#fCost");
      const bundleOn = box.querySelector("#fBundle").checked;
      const cleanParts = parts.map((x) => ({ productId: x.productId, qty: Math.max(1, int(x.qty, 1)) })).filter((x) => get("products", x.productId));
      if (bundleOn && !cleanParts.length) return toast(t("Добавьте в набор хотя бы один товар"), "bad"), false;
      const cost = bundleOn ? bundleCost({ bundle: cleanParts }) : costEl ? num(costEl.value || 0) : p.cost || 0;
      const barcode = v("#fBarcode").trim();
      const stock = bundleOn ? 0 : isNew ? int(v("#fStock"), 0) : p.stock;
      if (!name) return toast(t("Укажите название"), "bad"), false;
      if (!(price >= 0)) return toast(t("Укажите цену"), "bad"), false;
      if (!(cost >= 0)) return toast(t("Неверная закупочная цена"), "bad"), false;
      if (stock < 0) return toast(t("Остаток не может быть отрицательным"), "bad"), false;
      if (barcode && db.products.some((x) => x.id !== p.id && x.barcode === barcode)) return toast(t("Товар с таким штрихкодом уже есть"), "bad"), false;
      if (db.products.some((x) => x.id !== p.id && x.name.trim().toLowerCase() === name.toLowerCase()) && !(await confirmBox(t("Товар с таким названием уже есть. Всё равно сохранить?")))) return false;
      if (price < cost && !(await confirmBox(t("Цена продажи ниже закупки. Сохранить?")))) return false;
      const oldPrice = p.price, oldCost = p.cost;
      const minRaw = v("#fMin").trim();
      Object.assign(p, {
        name, barcode, sku: v("#fSku").trim(), brand: v("#fBrand").trim(), category: v("#fCat") === "__new" ? "" : v("#fCat"),
        price: r2(price), cost: r2(cost), stock, supplierId: v("#fSup"), favorite: box.querySelector("#fFav").checked,
        minStock: minRaw === "" ? "" : Math.max(0, int(minRaw)),
      });
      if (bundleOn) p.bundle = cleanParts;
      else delete p.bundle;
      if (!isNew) p.active = box.querySelector("#fActive").checked;
      put("products", p);
      if (bundleOn) refreshBundles();
      if (isNew) audit("product_add", `${name} (${stock})`);
      else if (oldPrice !== p.price || oldCost !== p.cost) audit("price_change", `${name}: ${oldPrice}→${p.price} / ${oldCost}→${p.cost}`);
      toast(t("Товар сохранён"));
      return p;
    },
  }).then((r) => (r && r !== true ? r : null));
}

/** Write-off (negative) or manual correction (positive) with a mandatory reason. */
export async function adjustDialog(product) {
  const reasons = WRITEOFF_REASONS.map((r) => `<option value="${r.id}">${esc(t(r.label))}</option>`).join("");
  return modal({
    title: t("Списание / корректировка: {n}", { n: product.name }),
    size: "narrow",
    ok: t("Провести"),
    body: `<div class="grid"><div class="notice">${esc(t("Сейчас на складе"))}: <b>${product.stock}</b></div><div class="field"><label>${esc(t("Изменение количества"))}</label><input id="aDelta" inputmode="numeric" placeholder="-2" autofocus><span class="hint">${esc(t("Минус — списать, плюс — добавить (нашли лишнее)"))}</span></div><div class="field"><label>${esc(t("Причина"))}</label><select id="aReason">${reasons}</select></div><div class="field"><label>${esc(t("Комментарий"))}</label><input id="aNote" maxlength="120"></div></div>`,
    onOk: (box) => {
      const delta = int(box.querySelector("#aDelta").value);
      if (!delta) return toast(t("Укажите количество"), "bad"), false;
      const r = adjustStock(product, delta, { reason: box.querySelector("#aReason").value, note: box.querySelector("#aNote").value.trim(), user: userName() });
      if (r.error === "negative") return toast(t("Нельзя списать больше, чем есть на складе"), "bad"), false;
      audit("stock_adjust", `${product.name}: ${delta > 0 ? "+" : ""}${delta} (${box.querySelector("#aReason").value})`);
      toast(t("Остаток обновлён"));
      return true;
    },
  }).then((r) => r === true);
}

/** Choose layout and copies, then print price labels for the given products. */
export function labelDialog(products) {
  const withCodes = products.filter((p) => p.barcode);
  const missing = products.length - withCodes.length;
  const saved = (() => { try { return localStorage.getItem("hookah_label_layout"); } catch { return null; } })();
  return modal({
    title: t("Печать этикеток"),
    ok: t("Печать"),
    body: `<div class="grid">${missing ? `<div class="notice warn">${esc(t("У {n} товаров нет штрихкода — на этикетке будет только название и цена. Создайте внутренний штрихкод в карточке товара (кнопка ⚙).", { n: missing }))}</div>` : ""}<div class="field"><label>${esc(t("Формат"))}</label><select id="lLayout">${Object.entries(LABEL_LAYOUTS).map(([id, l]) => `<option value="${id}" ${id === saved ? "selected" : ""}>${esc(t(l.name))}</option>`).join("")}</select></div><div class="tablewrap" style="max-height:40vh"><table><thead><tr><th>${esc(t("Товар"))}</th><th>${esc(t("Цена"))}</th><th>${esc(t("Копий"))}</th></tr></thead><tbody>${products.map((p) => `<tr><td>${esc(p.name)}<div class="muted" style="font-size:11px">${esc(p.barcode || "")}</div></td><td>${money(p.price)}</td><td><input class="cell" data-copies="${p.id}" value="${Math.max(1, Number(p.stock) || 1) > 12 ? 1 : Math.max(1, Number(p.stock) || 1)}" style="width:64px"></td></tr>`).join("")}</tbody></table></div></div>`,
    onOk: (box) => {
      const layout = box.querySelector("#lLayout").value;
      try { localStorage.setItem("hookah_label_layout", layout); } catch {}
      const items = products.map((p) => ({ product: p, copies: Math.min(500, Math.max(0, int(box.querySelector(`[data-copies="${p.id}"]`).value))) })).filter((x) => x.copies > 0);
      if (!items.length) return toast(t("Укажите количество этикеток"), "bad"), false;
      printLabels(items, layout);
      return true;
    },
  });
}

export async function deleteProduct(p) {
  if (productHasHistory(p.id)) {
    toast(t("У товара есть история движения — он будет скрыт (архив), а не удалён"));
    p.active = false;
    put("products", p);
    audit("product_archive", p.name);
    return "archived";
  }
  if (!(await confirmBox(t("Удалить товар «{n}»?", { n: p.name })))) return false;
  del("products", p.id);
  audit("product_delete", p.name);
  return "deleted";
}
