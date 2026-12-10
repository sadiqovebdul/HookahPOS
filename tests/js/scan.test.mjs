import test from "node:test";
import assert from "node:assert/strict";
import { decodeLine, decodeImage, decodeRuns } from "../../web/js/scan.js";
import { code128Modules } from "../../web/js/barcode.js";

const L = ["0001101", "0011001", "0010011", "0111101", "0100011", "0110001", "0101111", "0111011", "0110111", "0001011"];
const G = ["0100111", "0110011", "0011011", "0100001", "0011101", "0111001", "0000101", "0010001", "0001001", "0010111"];
const R = ["1110010", "1100110", "1101100", "1000010", "1011100", "1001110", "1010000", "1000100", "1001000", "1110100"];
const PARITY = ["LLLLLL", "LLGLGG", "LLGGLG", "LLGGGL", "LGLLGG", "LGGLLG", "LGGGLL", "LGLGLG", "LGLGGL", "LGGLGL"];

const withCheck = (d12) => { let s = 0; [...d12].forEach((c, i) => (s += Number(c) * (i % 2 ? 3 : 1))); return d12 + ((10 - (s % 10)) % 10); };
function ean13Bits(code) {
  const par = PARITY[Number(code[0])];
  let b = "101";
  for (let i = 0; i < 6; i++) b += (par[i] === "L" ? L : G)[Number(code[1 + i])];
  b += "01010";
  for (let i = 0; i < 6; i++) b += R[Number(code[7 + i])];
  return b + "101";
}
function ean8Bits(code) {
  let b = "101";
  for (let i = 0; i < 4; i++) b += L[Number(code[i])];
  b += "01010";
  for (let i = 0; i < 4; i++) b += R[Number(code[4 + i])];
  return b + "101";
}
function bitsOf128(text) {
  const mods = code128Modules(text);
  let b = "", black = true;
  for (const m of mods) { b += (black ? "1" : "0").repeat(m); black = !black; }
  return b;
}
/** Renders bits to a grey line: px per module (may be fractional), quiet zones, blur and noise. */
function render(bits, { px = 3, quiet = 12, blur = 1, noise = 0, dark = 30, light = 225, seed = 1 } = {}) {
  let rnd = seed;
  const rand = () => ((rnd = (rnd * 1664525 + 1013904223) >>> 0) / 4294967296);
  const total = Math.ceil((bits.length + quiet * 2) * px);
  const raw = new Float32Array(total).fill(light);
  for (let x = 0; x < total; x++) {
    const m = Math.floor(x / px) - quiet;
    if (m >= 0 && m < bits.length && bits[m] === "1") raw[x] = dark;
  }
  const out = new Uint8Array(total);
  for (let x = 0; x < total; x++) {
    let s = 0, n = 0;
    for (let k = -blur; k <= blur; k++) { s += raw[Math.min(total - 1, Math.max(0, x + k))]; n++; }
    out[x] = Math.max(0, Math.min(255, s / n + (rand() - 0.5) * noise));
  }
  return out;
}

test("EAN-13 reads at different sizes, blur and noise", () => {
  const codes = ["4006381333931", "5901234123457", withCheck("869050401234"), withCheck("200123456789"), withCheck("978020137962")];
  for (const c of codes) {
    for (const px of [2, 2.6, 3, 4.4, 6.3]) {
      assert.equal(decodeLine(render(ean13Bits(c), { px, blur: px > 2 ? 1 : 0, noise: 30 })), c, `${c} @${px}`);
    }
  }
});

test("EAN-13 upside down and with check digit errors", () => {
  const c = "4006381333931";
  const line = render(ean13Bits(c), { px: 3 });
  assert.equal(decodeLine(Uint8Array.from(Array.from(line).reverse())), c);
  const bad = c.slice(0, 12) + ((Number(c[12]) + 1) % 10);
  assert.equal(decodeLine(render(ean13Bits(bad), { px: 3 })), null, "a wrong check digit must never be accepted");
});

test("EAN-8 and Code 128 (the labels printed by the program)", () => {
  assert.equal(decodeLine(render(ean8Bits("96385074"), { px: 3 })), "96385074");
  for (const text of ["200000000017", "HP-1042", "A1b2", "2000000000123"]) {
    assert.equal(decodeLine(render(bitsOf128(text), { px: 2.5, noise: 20 })), text, text);
    const rev = Uint8Array.from(Array.from(render(bitsOf128(text), { px: 3 })).reverse());
    assert.equal(decodeLine(rev), text, text + " reversed");
  }
});

test("garbage never decodes", () => {
  let rnd = 7;
  const rand = () => ((rnd = (rnd * 1664525 + 1013904223) >>> 0) / 4294967296);
  for (let k = 0; k < 300; k++) {
    const line = new Uint8Array(400);
    for (let i = 0; i < line.length; i++) line[i] = rand() < 0.5 ? 20 : 230;
    assert.equal(decodeLine(line), null);
  }
  assert.equal(decodeLine(new Uint8Array(400).fill(128)), null);
  assert.equal(decodeRuns([1, 2, 3], true), null);
});

test("decodeImage finds the code on a middle line of a frame", () => {
  const line = render(ean13Bits("5901234123457"), { px: 3 });
  const w = line.length, h = 60;
  const img = new Uint8Array(w * h).fill(200);
  for (let y = 24; y < 40; y++) img.set(line, y * w);
  assert.equal(decodeImage(img, w, h), "5901234123457");
  assert.equal(decodeImage(new Uint8Array(w * h).fill(200), w, h), null);
});
