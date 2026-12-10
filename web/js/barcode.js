// Code 128 encoder (subsets B and C) that renders crisp SVG for labels and receipts.
// Scanners read it like any shop barcode.
export const CODE128_PATTERNS = [
  "212222","222122","222221","121223","121322","131222","122213","122312","132212","221213",
  "221312","231212","112232","122132","122231","113222","123122","123221","223211","221132",
  "221231","213212","223112","312131","311222","321122","321221","312212","322112","322211",
  "212123","212321","232121","111323","131123","131321","112313","132113","132311","211313",
  "231113","231311","112133","112331","132131","113123","113321","133121","313121","211331",
  "231131","213113","213311","213131","311123","311321","331121","312113","312311","332111",
  "314111","221411","431111","111224","111422","121124","121421","141122","141221","112214",
  "112412","122114","122411","142112","142211","241211","221114","413111","241112","134111",
  "111242","121142","121241","114212","124112","124211","411212","421112","421211","212141",
  "214121","412121","111143","111341","131141","114113","114311","411113","411311","113141",
  "114131","311141","411131","211412","211214","211232","2331112",
];
const P = CODE128_PATTERNS;
const START_B = 104, START_C = 105, CODE_B = 100, CODE_C = 99, STOP = 106;

/** Returns the Code 128 symbol values (start … checksum, stop) for printable ASCII text. */
export function code128Values(text) {
  const s = String(text);
  if (!s.length) throw new Error("empty barcode");
  for (const ch of s) if (ch.charCodeAt(0) < 32 || ch.charCodeAt(0) > 126) throw new Error("unsupported character in barcode");
  const vals = [];
  let i = 0;
  let mode;
  const digitsAhead = (from) => {
    let n = 0;
    while (from + n < s.length && s[from + n] >= "0" && s[from + n] <= "9") n++;
    return n;
  };
  // Start in C when the text begins with at least 4 digits (or is only 2 digits), else in B.
  const lead = digitsAhead(0);
  if (lead >= 4 || (lead === s.length && lead >= 2 && lead % 2 === 0)) {
    mode = "C";
    vals.push(START_C);
  } else {
    mode = "B";
    vals.push(START_B);
  }
  while (i < s.length) {
    if (mode === "C") {
      const run = digitsAhead(i);
      if (run >= 2) {
        vals.push(Number(s.slice(i, i + 2)));
        i += 2;
        continue;
      }
      vals.push(CODE_B);
      mode = "B";
    } else {
      const run = digitsAhead(i);
      if (run >= 6 || (run >= 4 && i + run === s.length)) {
        // an odd run starts with one digit in B so the rest pairs up in C
        if (run % 2 === 1) {
          vals.push(s.charCodeAt(i) - 32);
          i++;
        }
        vals.push(CODE_C);
        mode = "C";
        continue;
      }
      vals.push(s.charCodeAt(i) - 32);
      i++;
    }
  }
  let check = vals[0];
  for (let k = 1; k < vals.length; k++) check += vals[k] * k;
  vals.push(check % 103, STOP);
  return vals;
}

/** Module widths (bar, space, bar, …) of the whole symbol including 10-module quiet zones. */
export function code128Modules(text) {
  const mods = [];
  for (const v of code128Values(text)) for (const ch of P[v]) mods.push(Number(ch));
  return mods;
}

/** SVG string. `moduleWidth` in px per narrow bar; height in px. */
export function barcodeSvg(text, { moduleWidth = 2, height = 50, quiet = 10, showText = true, fontSize = 12 } = {}) {
  const mods = code128Modules(text);
  const total = mods.reduce((a, b) => a + b, 0);
  const width = (total + quiet * 2) * moduleWidth;
  let x = quiet * moduleWidth;
  let bars = "";
  mods.forEach((m, idx) => {
    const w = m * moduleWidth;
    if (idx % 2 === 0) bars += `<rect x="${x}" y="0" width="${w}" height="${height}"/>`;
    x += w;
  });
  const h = height + (showText ? fontSize + 4 : 0);
  const label = showText ? `<text x="${width / 2}" y="${height + fontSize}" text-anchor="middle" font-family="Arial,sans-serif" font-size="${fontSize}" fill="#000">${String(text).replace(/[&<>]/g, "")}</text>` : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${h}" width="${width}" height="${h}" shape-rendering="crispEdges" preserveAspectRatio="xMidYMid meet"><rect width="${width}" height="${h}" fill="#fff"/><g fill="#000">${bars}</g>${label}</svg>`;
}
