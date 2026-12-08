// Randomised consistency test: thousands of random operations (sales, voids, returns, debts, receiving, write-offs,
// inventory, cash moves, shifts) with the invariants that must always hold checked after every step.
import test from "node:test";
import assert from "node:assert/strict";

globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, rev: 1 }) });
const store = await import("../../web/js/store.js");
const D = await import("../../web/js/domain.js");
const { db } = store;
const c100 = (x) => Math.round(Number(x || 0) * 100);

function rng(seed) { let s = seed >>> 0; return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296); }

function checkInvariants(step, initial, oversell) {
  const where = `step ${step}`;
  // stock == initial + movements (sales, returns, receipts, adjustments)
  for (const p of db.products) {
    if (D.isBundle(p)) continue;
    const mv = D.movements(p.id).reduce((a, r) => a + r.qty, 0);
    assert.equal(p.stock, initial.get(p.id) + mv, `${where}: stock of ${p.name} (${p.stock}) != initial + movements (${initial.get(p.id) + mv})`);
    if (!oversell) assert.ok(p.stock >= 0, `${where}: negative stock of ${p.name}: ${p.stock}`);
  }
  for (const b of db.products.filter(D.isBundle)) assert.ok(b.stock >= 0 && Number.isInteger(b.stock), `${where}: bundle stock ${b.stock}`);
  // sales are internally consistent
  for (const s of db.sales) {
    assert.equal(c100(s.paidAzn) + c100(s.debtAzn), c100(s.totalAzn), `${where}: sale ${s.number} paid+debt != total`);
    assert.ok(c100(s.changeAzn) >= 0 && c100(s.debtAzn) >= 0, `${where}: negative change/debt`);
    const pays = D.salePayments(s).reduce((a, p) => a + c100(p.amountAzn), 0);
    assert.equal(pays, c100(s.paidAzn), `${where}: payments of ${s.number} != paid`);
  }
  // debts are never negative and match the records
  const dm = D.debtMap();
  for (const c of db.customers) {
    let raw = 0;
    for (const s of db.sales) if (!s.voided && s.customerId === c.id) raw += c100(s.debtAzn);
    for (const r of db.returns) if (r.customerId === c.id) raw -= c100(r.debtReductionAzn);
    for (const p of db.payments) if (p.customerId === c.id) raw -= c100(p.amountAzn);
    assert.ok((dm.get(c.id) || 0) >= 0, `${where}: negative debt`);
    assert.equal(c100(dm.get(c.id) || 0), Math.max(0, raw), `${where}: debt of ${c.name}`);
    assert.ok(raw >= 0, `${where}: debt ledger of ${c.name} went below zero (${raw}) — a payment or return exceeded what is owed`);
  }
  // returns never exceed what was sold
  for (const s of db.sales) for (const l of s.lines) {
    const back = db.returns.filter((r) => r.saleId === s.id).reduce((a, r) => a + r.lines.filter((x) => x.productId === l.productId).reduce((b, x) => b + x.qty, 0), 0);
    assert.ok(back <= l.qty, `${where}: returned more than sold`);
  }
  // shift cash == independent calculation
  for (const sh of db.shifts) {
    const st = D.shiftStats(sh);
    let cash = c100(sh.openingCash);
    for (const s of db.sales) if (s.shiftId === sh.id && !s.voided) for (const p of D.salePayments(s)) if (p.method === "cash") cash += c100(p.amountAzn);
    for (const p of db.payments) if (p.shiftId === sh.id && (p.method || "cash") === "cash") cash += c100(p.amountAzn);
    for (const r of db.returns) if (r.shiftId === sh.id && (r.refundMethod || "cash") === "cash") cash -= c100(r.refundAzn) - c100(r.debtReductionAzn);
    for (const e of db.expenses) if (e.shiftId === sh.id) cash += e.type === "deposit" ? c100(e.amountAzn) : -c100(e.amountAzn);
    assert.equal(c100(st.expectedCash), cash, `${where}: expected cash of shift ${sh.number}`);
  }
  // report totals
  const rep = D.periodReport(new Date(2000, 0, 1), new Date(2100, 0, 1));
  const sold = db.sales.filter((s) => !s.voided).reduce((a, s) => a + c100(s.totalAzn), 0);
  const refunds = db.returns.reduce((a, r) => a + c100(r.refundAzn), 0);
  assert.equal(c100(rep.net), sold - refunds, `${where}: report net`);
  assert.equal(c100(rep.total), sold, `${where}: report total`);
}

const SEEDS = process.env.FUZZ_SEEDS ? Array.from({ length: Number(process.env.FUZZ_SEEDS) }, (_, i) => [i + 1, i % 2 === 1]) : [[1, false], [2, false], [3, true], [4, true], [5, false]];
for (const [seed, oversell] of SEEDS) {
  test(`fuzz seed ${seed} oversell=${oversell}`, () => {
    store._resetForTests({ settings: { requireShift: false, allowOversell: oversell, costMethod: seed % 2 ? "avg" : "last" } });
    const R = rng(seed * 7919);
    const pick = (a) => a[Math.floor(R() * a.length)];
    const ri = (lo, hi) => lo + Math.floor(R() * (hi - lo + 1));
    const initial = new Map();
    for (let i = 0; i < 6; i++) {
      const stock = ri(0, 30);
      store.put("products", { id: "p" + i, name: "Товар" + i, price: ri(1, 40) + [0, 0.5, 0.25, 0.1][ri(0, 3)], cost: ri(1, 20) / 2, stock, active: true });
      initial.set("p" + i, stock);
    }
    store.put("products", { id: "b1", name: "Набор", price: 30, bundle: [{ productId: "p0", qty: 1 }, { productId: "p1", qty: 2 }], active: true });
    D.refreshBundles();
    for (let i = 0; i < 4; i++) store.put("customers", { id: "c" + i, name: "Клиент" + i, discountPct: i === 1 ? 10 : 0, debtLimit: i === 2 ? 50 : 0 });
    D.openShift(ri(0, 100), "x");
    const plain = () => db.products.filter((p) => !D.isBundle(p));
    for (let step = 1; step <= 700; step++) {
      const op = R();
      if (op < 0.38) {
        const lines = [];
        for (let k = ri(1, 3); k > 0; k--) lines.push({ productId: R() < 0.12 ? "b1" : pick(plain()).id, qty: ri(1, 5), ...(R() < 0.15 ? { priceAzn: ri(1, 30) / 2 } : {}) });
        const uniq = new Map(); for (const l of lines) uniq.set(l.productId, l);
        const tender = {};
        const mode = R();
        if (mode < 0.4) tender.cash = ri(0, 400);
        else if (mode < 0.6) tender.card = ri(0, 80);
        else if (mode < 0.75) { tender.cash = ri(0, 30); tender.transfer = ri(0, 20); }
        const res = D.createSale({ lines: [...uniq.values()], tender, customerId: R() < 0.5 ? pick(db.customers).id : undefined, discountAzn: R() < 0.2 ? ri(0, 10) : 0, user: "x" });
        if (res.sale) assert.ok(c100(res.sale.totalAzn) >= 0, "sale total negative");
      } else if (op < 0.46) {
        const live = db.sales.filter((s) => !s.voided);
        if (live.length) D.voidSale(pick(live), "t", "x");
      } else if (op < 0.58) {
        const live = db.sales.filter((s) => !s.voided);
        if (live.length) {
          const s = pick(live); const av = D.returnableLines(s);
          if (av.length) { const l = pick(av); D.createReturn(s, [{ productId: l.productId, qty: ri(1, l.can) }], { method: pick(["cash", "card", "transfer"]), user: "x" }); }
        }
      } else if (op < 0.62) {
        if (db.returns.length) D.deleteReturn(pick(db.returns));
      } else if (op < 0.7) {
        const c = pick(db.customers); const owed = D.debtOf(c.id);
        if (owed > 0) D.payDebt(c.id, Math.min(owed, Math.max(0.01, Math.round(R() * owed * 100) / 100)), pick(["cash", "card", "transfer"]), "x");
      } else if (op < 0.78) {
        D.receiveGoods({ lines: [{ productId: pick(plain()).id, qty: ri(1, 12), cost: ri(1, 20) / 2 }], user: "x" });
      } else if (op < 0.82) {
        const docs = D.receiptDocs(); if (docs.length) D.cancelReceipt(pick(docs).docId);
      } else if (op < 0.88) {
        D.adjustStock(pick(plain()), R() < 0.6 ? -ri(1, 5) : ri(1, 5), { user: "x" });
      } else if (op < 0.91) {
        D.applyInventory(new Map([[pick(plain()).id, ri(0, 25)]]), "x");
      } else if (op < 0.96) {
        D.addCashMove({ type: pick(["expense", "withdrawal", "deposit"]), amount: ri(1, 50), reason: "t", user: "x" });
      } else {
        const sh = D.currentShift();
        if (sh) D.closeShift(sh, ri(0, 500), "", "x"); else D.openShift(ri(0, 50), "x");
      }
      checkInvariants(step, initial, oversell);
    }
  });
}
