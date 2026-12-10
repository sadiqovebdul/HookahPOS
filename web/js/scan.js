// Barcode reading from a camera frame without any library: EAN-13 / UPC-A / EAN-8 and the Code 128 labels
// that HookahPOS prints itself. Used when the phone's browser has no BarcodeDetector (iPhone Safari, some Androids).
// Everything works on "runs": the widths in pixels of alternating black and white stripes along one scan line.
import { CODE128_PATTERNS } from "./barcode.js";

const L = ["0001101", "0011001", "0010011", "0111101", "0100011", "0110001", "0101111", "0111011", "0110111", "0001011"];
const G = ["0100111", "0110011", "0011011", "0100001", "0011101", "0111001", "0000101", "0010001", "0001001", "0010111"];
const R = ["1110010", "1100110", "1101100", "1000010", "1011100", "1001110", "1010000", "1000100", "1001000", "1110100"];
const PARITY = ["LLLLLL", "LLGLGG", "LLGGLG", "LLGGGL", "LGLLGG", "LGGLLG", "LGGGLL", "LGLGLG", "LGLGGL", "LGGLGL"];

const runsOf = (bits) => {
  const out = [];
  let cur = bits[0], n = 0;
  for (const b of bits) { if (b === cur) n++; else { out.push(n); cur = b; n = 1; } }
  out.push(n);
  return out;
};
const TABLE = (arr) => arr.map(runsOf);
const L_R = TABLE(L), G_R = TABLE(G), R_R = TABLE(R);
const C128_R = CODE128_PATTERNS.map((s) => [...s].map(Number));

/** Best digit for 4 measured runs (already in module units). */
function bestDigit(w, tables) {
  let best = -1, bestErr = 1e9, bestT = -1;
  tables.forEach((tab, ti) => {
    tab.forEach((pat, d) => {
      let e = 0;
      for (let k = 0; k < 4; k++) e += Math.abs(w[k] - pat[k]);
      if (e < bestErr) { bestErr = e; best = d; bestT = ti; }
    });
  });
  return bestErr <= 1.6 ? { d: best, t: bestT } : null;
}

const checkOk = (str) => {
  const d = [...str].map(Number);
  let s = 0;
  for (let i = 0; i < d.length - 1; i++) s += d[d.length - 2 - i] * (i % 2 === 0 ? 3 : 1);
  return (10 - (s % 10)) % 10 === d[d.length - 1];
};

function ean13At(runs, i) {
  if (i + 59 > runs.length) return null;
  let tot = 0;
  for (let k = 0; k < 59; k++) tot += runs[i + k];
  const m = tot / 95;
  if (m < 1) return null;
  const w = (k) => runs[i + k] / m;
  for (const k of [0, 1, 2, 27, 28, 29, 30, 31, 56, 57, 58]) if (Math.abs(w(k) - 1) > 0.55) return null;
  let first = "", digits = "", par = "";
  for (let n = 0; n < 6; n++) {
    const r = bestDigit([w(3 + 4 * n), w(4 + 4 * n), w(5 + 4 * n), w(6 + 4 * n)], [L_R, G_R]);
    if (!r) return null;
    digits += r.d; par += r.t === 0 ? "L" : "G";
  }
  const pi = PARITY.indexOf(par);
  if (pi < 0) return null;
  first = String(pi);
  for (let n = 0; n < 6; n++) {
    const r = bestDigit([w(32 + 4 * n), w(33 + 4 * n), w(34 + 4 * n), w(35 + 4 * n)], [R_R]);
    if (!r) return null;
    digits += r.d;
  }
  const code = first + digits;
  return checkOk(code) ? code : null;
}

function ean8At(runs, i) {
  if (i + 43 > runs.length) return null;
  let tot = 0;
  for (let k = 0; k < 43; k++) tot += runs[i + k];
  const m = tot / 67;
  if (m < 1) return null;
  const w = (k) => runs[i + k] / m;
  for (const k of [0, 1, 2, 19, 20, 21, 22, 23, 40, 41, 42]) if (Math.abs(w(k) - 1) > 0.55) return null;
  let code = "";
  for (let n = 0; n < 4; n++) {
    const r = bestDigit([w(3 + 4 * n), w(4 + 4 * n), w(5 + 4 * n), w(6 + 4 * n)], [L_R]);
    if (!r) return null;
    code += r.d;
  }
  for (let n = 0; n < 4; n++) {
    const r = bestDigit([w(24 + 4 * n), w(25 + 4 * n), w(26 + 4 * n), w(27 + 4 * n)], [R_R]);
    if (!r) return null;
    code += r.d;
  }
  return checkOk(code) ? code : null;
}

function code128At(runs, i) {
  if (i + 6 > runs.length) return null;
  let t0 = 0;
  for (let k = 0; k < 6; k++) t0 += runs[i + k];
  const m = t0 / 11;
  if (m < 1) return null;
  const sym = (at, count) => {
    const w = [];
    for (let k = 0; k < count; k++) w.push(runs[at + k] / m);
    let best = -1, bestErr = 1e9;
    C128_R.forEach((pat, v) => {
      if (pat.length !== count) return;
      let e = 0;
      for (let k = 0; k < count; k++) e += Math.abs(w[k] - pat[k]);
      if (e < bestErr) { bestErr = e; best = v; }
    });
    return bestErr <= 1.8 ? best : -1;
  };
  const start = sym(i, 6);
  if (start !== 104 && start !== 105) return null;
  const vals = [start];
  let at = i + 6, mode = start === 105 ? "C" : "B";
  let out = "";
  for (let n = 0; n < 60; n++) {
    if (at + 7 <= runs.length) {
      const stop = sym(at, 7);
      if (stop === 106) {
        let sum = vals[0];
        for (let k = 1; k < vals.length - 1; k++) sum += vals[k] * k;
        return sum % 103 === vals[vals.length - 1] && out ? out : null;
      }
    }
    if (at + 6 > runs.length) return null;
    const v = sym(at, 6);
    if (v < 0 || v > 105) return null;
    vals.push(v);
    at += 6;
    // the last pushed value is the checksum when the stop follows; decode text lazily: skip it if stop is next
    const peek = at + 7 <= runs.length ? sym(at, 7) : -1;
    if (peek === 106) continue;
    if (mode === "C") {
      if (v === 100) mode = "B";
      else if (v <= 99) out += String(v).padStart(2, "0");
      else return null;
    } else {
      if (v === 99) mode = "C";
      else if (v >= 0 && v <= 94) out += String.fromCharCode(v + 32);
      else return null; // code set A, function codes: never printed by this program
    }
  }
  return null;
}

/** Decodes one line of black/white run widths. `startsBlack` tells the colour of runs[0]. */
export function decodeRuns(runs, startsBlack = true) {
  const tryOne = (rs, black0) => {
    for (let i = black0 ? 0 : 1; i < rs.length; i += 2) {
      const a = ean13At(rs, i) || ean8At(rs, i) || code128At(rs, i);
      if (a) return a;
    }
    return null;
  };
  const fwd = tryOne(runs, startsBlack);
  if (fwd) return fwd;
  const rev = runs.slice().reverse();
  const lastBlack = startsBlack ? runs.length % 2 === 1 : runs.length % 2 === 0;
  return tryOne(rev, lastBlack);
}

/** Turns one row of grey pixels into runs and decodes it. */
export function decodeLine(gray) {
  const n = gray.length;
  if (n < 60) return null;
  // 3-pixel smoothing, then a threshold halfway between the dark and light levels of this line
  const s = new Float32Array(n);
  for (let i = 0; i < n; i++) s[i] = (gray[Math.max(0, i - 1)] + gray[i] + gray[Math.min(n - 1, i + 1)]) / 3;
  const sorted = Array.from(s).sort((a, b) => a - b);
  const lo = sorted[Math.floor(n * 0.05)], hi = sorted[Math.floor(n * 0.95)];
  if (hi - lo < 40) return null;
  const thr = (lo + hi) / 2;
  const runs = [];
  let black = s[0] < thr, cur = black, len = 0;
  const startsBlack = black;
  for (let i = 0; i < n; i++) {
    const b = s[i] < thr;
    if (b === cur) len++; else { runs.push(len); cur = b; len = 1; }
  }
  runs.push(len);
  return decodeRuns(runs, startsBlack);
}

/** Tries several horizontal lines of a frame (gray = Uint8 luminance, row-major). */
export function decodeImage(gray, w, h) {
  const rows = [0.5, 0.42, 0.58, 0.34, 0.66, 0.26, 0.74, 0.18, 0.82];
  for (const f of rows) {
    const y = Math.min(h - 1, Math.max(0, Math.round(h * f)));
    const code = decodeLine(gray.subarray(y * w, y * w + w));
    if (code) return code;
  }
  return null;
}
