import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
const { qrMatrix, qrSvg, MAX_BYTES } = await import("../../web/js/qr.js");
const sha = (m) => crypto.createHash("sha1").update(m.map((r) => r.map((x) => (x ? 1 : 0)).join("")).join("\n")).digest("hex");

// These three codes were decoded back to the exact text with an independent QR reader (OpenCV) when the encoder was written,
// so a changed hash means the encoder changed and must be re-verified with a phone or a reader.
test("golden QR codes (decoded by an independent reader when recorded)", () => {
  assert.equal(sha(qrMatrix("https://instagram.com/hookah.baku")), "ffb9b5f3eb76947f24e3896278172d0133b58850");
  assert.equal(sha(qrMatrix("Привет, Баку! ☺")), "c261eeb40677e106f6c477ba3b120fc4af56dcda");
  assert.equal(sha(qrMatrix("w".repeat(213))), "75007ed0451d151f61fa9b445f002de73fe82fbe");
});

test("size grows with the text and the structure is valid", () => {
  const sizes = [1, 14, 26, 42, 62, 84, 106, 122, 152, 180, 213].map((n) => qrMatrix("a".repeat(n)).length);
  assert.deepEqual(sizes.map((s) => (s - 17) / 4), [1, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]); // exact byte capacity of each version at level M
  for (let i = 1; i < sizes.length; i++) assert.ok(sizes[i] >= sizes[i - 1]);
  const m = qrMatrix("https://example.com");
  const n = m.length;
  // finder patterns: 7×7 ring around a 3×3 core in three corners
  for (const [ox, oy] of [[0, 0], [n - 7, 0], [0, n - 7]]) {
    for (let y = 0; y < 7; y++) for (let x = 0; x < 7; x++) {
      const ring = x === 0 || x === 6 || y === 0 || y === 6, core = x >= 2 && x <= 4 && y >= 2 && y <= 4;
      assert.equal(m[oy + y][ox + x], ring || core, `finder at ${ox},${oy} (${x},${y})`);
    }
  }
  // timing patterns alternate
  for (let i = 8; i < n - 8; i++) { assert.equal(m[6][i], i % 2 === 0); assert.equal(m[i][6], i % 2 === 0); }
  assert.equal(m[n - 8][8], true); // the always-dark module
});

test("too long or empty text gives no code; SVG has the right size", () => {
  assert.equal(qrMatrix(""), null);
  assert.equal(qrMatrix("a".repeat(MAX_BYTES + 1)), null);
  assert.equal(qrSvg("a".repeat(500)), "");
  assert.match(qrSvg("hello", 30, 3, "mm"), /width="30mm" height="30mm"/);
  assert.match(qrSvg("hello", 168), /width="168" height="168"/);
});
