// Business rules. No DOM here, so everything in this file can be unit-tested in Node.
// Money is computed in integer cents; stock only ever changes through these functions.
import { db, get, put, del, nextNumber, touchSettings } from "./store.js";
import { uid, cents, fromCents, r2, int, nowIso, dayKey, sum } from "./util.js";

export const METHODS = ["cash", "card", "transfer"];
export const WRITEOFF_REASONS = [
  { id: "broken", label: "Брак / поломка" },
  { id: "expired", label: "Истёк срок / испорчено" },
  { id: "tester", label: "Тестер / дегустация" },
  { id: "own", label: "Для себя / подарок" },
  { id: "lost", label: "Потеря / недостача" },
  { id: "other", label: "Другое" },
];

/* ---------------- lookups ---------------- */
export const activeProducts = () => db.products.filter((p) => p.active !== false);

/* ---------------- bundles (наборы) ----------------
 * A bundle is a product with `bundle: [{productId, qty}]`. It has no stock of its own: its
 * `stock` is always recomputed from the components (refreshBundles), and selling it takes the
 * components out of stock. A sale line of a bundle keeps `parts` (what was taken out), so voids
 * and returns put exactly those goods back even if the bundle is edited later. */
export const isBundle = (p) => !!p && Array.isArray(p.bundle) && p.bundle.length > 0;
/** Real stock items: everything except bundles (used for stock value, reorder, dead stock…). */
export const stockItems = () => activeProducts().filter((p) => !isBundle(p));
export const bundleParts = (p) => (p.bundle || []).map((x) => ({ productId: x.productId, qty: Math.max(1, int(x.qty)) }));

export function bundleStock(p) {
  let n = Infinity;
  for (const part of bundleParts(p)) {
    const c = db.products.find((x) => x.id === part.productId);
    if (!c || c.active === false || isBundle(c)) return 0;
    n = Math.min(n, Math.max(0, Math.floor((Number(c.stock) || 0) / part.qty)));
  }
  return Number.isFinite(n) ? n : 0;
}
export function bundleCost(p) {
  let c = 0;
  for (const part of bundleParts(p)) {
    const x = db.products.find((y) => y.id === part.productId);
    c += Math.round(cents(x?.cost || 0) * part.qty);
  }
  return c / 100;
}
/** Recomputes stock and cost of every bundle. Call after anything that changes component stock. */
export function refreshBundles() {
  for (const p of db.products) {
    if (!isBundle(p)) continue;
    const stock = bundleStock(p);
    const cost = bundleCost(p);
    if (p.stock !== stock || p.cost !== cost) {
      p.stock = stock;
      p.cost = cost;
      put("products", p);
    }
  }
}
/** A product can be a component only if it is a plain, active product (no bundles inside bundles). */
export const bundleUsedBy = (productId) => db.products.filter((b) => isBundle(b) && b.bundle.some((x) => x.productId === productId));
export const isVoided = (s) => !!s.voided;
export const liveSales = () => db.sales.filter((s) => !s.voided);

export function findByCode(code) {
  const v = String(code || "").trim();
  if (!v) return null;
  return db.products.find((p) => p.active !== false && (p.barcode === v || (p.sku && p.sku === v))) || null;
}

/** All outstanding balances at once (O(sales + returns + payments)). */
export function debtMap() {
  const m = new Map();
  const add = (id, v) => id && m.set(id, (m.get(id) || 0) + v);
  for (const s of db.sales) if (!s.voided) add(s.customerId, cents(s.debtAzn));
  for (const r of db.returns) add(r.customerId, -cents(r.debtReductionAzn));
  for (const p of db.payments) add(p.customerId, -cents(p.amountAzn));
  for (const [k, v] of m) m.set(k, Math.max(0, v) / 100);
  return m;
}
export const debtOf = (customerId) => debtMap().get(customerId) || 0;
/** What the customer owes in cents, WITHOUT clamping at zero (a negative number would be money the shop owes the customer). */
export function debtRawCents(customerId, exceptSaleId = "") {
  let v = 0;
  for (const s of db.sales) if (!s.voided && s.customerId === customerId && s.id !== exceptSaleId) v += cents(s.debtAzn);
  for (const r of db.returns) if (r.customerId === customerId) v -= cents(r.debtReductionAzn);
  for (const p of db.payments) if (p.customerId === customerId) v -= cents(p.amountAzn);
  return v;
}

export function returnedQtyMap() {
  const m = new Map();
  for (const r of db.returns) for (const l of r.lines || []) {
    const k = r.saleId + "|" + l.productId;
    m.set(k, (m.get(k) || 0) + (Number(l.qty) || 0));
  }
  return m;
}
export const returnedQty = (saleId, productId, map = returnedQtyMap()) => map.get(saleId + "|" + productId) || 0;

/** Payments of a sale, also for records written by older versions. */
export function salePayments(s) {
  if (Array.isArray(s.payments)) return s.payments;
  const paid = Number(s.paidAzn) || 0;
  if (paid <= 0) return [];
  return [{ method: METHODS.includes(s.paymentMethod) ? s.paymentMethod : "cash", amountAzn: paid }];
}

export const lineTotal = (l) => fromCents(Math.round(cents(l.priceAzn) * Number(l.qty)));

/* ---------------- shifts ---------------- */
export const currentShift = () => {
  for (let i = db.shifts.length - 1; i >= 0; i--) if (!db.shifts[i].closedAt) return db.shifts[i];
  return null;
};

export function openShift(openingCash, user) {
  if (currentShift()) return { error: "already_open" };
  const shift = { id: uid(), number: nextNumber(db.shifts, "number", 4), openedAt: nowIso(), openedBy: user || "", openingCash: r2(openingCash) };
  put("shifts", shift);
  return { shift };
}

/** Everything that happened inside a shift (or any set of records) — used by Z-report and Reports. */
export function shiftStats(shift, only = null) {
  const keep = only || (() => true); // `only`: predicate to restrict the figures to one cashier's own records
  const sales = db.sales.filter((s) => s.shiftId === shift.id && !s.voided && keep(s));
  const returns = db.returns.filter((r) => r.shiftId === shift.id && keep(r));
  const debtPays = db.payments.filter((p) => p.shiftId === shift.id && keep(p));
  const expenses = db.expenses.filter((e) => e.shiftId === shift.id && keep(e));
  const byMethod = { cash: 0, card: 0, transfer: 0 };
  let gross = 0, discount = 0, total = 0, debt = 0, cogs = 0;
  for (const s of sales) {
    gross += cents(s.grossAzn);
    discount += cents(s.discountAzn);
    total += cents(s.totalAzn);
    debt += cents(s.debtAzn);
    for (const l of s.lines) cogs += Math.round(cents(l.costAzn) * l.qty);
    for (const p of salePayments(s)) byMethod[p.method] = (byMethod[p.method] || 0) + cents(p.amountAzn);
  }
  const refundByMethod = { cash: 0, card: 0, transfer: 0 };
  let refunds = 0;
  for (const r of returns) {
    const money = cents(r.refundAzn) - cents(r.debtReductionAzn);
    refunds += cents(r.refundAzn);
    refundByMethod[r.refundMethod || "cash"] = (refundByMethod[r.refundMethod || "cash"] || 0) + money;
    for (const l of r.lines || []) cogs -= Math.round(cents(l.costAzn) * l.qty);
  }
  const debtByMethod = { cash: 0, card: 0, transfer: 0 };
  for (const p of debtPays) debtByMethod[p.method || "cash"] = (debtByMethod[p.method || "cash"] || 0) + cents(p.amountAzn);
  let out = 0, inn = 0, spent = 0;
  for (const e of expenses) {
    if (e.type === "deposit") inn += cents(e.amountAzn);
    else {
      out += cents(e.amountAzn);
      if (e.type === "expense") spent += cents(e.amountAzn);
    }
  }
  const expectedCash = cents(shift.openingCash) + byMethod.cash + debtByMethod.cash - refundByMethod.cash - out + inn;
  return {
    sales, returns, expenses, debtPays,
    count: sales.length,
    gross: gross / 100, discount: discount / 100, total: total / 100, debt: debt / 100,
    refunds: refunds / 100, net: (total - refunds) / 100, cogs: cogs / 100, profit: (total - refunds - cogs) / 100,
    byMethod: mapDiv(byMethod), refundByMethod: mapDiv(refundByMethod), debtByMethod: mapDiv(debtByMethod),
    cashIn: inn / 100, cashOut: out / 100, spent: spent / 100,
    expectedCash: expectedCash / 100,
  };
}
const mapDiv = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v / 100]));

export function closeShift(shift, countedCash, note, user) {
  if (shift.closedAt) return { error: "closed" };
  const st = shiftStats(shift);
  shift.closedAt = nowIso();
  shift.closedBy = user || "";
  shift.countedCash = r2(countedCash);
  shift.expectedCash = st.expectedCash;
  shift.diff = r2(countedCash - st.expectedCash);
  shift.note = note || "";
  shift.summary = { count: st.count, total: st.total, refunds: st.refunds, net: st.net, profit: st.profit, byMethod: st.byMethod, spent: st.spent, debt: st.debt };
  put("shifts", shift);
  return { shift, stats: st };
}

export function addCashMove({ type, amount, reason, category = "", user }) {
  const a = r2(amount);
  if (!(a > 0)) return { error: "amount" };
  const shift = currentShift();
  const rec = { id: uid(), date: nowIso(), type, amountAzn: a, reason: reason || "", category, shiftId: shift?.id || null, user: user || "" };
  put("expenses", rec);
  return { expense: rec };
}

/* ---------------- sales ---------------- */
export function calcTotals(lines, discountAzn = 0) {
  const gross = lines.reduce((a, l) => a + Math.round(cents(l.priceAzn) * l.qty), 0);
  const disc = Math.min(gross, Math.max(0, cents(discountAzn)));
  return { gross: gross / 100, discount: disc / 100, total: (gross - disc) / 100 };
}

/**
 * input: { lines:[{productId, qty}], discountAzn, customerId, tender:{cash,card,transfer} (AZN),
 *          currency, rate, user }
 * Returns {sale} or {error, product?}.
 */
export function createSale(input) {
  const s = db.settings;
  if (s.requireShift && !currentShift()) return { error: "no_shift" };
  if (!input.lines?.length) return { error: "empty" };
  const lines = [];
  const need = new Map();
  for (const it of input.lines) {
    const p = get("products", it.productId);
    const qty = int(it.qty);
    if (!p || qty < 1) return { error: "bad_line" };
    const parts = isBundle(p) ? bundleParts(p) : null;
    if (parts) for (const part of parts) need.set(part.productId, (need.get(part.productId) || 0) + part.qty * qty);
    else need.set(p.id, (need.get(p.id) || 0) + qty);
    const own = Number(it.priceAzn);
    const price = Number.isFinite(own) && it.priceAzn !== undefined && it.priceAzn !== null && own >= 0 ? Math.round(own * 100) / 100 : p.price; // per-line price set at the till
    const line = { productId: p.id, name: p.name, barcode: p.barcode || "", qty, priceAzn: price, costAzn: parts ? bundleCost(p) : p.cost || 0, category: p.category || "" };
    if (parts) line.parts = parts.map((x) => ({ ...x, costAzn: get("products", x.productId)?.cost || 0 }));
    if (price !== p.price) line.listPriceAzn = p.price;
    lines.push(line);
  }
  let oversold = false;
  for (const [id, qty] of need) {
    const p = get("products", id);
    if ((Number(p.stock) || 0) < qty) {
      if (!s.allowOversell) return { error: "stock", product: p, have: Number(p.stock) || 0, want: qty };
      oversold = true;
    }
  }
  const t = calcTotals(lines, input.discountAzn);
  const total = cents(t.total);
  const tender = input.tender || {};
  const card = Math.max(0, cents(tender.card));
  const transfer = Math.max(0, cents(tender.transfer));
  const cashIn = Math.max(0, cents(tender.cash));
  if (card + transfer > total) return { error: "overpay_noncash" };
  const cashDue = total - card - transfer;
  const cashApplied = Math.min(cashIn, cashDue);
  const change = cashIn > cashDue ? cashIn - cashDue : 0;
  const debt = cashDue - cashApplied;
  if (debt > 0 && !input.customerId) return { error: "need_customer" };
  if (input.customerId && !get("customers", input.customerId)) return { error: "bad_customer" };
  if (debt > 0) {
    const limit = cents(get("customers", input.customerId)?.debtLimit);
    const owed = cents(debtOf(input.customerId));
    if (limit > 0 && owed + debt > limit) return { error: "debt_limit", limit: limit / 100, owed: owed / 100, add: debt / 100 };
  }

  const payments = [];
  if (cashApplied > 0) payments.push({ method: "cash", amountAzn: cashApplied / 100 });
  if (card > 0) payments.push({ method: "card", amountAzn: card / 100 });
  if (transfer > 0) payments.push({ method: "transfer", amountAzn: transfer / 100 });
  const methods = payments.map((p) => p.method);
  const method = debt > 0 && !payments.length ? "debt" : methods.length > 1 || (debt > 0 && methods.length) ? "split" : methods[0] || "cash";
  const cur = input.currency || "AZN";
  const rate = Number(input.rate) > 0 ? Number(input.rate) : 1;
  const shift = currentShift();
  const sale = {
    id: uid(),
    number: nextNumber(db.sales, "number", 5),
    date: nowIso(),
    lines,
    grossAzn: t.gross,
    discountAzn: t.discount,
    totalAzn: t.total,
    currency: cur,
    rate,
    totalCurrency: t.total / rate,
    paidAzn: (cashApplied + card + transfer) / 100,
    debtAzn: debt / 100,
    customerId: input.customerId || null,
    paymentMethod: method,
    payments,
    receivedAzn: cashIn / 100,
    changeAzn: change / 100,
    shiftId: shift?.id || null,
    user: input.user || "",
  };
  for (const [id, qty] of need) {
    const p = get("products", id);
    p.stock = (Number(p.stock) || 0) - qty; // may go negative when overselling is allowed, so void/return restores the exact amount
    put("products", p);
  }
  put("sales", sale);
  refreshBundles();
  return { sale, oversold };
}

/** What a set of sale/return lines takes out of (or puts back into) stock: Map(productId -> qty). Bundles count as their parts. */
export function stockEffect(lines) {
  const m = new Map();
  for (const l of lines || []) {
    if (Array.isArray(l.parts) && l.parts.length) for (const part of l.parts) m.set(part.productId, (m.get(part.productId) || 0) + Number(part.qty) * Number(l.qty));
    else m.set(l.productId, (m.get(l.productId) || 0) + Number(l.qty));
  }
  return m;
}

/** Void a receipt: returns the goods to stock, removes it from reports and debts. */
export function voidSale(sale, reason, user) {
  if (sale.voided) return { error: "already" };
  if (db.returns.some((r) => r.saleId === sale.id)) return { error: "has_returns" };
  if (sale.shiftId) {
    const sh = get("shifts", sale.shiftId);
    if (sh?.closedAt) return { error: "shift_closed" };
  }
  // The customer already paid off a debt that this receipt created: cancelling it would leave the shop owing him money.
  if (sale.customerId && cents(sale.debtAzn) > 0 && debtRawCents(sale.customerId, sale.id) < 0) return { error: "debt_paid" };
  for (const [id, q] of stockEffect(sale.lines)) {
    const p = get("products", id);
    if (p) {
      p.stock = (Number(p.stock) || 0) + q;
      put("products", p);
    }
  }
  sale.voided = { at: nowIso(), by: user || "", reason: reason || "" };
  put("sales", sale);
  refreshBundles();
  return { sale };
}

/* ---------------- returns ---------------- */
export function returnableLines(sale) {
  const map = returnedQtyMap();
  return sale.lines.map((l) => ({ ...l, can: l.qty - returnedQty(sale.id, l.productId, map) })).filter((l) => l.can > 0);
}

/** items: [{productId, qty}]; method: cash | card | transfer — how money goes back to the customer. */
export function createReturn(sale, items, { method = "cash", reason = "", user = "" } = {}) {
  if (sale.voided) return { error: "voided" };
  const avail = new Map(returnableLines(sale).map((l) => [l.productId, l]));
  const lines = [];
  for (const it of items) {
    const q = int(it.qty);
    if (q <= 0) continue;
    const l = avail.get(it.productId);
    if (!l || q > l.can) return { error: "too_many" };
    const rl = { productId: l.productId, name: l.name, qty: q, priceAzn: l.priceAzn, costAzn: l.costAzn || 0 };
    if (l.parts) rl.parts = l.parts;
    lines.push(rl);
  }
  if (!lines.length) return { error: "empty" };
  const before = lines.reduce((a, l) => a + Math.round(cents(l.priceAzn) * l.qty), 0);
  const ratio = cents(sale.grossAzn) ? cents(sale.totalAzn) / cents(sale.grossAzn) : 1;
  const refund = Math.round(before * ratio);
  // Debt first: money that the customer still owes for this very sale is cancelled before cash goes out.
  const owed = sale.customerId ? cents(debtOf(sale.customerId)) : 0;
  const alreadyCancelled = db.returns.filter((r) => r.saleId === sale.id).reduce((a, r) => a + cents(r.debtReductionAzn), 0);
  const debtRed = Math.max(0, Math.min(refund, owed, cents(sale.debtAzn) - alreadyCancelled));
  const shift = currentShift();
  const ret = {
    id: uid(), date: nowIso(), saleId: sale.id, saleNumber: sale.number, customerId: sale.customerId || null, lines,
    refundAzn: refund / 100, debtReductionAzn: debtRed / 100, cashRefundAzn: (refund - debtRed) / 100,
    refundMethod: METHODS.includes(method) ? method : "cash", reason, shiftId: shift?.id || null, user,
  };
  for (const [id, q] of stockEffect(lines)) {
    const p = get("products", id);
    if (p) {
      p.stock = (Number(p.stock) || 0) + q;
      put("products", p);
    }
  }
  put("returns", ret);
  refreshBundles();
  return { ret };
}

export function deleteReturn(ret) {
  const need = stockEffect(ret.lines);
  for (const [id, q] of need) {
    const p = get("products", id);
    if (p && (Number(p.stock) || 0) < q) return { error: "stock_used" };
  }
  for (const [id, q] of need) {
    const p = get("products", id);
    if (p) {
      p.stock = (Number(p.stock) || 0) - q;
      put("products", p);
    }
  }
  del("returns", ret.id);
  refreshBundles();
  return { ok: true };
}

/* ---------------- customers ---------------- */
export function payDebt(customerId, amount, method = "cash", user = "") {
  const a = cents(amount);
  const owed = cents(debtOf(customerId));
  if (a <= 0 || a > owed) return { error: "amount" };
  const shift = currentShift();
  const rec = { id: uid(), date: nowIso(), customerId, amountAzn: a / 100, method: METHODS.includes(method) ? method : "cash", shiftId: shift?.id || null, user };
  put("payments", rec);
  return { payment: rec };
}

/* ---------------- stock ---------------- */
export function receiveGoods({ supplierId = "", invoice = "", date = nowIso(), note = "", lines, user = "" }) {
  const clean = [];
  for (const l of lines) {
    const p = get("products", l.productId);
    const qty = int(l.qty);
    const cost = Number(l.cost);
    if (!p || qty < 1 || !(cost >= 0) || isBundle(p)) return { error: "bad_line", product: p };
    clean.push({ p, qty, cost, price: l.price === undefined || l.price === "" || l.price === null ? null : Number(l.price) });
  }
  if (!clean.length) return { error: "empty" };
  const supplier = supplierId ? get("suppliers", supplierId) : null;
  const docId = uid();
  const recs = [];
  for (const { p, qty, cost, price } of clean) {
    const prevStock = Number(p.stock) || 0;
    const prevCost = p.cost || 0;
    const prevPrice = p.price || 0;
    const newCost = db.settings.costMethod === "avg" && prevStock > 0 ? fromCents(Math.round((prevStock * cents(prevCost) + qty * cents(cost)) / (prevStock + qty))) : cost;
    p.stock = prevStock + qty;
    p.cost = r2(newCost);
    if (price !== null && price >= 0 && Number.isFinite(price)) p.price = r2(price);
    put("products", p);
    const rec = {
      id: uid(), docId, invoice, date, productId: p.id, productName: p.name, qty, costAzn: cost,
      supplierId: supplier?.id || "", supplierName: supplier?.name || "", note, user,
      prevCost, prevPrice, newCost: p.cost, newPrice: p.price,
    };
    put("purchases", rec);
    recs.push(rec);
  }
  refreshBundles();
  return { docId, lines: recs };
}

export function receiptDocs() {
  const m = new Map();
  for (const p of db.purchases) {
    const k = p.docId || p.id;
    if (!m.has(k)) m.set(k, { docId: k, date: p.date, invoice: p.invoice || "", supplierName: p.supplierName || "", supplierId: p.supplierId || "", lines: [], total: 0 });
    const d = m.get(k);
    d.lines.push(p);
    d.total += cents(p.costAzn) * p.qty;
  }
  const docs = Array.from(m.values());
  docs.forEach((d) => (d.total /= 100));
  return docs.sort((a, b) => (a.date < b.date ? 1 : -1));
}

export function cancelReceipt(docId) {
  const lines = db.purchases.filter((p) => (p.docId || p.id) === docId);
  if (!lines.length) return { error: "missing" };
  const need = new Map();
  for (const l of lines) need.set(l.productId, (need.get(l.productId) || 0) + l.qty);
  for (const [id, q] of need) {
    const p = get("products", id);
    if (p && (Number(p.stock) || 0) < q) return { error: "stock_used", product: p };
  }
  for (const l of lines) {
    const p = get("products", l.productId);
    if (p) {
      p.stock = (Number(p.stock) || 0) - l.qty;
      const latest = db.purchases.filter((x) => x.productId === p.id && (x.docId || x.id) !== docId).sort((a, b) => (a.date < b.date ? 1 : -1))[0];
      const isNewest = !latest || latest.date < l.date;
      if (isNewest && l.prevCost !== undefined && p.cost === l.newCost) p.cost = l.prevCost;
      if (isNewest && l.prevPrice !== undefined && p.price === l.newPrice) p.price = l.prevPrice;
      put("products", p);
    }
    del("purchases", l.id);
  }
  refreshBundles();
  return { ok: true };
}

/** delta < 0 writes goods off, delta > 0 adds them. */
export function adjustStock(product, delta, { reason = "other", note = "", kind = "writeoff", user = "" } = {}) {
  delta = int(delta);
  if (!delta) return { error: "zero" };
  if (isBundle(product)) return { error: "bundle" };
  const before = Number(product.stock) || 0;
  if (before + delta < 0) return { error: "negative" };
  product.stock = before + delta;
  put("products", product);
  const shift = currentShift();
  const rec = { id: uid(), date: nowIso(), productId: product.id, productName: product.name, delta, before, after: product.stock, reason, note, kind, costAzn: product.cost || 0, user, shiftId: shift?.id || null };
  put("adjustments", rec);
  refreshBundles();
  return { adj: rec };
}

/** counts: Map(productId -> counted qty). Applies only differences. */
export function applyInventory(counts, user = "") {
  let changed = 0;
  let shortage = 0;
  let surplus = 0;
  for (const [id, counted] of counts) {
    const p = get("products", id);
    if (!p || isBundle(p)) continue;
    const delta = int(counted) - (Number(p.stock) || 0);
    if (!delta) continue;
    const r = adjustStock(p, delta, { reason: "inventory", kind: "inventory", user, note: "" });
    if (r.adj) {
      changed++;
      if (delta < 0) shortage += -delta * (p.cost || 0);
      else surplus += delta * (p.cost || 0);
    }
  }
  return { changed, shortage: r2(shortage), surplus: r2(surplus) };
}

/** Full movement history of a product, oldest first, with a running balance. */
export function movements(productId) {
  const rows = [];
  for (const s of db.sales) {
    if (s.voided) continue;
    for (const l of s.lines) {
      const q = stockEffect([l]).get(productId);
      if (q && (l.productId === productId || l.parts)) rows.push({ date: s.date, type: "sale", qty: -q, ref: "№" + s.number + (l.productId === productId ? "" : " · " + l.name), id: s.id });
    }
  }
  for (const r of db.returns) {
    for (const l of r.lines || []) {
      const q = stockEffect([l]).get(productId);
      if (q) rows.push({ date: r.date, type: "return", qty: q, ref: "№" + r.saleNumber, id: r.id });
    }
  }
  for (const p of db.purchases) if (p.productId === productId) rows.push({ date: p.date, type: "purchase", qty: p.qty, ref: p.invoice || p.supplierName || "", id: p.id });
  for (const a of db.adjustments) if (a.productId === productId) rows.push({ date: a.date, type: a.kind === "inventory" ? "inventory" : "writeoff", qty: a.delta, ref: a.reason, note: a.note, id: a.id });
  rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return rows;
}

/* ---------------- products ---------------- */
export function productHasHistory(id) {
  return bundleUsedBy(id).length > 0 || db.sales.some((s) => s.lines.some((l) => l.productId === id || (l.parts || []).some((x) => x.productId === id))) || db.purchases.some((p) => p.productId === id) || db.adjustments.some((a) => a.productId === id) || db.returns.some((r) => (r.lines || []).some((l) => l.productId === id));
}

/** Internal barcode: 13 digits, prefix 200 (reserved for in-store use) + serial + EAN-13 check digit. */
export function ean13CheckDigit(d12) {
  let s = 0;
  for (let i = 0; i < 12; i++) s += Number(d12[i]) * (i % 2 ? 3 : 1);
  return String((10 - (s % 10)) % 10);
}
export function nextInternalBarcode() {
  for (;;) {
    db.settings.barcodeSeq = (Number(db.settings.barcodeSeq) || 0) + 1;
    const d12 = "200" + String(db.settings.barcodeSeq).padStart(9, "0");
    const code = d12 + ean13CheckDigit(d12);
    if (!db.products.some((p) => p.barcode === code)) return code;
  }
}

export function lowStock() {
  const dflt = Number(db.settings.lowStockThreshold) || 0;
  return stockItems().filter((p) => {
    const min = Number.isFinite(Number(p.minStock)) && p.minStock !== "" && p.minStock != null ? Number(p.minStock) : dflt;
    return (Number(p.stock) || 0) <= min;
  });
}
export const minOf = (p) => (p.minStock !== undefined && p.minStock !== "" && p.minStock !== null && Number.isFinite(Number(p.minStock)) ? Number(p.minStock) : Number(db.settings.lowStockThreshold) || 0);

/* ---------------- reports ---------------- */
/** Aggregates for [from, to) in local time. */
export function periodReport(from, to) {
  const inRange = (iso) => {
    const d = new Date(iso);
    return d >= from && d < to;
  };
  const sales = db.sales.filter((s) => !s.voided && inRange(s.date));
  const returns = db.returns.filter((r) => inRange(r.date));
  const expenses = db.expenses.filter((e) => inRange(e.date));
  const adjustments = db.adjustments.filter((a) => inRange(a.date));
  const costs = db.costs.filter((c) => inRange(c.date));
  const byDay = new Map();
  const byHour = new Array(24).fill(0);
  const byWeekday = new Array(7).fill(0); // Monday = 0
  const weekdayDays = Array.from({ length: 7 }, () => new Set());
  const byMethod = { cash: 0, card: 0, transfer: 0, debt: 0 };
  const byCategory = new Map();
  const byProduct = new Map();
  const byUser = new Map();
  let gross = 0, discount = 0, total = 0, cogs = 0, units = 0, debt = 0;
  const day = (k) => {
    if (!byDay.has(k)) byDay.set(k, { revenue: 0, profit: 0, count: 0 });
    return byDay.get(k);
  };
  for (const s of sales) {
    const k = dayKey(s.date);
    const d = day(k);
    const tot = cents(s.totalAzn);
    let saleCogs = 0;
    gross += cents(s.grossAzn);
    discount += cents(s.discountAzn);
    total += tot;
    debt += cents(s.debtAzn);
    d.revenue += tot;
    d.count++;
    byHour[new Date(s.date).getHours()] += tot;
    { const wd = (new Date(s.date).getDay() + 6) % 7; byWeekday[wd] += tot; weekdayDays[wd].add(k); }
    for (const p of salePayments(s)) byMethod[p.method] = (byMethod[p.method] || 0) + cents(p.amountAzn);
    byMethod.debt += cents(s.debtAzn);
    const ratio = cents(s.grossAzn) ? tot / cents(s.grossAzn) : 1; // spread the receipt discount over its lines
    byUser.set(s.user || "—", (byUser.get(s.user || "—") || 0) + tot);
    for (const l of s.lines) {
      const lc = Math.round(cents(l.costAzn) * l.qty);
      const lr = Math.round(cents(l.priceAzn) * l.qty * ratio);
      saleCogs += lc;
      units += l.qty;
      const cat = l.category || get("products", l.productId)?.category || "—";
      const c = byCategory.get(cat) || { revenue: 0, profit: 0, qty: 0 };
      c.revenue += lr; c.profit += lr - lc; c.qty += l.qty;
      byCategory.set(cat, c);
      const pr = byProduct.get(l.productId) || { id: l.productId, name: l.name, qty: 0, revenue: 0, profit: 0 };
      pr.qty += l.qty; pr.revenue += lr; pr.profit += lr - lc;
      byProduct.set(l.productId, pr);
    }
    cogs += saleCogs;
    d.profit += tot - saleCogs;
  }
  let refunds = 0;
  let refundCogs = 0;
  for (const r of returns) {
    const rf = cents(r.refundAzn);
    refunds += rf;
    const d = day(dayKey(r.date));
    d.revenue -= rf;
    const base = sum(r.lines || [], (x) => Math.round(cents(x.priceAzn) * x.qty)) || 1;
    let rc = 0;
    for (const l of r.lines || []) {
      const lc = Math.round(cents(l.costAzn) * l.qty);
      const share = Math.round((rf * Math.round(cents(l.priceAzn) * l.qty)) / base);
      rc += lc;
      const pr = byProduct.get(l.productId);
      if (pr) {
        pr.qty -= l.qty;
        pr.revenue -= share;
        pr.profit -= share - lc;
      }
      const cat = l.category || get("products", l.productId)?.category || "—";
      const c = byCategory.get(cat);
      if (c) {
        c.qty -= l.qty;
        c.revenue -= share;
        c.profit -= share - lc;
      }
    }
    refundCogs += rc;
    d.profit -= rf - rc;
  }
  let spent = 0, withdrawn = 0, deposited = 0;
  for (const e of expenses) {
    const a = cents(e.amountAzn);
    if (e.type === "expense") spent += a;
    else if (e.type === "withdrawal") withdrawn += a;
    else deposited += a;
  }
  let writeoffCost = 0;
  for (const a of adjustments) if (a.kind !== "inventory" && a.delta < 0) writeoffCost += Math.round(cents(a.costAzn) * -a.delta);
  const net = total - refunds;
  const profit = net - (cogs - refundCogs);
  let bizSpent = 0;
  const byCost = new Map();
  for (const c of costs) {
    const a = cents(c.amountAzn);
    bizSpent += a;
    const k = c.category || "Прочее";
    byCost.set(k, (byCost.get(k) || 0) + a);
  }
  return {
    sales, returns, expenses, adjustments, costs,
    bizSpent: bizSpent / 100,
    byCostCategory: Array.from(byCost, ([name, v]) => ({ name, amount: v / 100 })).sort((a, b) => b.amount - a.amount),
    netProfit: (profit - spent - writeoffCost - bizSpent) / 100,
    count: sales.length, units,
    gross: gross / 100, discount: discount / 100, total: total / 100, refunds: refunds / 100, net: net / 100,
    cogs: (cogs - refundCogs) / 100, profit: profit / 100, margin: net > 0 ? profit / net : 0,
    avgCheck: sales.length ? total / sales.length / 100 : 0,
    debt: debt / 100, spent: spent / 100, withdrawn: withdrawn / 100, deposited: deposited / 100,
    writeoffCost: writeoffCost / 100, profitAfterCosts: (profit - spent - writeoffCost) / 100,
    byDay: new Map(Array.from(byDay).sort().map(([k, v]) => [k, { revenue: v.revenue / 100, profit: v.profit / 100, count: v.count }])),
    byHour: byHour.map((x) => x / 100),
    byWeekday: byWeekday.map((x) => x / 100),
    weekdayDays: weekdayDays.map((x) => x.size),
    byMethod: Object.fromEntries(Object.entries(byMethod).map(([k, v]) => [k, v / 100])),
    byCategory: Array.from(byCategory, ([name, v]) => ({ name, qty: v.qty, revenue: v.revenue / 100, profit: v.profit / 100 })).sort((a, b) => b.revenue - a.revenue),
    byProduct: Array.from(byProduct.values()).map((v) => ({ ...v, revenue: v.revenue / 100, profit: v.profit / 100 })).sort((a, b) => b.revenue - a.revenue),
    byUser: Array.from(byUser, ([name, v]) => ({ name, revenue: v / 100 })).sort((a, b) => b.revenue - a.revenue),
  };
}

export function stockValue() {
  let cost = 0, retail = 0, units = 0;
  for (const p of stockItems()) {
    const q = Number(p.stock) || 0;
    cost += q * cents(p.cost);
    retail += q * cents(p.price);
    units += q;
  }
  return { cost: cost / 100, retail: retail / 100, units };
}

/** Products with stock that did not sell for `days` days. */
export function deadStock(days) {
  const limit = Date.now() - days * 86400000;
  const last = new Map();
  for (const s of db.sales) {
    if (s.voided) continue;
    const t = new Date(s.date).getTime();
    for (const l of s.lines) for (const id of stockEffect([l]).keys()) if ((last.get(id) || 0) < t) last.set(id, t);
  }
  // A product that was received (or corrected upwards) recently has not had a chance to sell yet.
  for (const r of db.purchases) {
    const t = new Date(r.date).getTime();
    if ((last.get(r.productId) || 0) < t) last.set(r.productId, t);
  }
  const lastSale = new Map();
  for (const s of db.sales) {
    if (s.voided) continue;
    const t = new Date(s.date).getTime();
    for (const l of s.lines) for (const id of stockEffect([l]).keys()) if ((lastSale.get(id) || 0) < t) lastSale.set(id, t);
  }
  return stockItems()
    .filter((p) => (Number(p.stock) || 0) > 0 && (last.get(p.id) || 0) < limit)
    .map((p) => ({ product: p, lastSale: lastSale.get(p.id) || 0, frozen: (Number(p.stock) || 0) * (p.cost || 0) }))
    .sort((a, b) => b.frozen - a.frozen);
}

/** Products to reorder, grouped by their default supplier. Target = 2 × minimum (or 6). */
export function reorderList() {
  const rows = [];
  for (const p of lowStock()) {
    const min = minOf(p);
    const target = Number(p.reorderTo) > 0 ? Number(p.reorderTo) : Math.max(min * 2, min + 3, 6);
    const qty = Math.max(1, target - (Number(p.stock) || 0));
    rows.push({ product: p, qty, supplierId: p.supplierId || "" });
  }
  return rows;
}


/* ---------------- shop costs (rent, salaries, …) ----------------
 * Separate from cash-drawer expenses (those are tied to a shift and already counted in the reports).
 * Costs entered here are what the owner pays from the bank/pocket: they reduce the net profit. */
export const COST_CATEGORIES = ["Аренда", "Зарплата", "Коммунальные услуги", "Реклама", "Налоги", "Доставка и транспорт", "Прочее"];

export function addCost({ date, amount, category, note = "", user = "", recurId = "", period = "" }) {
  const a = r2(amount);
  if (!(a > 0)) return { error: "amount" };
  const d = date ? new Date(date) : new Date();
  if (Number.isNaN(d.getTime())) return { error: "date" };
  const rec = { id: uid(), date: d.toISOString(), amountAzn: a, category: String(category || "Прочее").trim() || "Прочее", note: String(note || "").trim(), user };
  if (recurId) Object.assign(rec, { recurId, period });
  put("costs", rec);
  return { cost: rec };
}

export function deleteCost(cost) {
  // A deleted monthly charge must not come back at the next start.
  if (cost.recurId) {
    const tpl = (db.settings.recurringCosts || []).find((x) => x.id === cost.recurId);
    if (tpl) {
      tpl.skip = Array.from(new Set([...(tpl.skip || []), cost.period]));
      touchSettings();
    }
  }
  del("costs", cost.id);
  return { ok: true };
}

const monthKey = (d) => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");

/** Creates the monthly charges that are due and not yet created. Safe to call any number of times. Returns how many were added. */
export function applyRecurringCosts(now = new Date()) {
  let added = 0;
  for (const tpl of db.settings.recurringCosts || []) {
    if (tpl.active === false || !(Number(tpl.amountAzn) > 0)) continue;
    const m = /^(\d{4})-(\d{2})$/.exec(tpl.start || "");
    if (!m) continue;
    let y = Number(m[1]);
    let mo = Number(m[2]) - 1;
    for (let guard = 0; guard < 120; guard++, mo++) {
      if (mo > 11) { mo = 0; y++; }
      const lastDay = new Date(y, mo + 1, 0).getDate();
      const due = new Date(y, mo, Math.min(Math.max(1, int(tpl.day, 1)), lastDay), 12, 0, 0);
      if (due > now) break;
      const period = monthKey(due);
      if ((tpl.skip || []).includes(period) || db.costs.some((c) => c.recurId === tpl.id && c.period === period)) continue;
      addCost({ date: due.toISOString(), amount: tpl.amountAzn, category: tpl.category, note: tpl.note || "", user: "", recurId: tpl.id, period });
      added++;
    }
  }
  return added;
}

/* ---------------- assortment analysis ---------------- */
/** One row per active product for [from, to): sales, profit, days of stock left, flags. */
export function assortment(from, to) {
  const rep = periodReport(from, to);
  const end = Math.min(to.getTime(), Date.now());
  const span = Math.max(1, Math.round((end - from.getTime()) / 86400000));
  const own = new Map(rep.byProduct.map((p) => [p.id, p]));
  const demand = new Map(); // units that left the shelf, including the ones inside bundles
  for (const sale of rep.sales) for (const [id, q] of stockEffect(sale.lines)) demand.set(id, (demand.get(id) || 0) + q);
  for (const r of rep.returns) for (const [id, q] of stockEffect(r.lines)) demand.set(id, (demand.get(id) || 0) - q);
  const rows = [];
  for (const p of activeProducts()) {
    const o = own.get(p.id);
    const bundle = isBundle(p);
    const qty = Math.max(0, bundle ? o?.qty || 0 : demand.get(p.id) || 0);
    const stock = Number(p.stock) || 0;
    const perDay = qty / span;
    const cover = perDay > 0 ? stock / perDay : null;
    const marginPct = p.price > 0 ? ((p.price - (p.cost || 0)) / p.price) * 100 : 0;
    const flags = [];
    if (qty > 0 && stock <= 0) flags.push("out");
    else if (qty > 0 && cover !== null && cover <= 7) flags.push("soon");
    if (qty === 0 && stock > 0 && !bundle) flags.push("dead");
    if (cover !== null && cover > 90 && stock > 0 && !bundle) flags.push("over");
    if (p.price > 0 && (p.cost || 0) > 0 && marginPct < 15) flags.push("lowmargin");
    rows.push({ product: p, qty, revenue: o?.revenue || 0, profit: o?.profit || 0, marginPct, stock, perDay, cover, frozen: bundle ? 0 : stock * (p.cost || 0), flags, bundle });
  }
  rows.sort((a, b) => b.profit - a.profit || b.qty - a.qty);
  const count = (f) => rows.filter((r) => r.flags.includes(f)).length;
  return { rows, span, counts: { out: count("out"), soon: count("soon"), dead: count("dead"), over: count("over"), lowmargin: count("lowmargin") } };
}

/* ---------------- messaging helpers ---------------- */
/** Phone → digits for wa.me (Azerbaijan by default: 055… / 55… / +994…). Returns "" when it does not look like a number. */
export function waPhone(phone, cc = "994") {
  let d = String(phone || "").replace(/\D+/g, "");
  if (!d) return "";
  if (d.startsWith("00")) d = d.slice(2);
  else if (d.startsWith("0")) d = cc + d.slice(1);
  else if (d.length <= 9) d = cc + d;
  return d.length >= 10 && d.length <= 15 ? d : "";
}
/** wa.me link with a ready text (to a number, or to nobody when the number is unknown). */
export function waLink(phone, text) {
  return "https://wa.me/" + waPhone(phone) + "?text=" + encodeURIComponent(text);
}

/* ---------------- day summary / comparison ---------------- */
/** Figures for the cash-screen strip: today's revenue, checks, profit and the cash that should be in the drawer. */
export function daySummary(now = new Date()) {
  const from = new Date(now); from.setHours(0, 0, 0, 0);
  const to = new Date(from); to.setDate(to.getDate() + 1);
  const r = periodReport(from, to);
  const sh = currentShift();
  return { revenue: r.net, count: r.count, profit: r.profit, avgCheck: r.avgCheck, debt: r.debt, expectedCash: sh ? shiftStats(sh).expectedCash : null, shiftOpen: !!sh };
}
/** The period right before [from, to) of the same length. */
export function previousPeriod(from, to) {
  const len = to.getTime() - from.getTime();
  const pf = new Date(from.getTime() - len);
  // keep local midnights when the period is a whole number of days (DST safe)
  const days = Math.round(len / 86400000);
  if (Math.abs(len - days * 86400000) <= 3600000) { const x = new Date(from); x.setDate(x.getDate() - days); return [x, new Date(from)]; }
  return [pf, new Date(from)];
}
/** Percent change; null when there is nothing to compare with. */
export function pctChange(now, before) {
  if (!(Math.abs(before) > 1e-9)) return null;
  return ((now - before) / Math.abs(before)) * 100;
}

/* ---------------- scheduled day summary / long shift ---------------- */
/** Is it time to send the daily summary? `last` = day key of the last send. Time is "HH:MM" (local). */
export function dailySummaryDue(settings, now, last) {
  if (!settings.dailySummaryOn) return false;
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(settings.dailySummaryTime || ""));
  if (!m) return false;
  const hh = Number(m[1]), mm = Number(m[2]);
  if (hh > 23 || mm > 59) return false;
  if (last === dayKey(now)) return false;
  return now.getHours() * 60 + now.getMinutes() >= hh * 60 + mm;
}
/** Hours the shift has been open (0 when closed). */
export function shiftOpenHours(shift, now = new Date()) {
  if (!shift || shift.closedAt) return 0;
  return Math.max(0, (now.getTime() - new Date(shift.openedAt).getTime()) / 3600000);
}

/* ---------------- payroll ---------------- */
/**
 * Pay per seller for [from, to): fixed rate per shift (shifts they opened in the period) + percent of net sales.
 * Net sales of a person = receipts they rang up in the period (not voided) minus refunds paid in the period for those receipts.
 * People are matched by name (that is how receipts and shifts store them).
 */
export function payrollReport(from, to) {
  const rows = new Map();
  const row = (name) => {
    if (!rows.has(name)) rows.set(name, { name, shifts: 0, checks: 0, salesC: 0, refundsC: 0, rate: 0, pct: 0, configured: false });
    return rows.get(name);
  };
  for (const u of db.settings.users || []) {
    const r = row(u.name);
    r.rate = Math.max(0, Number(u.salaryShift) || 0);
    r.pct = Math.max(0, Number(u.salaryPct) || 0);
    r.configured = r.rate > 0 || r.pct > 0;
  }
  const f = from.getTime(), tt = to.getTime();
  const inRange = (iso) => { const x = new Date(iso).getTime(); return x >= f && x < tt; };
  for (const sh of db.shifts) if (sh.openedBy && inRange(sh.openedAt)) row(sh.openedBy).shifts++;
  const sellerOf = new Map();
  for (const s of db.sales) {
    sellerOf.set(s.id, s.user || "—");
    if (s.voided || !inRange(s.date)) continue;
    const r = row(s.user || "—");
    r.checks++;
    r.salesC += cents(s.totalAzn);
  }
  for (const rt of db.returns) {
    if (!inRange(rt.date)) continue;
    row(sellerOf.get(rt.saleId) || "—").refundsC += cents(rt.refundAzn);
  }
  const out = [];
  for (const r of rows.values()) {
    if (!r.configured && !r.shifts && !r.checks && !r.refundsC) continue;
    const netC = r.salesC - r.refundsC;
    const pctPayC = Math.round((Math.max(0, netC) * r.pct) / 100);
    const shiftPayC = Math.round(r.shifts * r.rate * 100);
    out.push({ name: r.name, shifts: r.shifts, checks: r.checks, sales: r.salesC / 100, refunds: r.refundsC / 100, net: netC / 100, rate: r.rate, pct: r.pct, shiftPay: shiftPayC / 100, pctPay: pctPayC / 100, total: (shiftPayC + pctPayC) / 100, configured: r.configured });
  }
  out.sort((a, b) => b.total - a.total || b.net - a.net);
  return { rows: out, total: out.reduce((a, r) => a + cents(r.total), 0) / 100 };
}
