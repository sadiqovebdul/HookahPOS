// Stock count from a phone: the camera (or a Bluetooth scanner) adds +1 per scanned item, the counts are sent to
// the computer and wait there until a person applies them in "Товары → Инвентаризация". Nothing in the shop data is changed from here.
import { esc } from "./util.js";
import { t, getLang, setLang } from "./i18n.js";
import { decodeImage } from "./scan.js";

const TOKEN_KEY = "hookah_m_token", DRAFT_KEY = "hookah_inv_draft";
const st = { products: [], store: "", counts: {}, q: "", msg: "", kind: "", cam: false, sending: false, dirty: false, hit: "", loaded: false };
let token = "", stream = null, timer = 0, detector = null, lastCode = "", lastAt = 0, canvas = null;

const $ = (s) => document.querySelector(s);
const isBundle = (p) => Array.isArray(p.bundle) && p.bundle.length > 0;
const norm = (s) => String(s || "").toLowerCase().replace(/ё/g, "е");
const stripZeros = (s) => String(s).replace(/^0+/, "");

function readToken() {
  const h = decodeURIComponent((location.hash || "").replace(/^#/, "")).trim();
  if (h) {
    token = h;
    try { localStorage.setItem(TOKEN_KEY, h); } catch {}
    history.replaceState(null, "", location.pathname);
  } else {
    try { token = localStorage.getItem(TOKEN_KEY) || ""; } catch {}
  }
}
function saveDraft() { try { localStorage.setItem(DRAFT_KEY, JSON.stringify(st.counts)); } catch {} }
function loadDraft() { try { const d = JSON.parse(localStorage.getItem(DRAFT_KEY) || "{}"); return d && typeof d === "object" ? d : {}; } catch { return {}; } }

function say(msg, kind = "") { st.msg = msg; st.kind = kind; const el = $("#msg"); if (el) { el.textContent = msg; el.className = "msg " + kind; el.hidden = !msg; } }

async function api(path, opt = {}) {
  const r = await fetch(path, { ...opt, headers: { "X-Token": token, ...(opt.body ? { "Content-Type": "application/json" } : {}) }, cache: "no-store" });
  if (r.status === 403) throw new Error(t("Ссылка устарела или отключена. Откройте новую ссылку из настроек кассы."));
  if (r.status === 429) throw new Error(t("Слишком много попыток. Подождите минуту."));
  if (r.status === 402) throw new Error(t("Лицензия не активна"));
  if (!r.ok) throw new Error(t("Ошибка") + " (" + r.status + ")");
  return r.json();
}

async function load() {
  if (!token) return say(t("Откройте ссылку из настроек кассы (раздел «Отчёты на телефоне»)."), "bad");
  try {
    const body = await api("/m/data");
    const d = body.data || {};
    st.products = (Array.isArray(d.products) ? d.products : []).filter((p) => p && p.id && p.active !== false && !isBundle(p));
    st.products.sort((a, b) => String(a.name).localeCompare(String(b.name), getLang()));
    st.store = (d.settings && d.settings.storeName) || "";
    const local = loadDraft();
    if (Object.keys(local).length) st.counts = local;
    else { const pend = await api("/m/inventory"); st.counts = pend.counts || {}; }
    const ids = new Set(st.products.map((p) => p.id));
    for (const id of Object.keys(st.counts)) if (!ids.has(id)) delete st.counts[id];
    st.loaded = true;
    say("");
  } catch (e) {
    say(e instanceof TypeError ? t("Нет связи с кассой: компьютер выключен или телефон не в Wi-Fi магазина.") : e.message, "bad");
  }
  drawList();
}

function findProduct(code) {
  const c = String(code).trim();
  if (!c) return null;
  const z = stripZeros(c);
  return st.products.find((p) => p.barcode === c || (p.sku && p.sku === c))
    || (z && st.products.find((p) => (p.barcode && stripZeros(p.barcode) === z) || (p.sku && stripZeros(p.sku) === z)))
    || null;
}

let audio = null;
function beep(ok) {
  try {
    navigator.vibrate?.(ok ? 40 : [60, 40, 60]);
    audio = audio || new (window.AudioContext || window.webkitAudioContext)();
    const o = audio.createOscillator(), g = audio.createGain();
    o.frequency.value = ok ? 1100 : 300; g.gain.value = 0.08;
    o.connect(g); g.connect(audio.destination); o.start(); o.stop(audio.currentTime + (ok ? 0.08 : 0.25));
  } catch {}
}

function bump(id, delta) {
  const cur = Number(st.counts[id]) || 0;
  const next = Math.max(0, Math.min(1000000, cur + delta));
  st.counts[id] = next;
  st.dirty = true;
  saveDraft();
}

function onCode(code, fromCamera) {
  const now = Date.now();
  if (fromCamera && code === lastCode && now - lastAt < 1800) return;
  lastCode = code; lastAt = now;
  const p = findProduct(code);
  if (!p) { beep(false); say(t("Товар не найден") + ": " + code, "bad"); return; }
  bump(p.id, 1);
  beep(true);
  st.hit = p.id;
  say(`${p.name}: ${st.counts[p.id]}`, "ok");
  st.q = ""; const q = $("#q"); if (q) q.value = "";
  drawList();
  document.getElementById("it_" + p.id)?.scrollIntoView({ block: "center" });
}

// ---- camera
async function startCam() {
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia)
    return say(t("Камера работает только по защищённой ссылке (https://…). Откройте ссылку «с камерой» из настроек кассы и подтвердите предупреждение браузера."), "bad");
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 } }, audio: false });
  } catch {
    return say(t("Нет доступа к камере. Разрешите её в настройках браузера."), "bad");
  }
  const v = $("#vid");
  v.srcObject = stream;
  try { await v.play(); } catch {}
  detector = null;
  if ("BarcodeDetector" in window) {
    try { detector = new BarcodeDetector({ formats: ["ean_13", "ean_8", "upc_a", "upc_e", "code_128"] }); } catch { detector = null; }
  }
  st.cam = true;
  $("#cam").classList.add("on");
  $("#camBtn").classList.add("on");
  tick();
}
function stopCam() {
  clearTimeout(timer);
  stream?.getTracks().forEach((tr) => tr.stop());
  stream = null; st.cam = false;
  $("#cam")?.classList.remove("on");
  $("#camBtn")?.classList.remove("on");
}
async function tick() {
  if (!st.cam) return;
  const v = $("#vid");
  try {
    if (v.readyState >= 2 && v.videoWidth) {
      let code = "";
      if (detector) {
        const r = await detector.detect(v);
        if (r.length) code = r[0].rawValue;
      } else {
        const w = Math.min(960, v.videoWidth), h = Math.round((v.videoHeight * w) / v.videoWidth);
        canvas = canvas || document.createElement("canvas");
        canvas.width = w; canvas.height = h;
        const cx = canvas.getContext("2d", { willReadFrequently: true });
        cx.drawImage(v, 0, 0, w, h);
        const px = cx.getImageData(0, 0, w, h).data;
        const gray = new Uint8Array(w * h);
        for (let i = 0, j = 0; i < gray.length; i++, j += 4) gray[i] = (px[j] * 77 + px[j + 1] * 150 + px[j + 2] * 29) >> 8;
        code = decodeImage(gray, w, h) || "";
      }
      if (code) onCode(code, true);
    }
  } catch {}
  timer = setTimeout(tick, detector ? 120 : 180);
}

// ---- send
async function send() {
  const counts = {};
  for (const [id, q] of Object.entries(st.counts)) if (Number.isFinite(Number(q))) counts[id] = Math.max(0, Math.floor(Number(q)));
  if (!Object.keys(counts).length) return say(t("Пока ничего не посчитано"), "bad");
  st.sending = true; drawBar();
  try {
    const dev = (navigator.userAgentData?.platform || navigator.platform || "phone").slice(0, 30);
    await api("/m/inventory", { method: "POST", body: JSON.stringify({ counts, device: dev }) });
    st.dirty = false;
    say(t("Отправлено на компьютер: {n} поз. Откройте «Товары → Инвентаризация» и нажмите «Загрузить с телефона».", { n: Object.keys(counts).length }), "ok");
  } catch (e) {
    say(e instanceof TypeError ? t("Нет связи с кассой: компьютер выключен или телефон не в Wi-Fi магазина.") : e.message, "bad");
  }
  st.sending = false; drawBar();
}

// ---- drawing
function shown() {
  const q = norm(st.q.trim());
  let list = st.products;
  if (q) list = list.filter((p) => q.split(/\s+/).every((w) => norm(`${p.name} ${p.barcode || ""} ${p.sku || ""}`).includes(w)));
  else list = list.filter((p) => st.counts[p.id] !== undefined).concat(list.filter((p) => st.counts[p.id] === undefined).slice(0, 40));
  return list.slice(0, 80);
}
function drawList() {
  const el = $("#list");
  if (!el) return;
  const n = Object.keys(st.counts).length;
  const sum = $("#sum");
  if (sum) sum.textContent = st.loaded ? `${t("Посчитано")}: ${n} ${t("из")} ${st.products.length}` : "";
  el.innerHTML = shown().map((p) => {
    const c = st.counts[p.id];
    return `<div class="item ${st.hit === p.id ? "hit" : ""}" id="it_${esc(p.id)}"><div class="nm"><b>${esc(p.name)}</b><span>${esc(p.barcode || p.sku || "")}</span></div><button data-d="-1" data-id="${esc(p.id)}" aria-label="−1">−</button><input inputmode="numeric" pattern="[0-9]*" data-id="${esc(p.id)}" value="${c === undefined ? "" : c}" placeholder="—"><button data-d="1" data-id="${esc(p.id)}" aria-label="+1">+</button></div>`;
  }).join("") || (st.loaded ? `<div class="sum">${esc(t("Ничего не найдено"))}</div>` : "");
  drawBar();
}
function drawBar() {
  const b = $("#send");
  if (b) { b.disabled = st.sending || !Object.keys(st.counts).length; b.textContent = st.sending ? "…" : "✔ " + t("Отправить на компьютер"); }
}

function shell() {
  document.documentElement.lang = getLang();
  $("#app").innerHTML = `<header><div class="top"><h1>${esc(t("Инвентаризация"))}${st.store ? ` · ${esc(st.store)}` : ""}</h1>${["ru", "az", "en"].map((l) => `<button data-lang="${l}" class="${l === getLang() ? "on" : ""}" style="padding:4px 8px;min-height:36px">${l.toUpperCase()}</button>`).join("")}</div>
<div class="row"><input id="scan" placeholder="▣ ${esc(t("Штрихкод (сканер или вручную)"))}" inputmode="text" autocomplete="off"><button id="camBtn" type="button">📷</button></div>
<div id="cam"><video id="vid" playsinline muted></video><i></i></div>
<div class="row"><input id="q" placeholder="${esc(t("Фильтр по названию…"))}" autocomplete="off"></div>
<div id="msg" class="msg" hidden></div><div class="sum" id="sum"></div></header>
<div id="list"></div>
<div class="bar"><button id="reset" type="button">${esc(t("Сбросить"))}</button><button id="send" class="primary" type="button">✔ ${esc(t("Отправить на компьютер"))}</button></div>`;
  if (st.msg) say(st.msg, st.kind);
  drawList();
}

document.addEventListener("click", async (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  if (b.dataset.lang) { setLang(b.dataset.lang); const was = st.cam; stopCam(); shell(); if (was) startCam(); }
  else if (b.dataset.d) { bump(b.dataset.id, Number(b.dataset.d)); st.hit = ""; drawList(); }
  else if (b.id === "camBtn") { st.cam ? stopCam() : await startCam(); }
  else if (b.id === "send") send();
  else if (b.id === "reset") {
    if (confirm(t("Сбросить все введённые количества?"))) { st.counts = {}; st.dirty = false; saveDraft(); st.hit = ""; drawList(); }
  }
});
document.addEventListener("input", (e) => {
  const el = e.target;
  if (el.id === "q") { st.q = el.value; drawList(); }
  else if (el.dataset?.id && el.tagName === "INPUT") {
    const v = el.value.replace(/\D/g, "").slice(0, 7);
    el.value = v;
    if (v === "") delete st.counts[el.dataset.id]; else st.counts[el.dataset.id] = Number(v);
    st.dirty = true; saveDraft();
    const n = Object.keys(st.counts).length, sum = $("#sum");
    if (sum) sum.textContent = `${t("Посчитано")}: ${n} ${t("из")} ${st.products.length}`;
    drawBar();
  }
});
document.addEventListener("keydown", (e) => {
  if (e.target.id === "scan" && e.key === "Enter") {
    e.preventDefault();
    const v = e.target.value.trim();
    e.target.value = "";
    if (v) onCode(v, false);
  }
});
window.addEventListener("beforeunload", (e) => { if (st.dirty) { e.preventDefault(); e.returnValue = ""; } });
document.addEventListener("visibilitychange", () => { if (document.hidden && st.cam) stopCam(); });

readToken();
shell();
load();
