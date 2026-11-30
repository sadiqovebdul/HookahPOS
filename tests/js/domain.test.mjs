import test from "node:test";
import assert from "node:assert/strict";

// The store talks to the server; in unit tests every request is accepted silently.
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, rev: 1 }) });
const store = await import("../../web/js/store.js");
const D = await import("../../web/js/domain.js");
const { db } = store;

function fresh(extra = {}) {
  store._resetForTests({ settings: { requireShift: true, ...extra.settings } });
  const a = store.put("products", { id: "a", name: "Уголь 1кг", price: 12.5, cost: 8, stock: 10, category: "Угли", active: true });
  const b = store.put("products", { id: "b", name: "Колба", price: 0.1, cost: 0.05, stock: 5, category: "Колбы", active: true });
  const c = store.put("customers", { id: "c1", name: "Али" });
  return { a, b, c };
}

test("sale needs an open shift when required", () => {
  fresh();
  assert.equal(D.createSale({ lines: [{ productId: "a", qty: 1 }], tender: { cash: 12.5 } }).error, "no_shift");
  D.openShift(50, "Анар");
  const r = D.createSale({ lines: [{ productId: "a", qty: 1 }], tender: { cash: 12.5 } });
  assert.ok(r.sale);
});

test("cash sale with change, stock and payments", () => {
  fresh();
  D.openShift(0, "x");
  const { sale } = D.createSale({ lines: [{ productId: "a", qty: 2 }], tender: { cash: 30 } });
  assert.equal(sale.totalAzn, 25);
  assert.equal(sale.changeAzn, 5);
  assert.equal(sale.paidAzn, 25);
  assert.equal(sale.debtAzn, 0);
  assert.deepEqual(sale.payments, [{ method: "cash", amountAzn: 25 }]);
  assert.equal(store.get("products", "a").stock, 8);
  assert.equal(sale.number, "00001");
});

test("0.1 + 0.2 style rounding does not leak", () => {
  fresh();
  D.openShift(0, "x");
  const { sale } = D.createSale({ lines: [{ productId: "b", qty: 3 }], tender: { cash: 1 } });
  assert.equal(sale.totalAzn, 0.3);
  assert.equal(sale.changeAzn, 0.7);
});

test("receipt numbers never repeat after a void", () => {
  fresh();
  D.openShift(0, "x");
  const s1 = D.createSale({ lines: [{ productId: "a", qty: 1 }], tender: { cash: 20 } }).sale;
  const s2 = D.createSale({ lines: [{ productId: "a", qty: 1 }], tender: { cash: 20 } }).sale;
  D.voidSale(s1, "ошибка", "x");
  const s3 = D.createSale({ lines: [{ productId: "a", qty: 1 }], tender: { cash: 20 } }).sale;
  assert.deepEqual([s1.number, s2.number, s3.number], ["00001", "00002", "00003"]);
});

test("not enough stock is refused, oversell optional", () => {
  fresh();
  D.openShift(0, "x");
  assert.equal(D.createSale({ lines: [{ productId: "a", qty: 11 }], tender: { cash: 200 } }).error, "stock");
  db.settings.allowOversell = true;
  const r = D.createSale({ lines: [{ productId: "a", qty: 11 }], tender: { cash: 200 } });
  assert.ok(r.sale && r.oversold);
  assert.equal(store.get("products", "a").stock, 0);
});

test("debt requires a customer; split payment", () => {
  fresh();
  D.openShift(0, "x");
  assert.equal(D.createSale({ lines: [{ productId: "a", qty: 2 }], tender: { cash: 5 } }).error, "need_customer");
  const { sale } = D.createSale({ lines: [{ productId: "a", qty: 2 }], tender: { cash: 5, card: 10 }, customerId: "c1" });
  assert.equal(sale.debtAzn, 10);
  assert.equal(sale.paymentMethod, "split");
  assert.equal(D.debtOf("c1"), 10);
  assert.equal(D.payDebt("c1", 15, "cash").error, "amount");
  assert.ok(D.payDebt("c1", 4, "card").payment);
  assert.equal(D.debtOf("c1"), 6);
});

test("card + transfer cannot exceed the total", () => {
  fresh();
  D.openShift(0, "x");
  assert.equal(D.createSale({ lines: [{ productId: "a", qty: 1 }], tender: { card: 20 } }).error, "overpay_noncash");
});

test("discount is proportional on returns, debt reduced first", () => {
  fresh();
  D.openShift(0, "x");
  const { sale } = D.createSale({ lines: [{ productId: "a", qty: 4 }], discountAzn: 5, tender: { cash: 20 }, customerId: "c1" });
  assert.equal(sale.totalAzn, 45);
  assert.equal(sale.debtAzn, 25);
  const { ret } = D.createReturn(sale, [{ productId: "a", qty: 2 }], { method: "cash" });
  assert.equal(ret.refundAzn, 22.5);
  assert.equal(ret.debtReductionAzn, 22.5);
  assert.equal(ret.cashRefundAzn, 0);
  assert.equal(D.debtOf("c1"), 2.5);
  assert.equal(store.get("products", "a").stock, 8);
  assert.equal(D.createReturn(sale, [{ productId: "a", qty: 3 }]).error, "too_many");
  assert.equal(D.returnableLines(sale)[0].can, 2);
});

test("void restores stock; refused when returns exist or shift closed", () => {
  fresh();
  const sh = D.openShift(0, "x").shift;
  const s1 = D.createSale({ lines: [{ productId: "a", qty: 3 }], tender: { cash: 100 } }).sale;
  assert.equal(store.get("products", "a").stock, 7);
  assert.ok(D.voidSale(s1, "ошибка").sale);
  assert.equal(store.get("products", "a").stock, 10);
  assert.equal(D.voidSale(s1, "ещё").error, "already");
  const s2 = D.createSale({ lines: [{ productId: "a", qty: 3 }], tender: { cash: 100 } }).sale;
  D.createReturn(s2, [{ productId: "a", qty: 1 }]);
  assert.equal(D.voidSale(s2, "x").error, "has_returns");
  D.closeShift(sh, 0, "", "x");
  const sh2 = D.openShift(0, "x").shift;
  assert.ok(sh2);
  const s3 = D.createSale({ lines: [{ productId: "a", qty: 1 }], tender: { cash: 100 } }).sale;
  D.closeShift(sh2, 0, "", "x");
  assert.equal(D.voidSale(s3, "x").error, "shift_closed");
});

test("shift cash expectation: float + cash sales + debt payments − refunds − expenses", () => {
  fresh();
  const sh = D.openShift(100, "x").shift;
  const s = D.createSale({ lines: [{ productId: "a", qty: 2 }], tender: { cash: 25 } }).sale; // +25 cash
  D.createSale({ lines: [{ productId: "a", qty: 1 }], tender: { card: 12.5 } }); // card, not in drawer
  D.createSale({ lines: [{ productId: "a", qty: 2 }], tender: { cash: 10 }, customerId: "c1" }); // +10 cash, debt 15
  D.payDebt("c1", 5, "cash"); // +5
  D.createReturn(s, [{ productId: "a", qty: 1 }], { method: "cash" }); // −12.5
  D.addCashMove({ type: "expense", amount: 7, reason: "Вода" }); // −7
  D.addCashMove({ type: "withdrawal", amount: 20, reason: "Владельцу" }); // −20
  D.addCashMove({ type: "deposit", amount: 3, reason: "Размен" }); // +3
  const st = D.shiftStats(sh);
  assert.equal(st.count, 3);
  assert.equal(st.byMethod.cash, 35);
  assert.equal(st.byMethod.card, 12.5);
  assert.equal(st.expectedCash, 100 + 35 + 5 - 12.5 - 27 + 3);
  assert.equal(st.spent, 7);
  const closed = D.closeShift(sh, 100, "", "x");
  assert.equal(closed.shift.diff, r(100 - st.expectedCash));
  assert.equal(D.currentShift(), null);
  function r(x) { return Math.round(x * 100) / 100; }
});

test("receiving goods: weighted average cost, undo restores", () => {
  fresh();
  const r = D.receiveGoods({ lines: [{ productId: "a", qty: 10, cost: 11, price: 15 }], invoice: "INV-1" });
  const p = store.get("products", "a");
  assert.equal(p.stock, 20);
  assert.equal(p.cost, 9.5); // (10*8 + 10*11)/20
  assert.equal(p.price, 15);
  assert.equal(D.receiptDocs().length, 1);
  assert.ok(D.cancelReceipt(r.docId).ok);
  assert.equal(p.stock, 10);
  assert.equal(p.cost, 8);
  assert.equal(p.price, 12.5);
  assert.equal(db.purchases.length, 0);
});

test("cannot cancel a receipt whose goods were sold", () => {
  fresh();
  const r = D.receiveGoods({ lines: [{ productId: "a", qty: 5, cost: 8 }] });
  D.openShift(0, "x");
  D.createSale({ lines: [{ productId: "a", qty: 14 }], tender: { cash: 500 } });
  assert.equal(D.cancelReceipt(r.docId).error, "stock_used");
});

test("write-off, inventory and movement history", () => {
  fresh();
  const p = store.get("products", "a");
  assert.equal(D.adjustStock(p, -11, { reason: "broken" }).error, "negative");
  assert.ok(D.adjustStock(p, -2, { reason: "tester" }).adj);
  assert.equal(p.stock, 8);
  const res = D.applyInventory(new Map([["a", 9], ["b", 5]]));
  assert.equal(res.changed, 1);
  assert.equal(p.stock, 9);
  const mv = D.movements("a");
  assert.deepEqual(mv.map((m) => m.qty), [-2, 1]);
});

test("old-format sales and debts are understood", () => {
  fresh();
  store.put("sales", { id: "old", number: "00007", date: "2025-01-01T10:00:00.000Z", lines: [{ productId: "a", name: "x", qty: 1, priceAzn: 12.5, costAzn: 8 }], grossAzn: 12.5, discountAzn: 0, totalAzn: 12.5, paidAzn: 5, debtAzn: 7.5, customerId: "c1", paymentMethod: "cash", currency: "AZN", rate: 1, totalCurrency: 12.5 });
  assert.equal(D.debtOf("c1"), 7.5);
  assert.deepEqual(D.salePayments(db.sales[0]), [{ method: "cash", amountAzn: 5 }]);
  D.openShift(0, "x");
  assert.equal(D.createSale({ lines: [{ productId: "a", qty: 1 }], tender: { cash: 13 } }).sale.number, "00008");
});

test("period report: revenue, profit, refunds", () => {
  fresh();
  D.openShift(0, "x");
  const s = D.createSale({ lines: [{ productId: "a", qty: 2 }], tender: { cash: 25 } }).sale; // 25 revenue, cost 16
  D.createReturn(s, [{ productId: "a", qty: 1 }]);
  const from = new Date(Date.now() - 86400000), to = new Date(Date.now() + 86400000);
  const rep = D.periodReport(from, to);
  assert.equal(rep.total, 25);
  assert.equal(rep.refunds, 12.5);
  assert.equal(rep.net, 12.5);
  assert.equal(rep.cogs, 8);
  assert.equal(rep.profit, 4.5);
  assert.equal(rep.byProduct[0].qty, 1);
  assert.equal(rep.byCategory[0].name, "Угли");
});

test("internal barcodes are valid EAN-13 and unique", () => {
  fresh();
  const seen = new Set();
  for (let i = 0; i < 50; i++) {
    const c = D.nextInternalBarcode();
    assert.match(c, /^200\d{10}$/);
    assert.equal(c[12], D.ean13CheckDigit(c.slice(0, 12)));
    assert.ok(!seen.has(c));
    seen.add(c);
  }
  assert.equal(D.ean13CheckDigit("400638133393"), "1"); // known EAN-13 4006381333931
});

test("reorder list uses per-product minimum and default supplier", () => {
  fresh();
  const p = store.get("products", "a");
  p.minStock = 12;
  p.supplierId = "s1";
  const list = D.reorderList();
  assert.ok(list.find((r) => r.product.id === "a" && r.supplierId === "s1" && r.qty >= 1));
});

test("partial returns never cancel more debt than the receipt itself had", () => {
  fresh();
  // the customer owes 100 from an unrelated old sale, and 50 from this one (paid 50 cash of 100)
  D.openShift(0, "x");
  store.put("sales", { id: "old", number: "00001", date: new Date().toISOString(), lines: [], grossAzn: 100, discountAzn: 0, totalAzn: 100, paidAzn: 0, debtAzn: 100, customerId: "c1", shiftId: null, payments: [] });
  store.put("products", { id: "p100", name: "Дорогой", price: 50, cost: 1, stock: 10, active: true });
  const { sale } = D.createSale({ lines: [{ productId: "p100", qty: 2 }], tender: { cash: 50 }, customerId: "c1" });
  assert.equal(sale.debtAzn, 50);
  const r1 = D.createReturn(sale, [{ productId: "p100", qty: 1 }]);
  assert.equal(r1.ret.refundAzn, 50);
  assert.equal(r1.ret.debtReductionAzn, 50); // the receipt's own debt goes first
  const r2 = D.createReturn(sale, [{ productId: "p100", qty: 1 }]);
  assert.equal(r2.ret.debtReductionAzn, 0); // nothing left to cancel for this receipt: cash goes back
  assert.equal(r2.ret.cashRefundAzn, 50);
  assert.equal(D.debtOf("c1"), 100); // the unrelated old debt is untouched
});

test("recently received goods are not 'dead stock'", () => {
  fresh();
  store.put("products", { id: "n", name: "Новинка", price: 5, cost: 2, stock: 0, active: true });
  D.receiveGoods({ lines: [{ productId: "n", qty: 4, cost: 2 }] });
  assert.ok(!D.deadStock(30).some((x) => x.product.id === "n"));
  // goods of 100 days ago with no sales are dead
  const old = store.get("products", "a");
  assert.ok(D.deadStock(30).some((x) => x.product.id === "a"));
  assert.equal(D.deadStock(30).find((x) => x.product.id === "a").lastSale, 0);
  assert.ok(old);
});

test("price changed at the till is what is charged, reported and refunded", () => {
  fresh();
  D.openShift(0, "x");
  const { sale } = D.createSale({ lines: [{ productId: "a", qty: 2, priceAzn: 10 }, { productId: "b", qty: 1 }], tender: { cash: 100 }, user: "Анар" });
  assert.equal(sale.lines[0].priceAzn, 10);
  assert.equal(sale.lines[0].listPriceAzn, 12.5);
  assert.equal(sale.lines[1].priceAzn, 0.1);
  assert.equal(sale.lines[1].listPriceAzn, undefined);
  assert.equal(sale.totalAzn, 20.1);
  assert.equal(store.get("products", "a").price, 12.5); // the catalogue price is not touched
  const r = D.createReturn(sale, [{ productId: "a", qty: 1 }]);
  assert.equal(r.ret.refundAzn, 10);
  const bad = D.createSale({ lines: [{ productId: "a", qty: 1, priceAzn: -5 }], tender: { cash: 50 } });
  assert.equal(bad.sale.lines[0].priceAzn, 12.5); // negative price is ignored
});

test("shift figures can be restricted to one cashier", () => {
  fresh();
  const sh = D.openShift(0, "x").shift;
  D.createSale({ lines: [{ productId: "a", qty: 1 }], tender: { cash: 12.5 }, user: "Анар" });
  D.createSale({ lines: [{ productId: "a", qty: 2 }], tender: { cash: 25 }, user: "Лейла" });
  assert.equal(D.shiftStats(sh).total, 37.5);
  assert.equal(D.shiftStats(sh, (r) => r.user === "Анар").total, 12.5);
});
