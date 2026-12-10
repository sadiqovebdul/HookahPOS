// Settings panels for: backup copy to a second folder, reports on the phone, program update.
import { esc, download } from "../util.js";
import { db, touchSettings } from "../store.js";
import { t, fmtDateTime } from "../i18n.js";
import { toast, on, confirmBox } from "../ui.js";
import { requireAdmin, audit } from "../auth.js";
import { qrSvg } from "../qr.js";
import * as license from "../license.js";
import * as updates from "../updates.js";
import { iconSend, iconChat } from "../icons.js";
import * as appwin from "../appwindow.js";
import { receiptHtml, receiptCss, sampleSale, printHtml } from "../print.js";
import { loadImage, monoCanvas } from "../logo.js";

const J = { "Content-Type": "application/json" };
const post = (url, body = {}) => fetch(url, { method: "POST", headers: J, body: JSON.stringify(body) }).then((r) => r.json().catch(() => ({})).then((j) => ({ ok: r.ok, status: r.status, ...j })));

let extra = null; // {dir,lastOk,lastFile,lastError}
let mobile = null; // {enabled,urls,token,error}
let upd = { state: "idle", msg: "" }; // idle | checking | none | newer | error | busy
let current = "";
let rb = { state: "idle", versions: [], msg: "", min: "" }; // rollback list: idle | loading | list | error
let tg = { tokenSet: false, chat: "", configured: false }; // Telegram report settings (the token itself never comes back)
let supportRep = null; // support report: {busy} | {error} | {text}
let sysCheck = null; // result of "Проверка системы": {busy} | {error} | {checks}
let tgChats = []; // chats found for the bot
let wa = { tokenSet: false, phoneId: "", to: "", template: "", lang: "ru", configured: false }; // WhatsApp Business API settings (the token never comes back)

export function extraHtml() {
  return `<section class="panel pad" id="xLicense" style="grid-column:1/-1"></section><section class="panel pad" id="xTelegram" style="grid-column:1/-1"></section><section class="panel pad" id="xWhatsapp" style="grid-column:1/-1"></section><section class="panel pad" id="xPrint" style="grid-column:1/-1"></section><section class="panel pad" id="xDaily" style="grid-column:1/-1"></section><section class="panel pad" id="xCheck" style="grid-column:1/-1"></section><section class="panel pad" id="xWindow" style="grid-column:1/-1"></section><section class="panel pad" id="xBackup"></section><section class="panel pad" id="xMobile"></section><section class="panel pad" id="xUpdate" style="grid-column:1/-1"></section>`;
}

function backupPanel() {
  const e = extra || {};
  const status = !e.dir ? `<div class="muted" style="font-size:12px">${esc(t("Не настроено. Пока копии лежат только на этом компьютере."))}</div>`
    : e.lastError ? `<div class="notice warn" style="margin-top:8px">⚠ ${esc(t("Копия в папку не создана"))}: ${esc(e.lastError)}<div class="muted" style="font-size:12px">${esc(t("Проверьте, что флешка вставлена или папка доступна."))}</div></div>`
    : e.lastOk ? `<div class="notice good" style="margin-top:8px">✓ ${esc(t("Последняя копия в папку"))}: ${esc(fmtDateTime(e.lastOk))}</div>`
    : `<div class="muted" style="font-size:12px">${esc(t("Ждём первую копию…"))}</div>`;
  return `<h3 style="margin-top:0">${esc(t("Копия в другую папку (флешка, облако)"))}</h3><p class="muted" style="margin-top:0">${esc(t("Каждая автоматическая копия базы дублируется в эту папку. Хранятся 30 последних. Подойдёт флешка, папка OneDrive / Google Drive / Dropbox или сетевой диск."))}</p>
<div class="field"><label for="xDir">${esc(t("Полный путь к папке"))}</label><input id="xDir" value="${esc(e.dir || "")}" placeholder="D:\\HookahPOS_Backups" autocomplete="off" spellcheck="false"></div>
<div class="actions" style="margin-top:8px"><button class="primary" data-x="dir-save">${esc(t("Сохранить и проверить"))}</button>${e.dir ? `<button data-x="dir-off">${esc(t("Отключить"))}</button>` : ""}</div>${status}`;
}

function invBlock(m) {
  const sec = m.secureUrls || [];
  const url = sec[0];
  const plain = (m.urls || [])[0];
  const head = `<div style="margin-top:14px;padding-top:12px;border-top:1px solid var(--line)"><b>${esc(t("Инвентаризация с телефона"))}</b>`;
  if (!url) return `${head}${m.secureError ? `<div class="notice warn" style="margin-top:8px">⚠ ${esc(t("Защищённый порт для камеры не запустился"))}: ${esc(m.secureError)}. ${esc(t("Сканер штрихкодов (Bluetooth) работает и по обычной ссылке."))}</div>` : ""}</div>`;
  return `${head}<div style="display:flex;gap:16px;flex-wrap:wrap;align-items:center;margin-top:8px"><div style="background:#fff;padding:4px;border-radius:10px;line-height:0">${qrSvg(url, 140)}</div><div style="flex:1;min-width:200px"><div class="muted" style="font-size:12px">${esc(t("Считайте товар камерой телефона: сканируйте штрихкоды, подсчёт отправится на компьютер, а вы проверите и примените его во вкладке «Инвентаризация»."))}</div><div class="mono" style="word-break:break-all;margin:6px 0;user-select:all">${esc(url)}</div><div class="muted" style="font-size:11.5px">${esc(t("Браузер предупредит, что сертификат не доверенный (он создан самой программой): нажмите «Дополнительно» → «Всё равно перейти». Это нужно для доступа к камере."))}${plain ? ` ${esc(t("Со сканером штрихкодов без камеры подойдёт и обычная ссылка с /inv:"))} <span class="mono" style="user-select:all">${esc(plain.replace("/#", "/inv#"))}</span>` : ""}</div><div class="actions" style="margin-top:8px"><button class="small" data-x="m-copy-inv">${esc(t("Копировать ссылку"))}</button></div></div></div></div>`;
}

function mobilePanel() {
  const m = mobile || {};
  let body = "";
  if (m.enabled) {
    const urls = m.urls || [];
    const url = urls[0] || "";
    body = m.error ? `<div class="notice warn" style="margin-top:8px">⚠ ${esc(t("Не удалось включить"))}: ${esc(m.error)}</div>`
      : !url ? `<div class="notice warn" style="margin-top:8px">${esc(t("Не найден адрес компьютера в сети. Подключите компьютер к Wi-Fi магазина."))}</div>`
      : `<div style="display:flex;gap:16px;flex-wrap:wrap;align-items:center;margin-top:10px"><div style="background:#fff;padding:4px;border-radius:10px;line-height:0">${qrSvg(url, 168)}</div><div style="flex:1;min-width:200px"><div class="muted" style="font-size:12px">${esc(t("Наведите камеру телефона на QR-код или откройте ссылку:"))}</div><div class="mono" style="word-break:break-all;margin:6px 0;user-select:all">${esc(url)}</div>${urls.length > 1 ? `<div class="muted" style="font-size:11.5px">${esc(t("Другие адреса:"))} ${urls.slice(1).map(esc).join(" · ")}</div>` : ""}<div class="actions" style="margin-top:8px"><button class="small" data-x="m-copy">${esc(t("Копировать ссылку"))}</button><button class="small danger" data-x="m-regen">${esc(t("Новая ссылка"))}</button></div></div></div>
<ul class="muted" style="font-size:12px;margin:10px 0 0;padding-left:18px"><li>${esc(t("Телефон должен быть в той же Wi-Fi сети, что и компьютер с кассой, а касса — запущена."))}</li><li>${esc(t("Если Windows спросит про брандмауэр — выберите «Разрешить доступ» для частной сети."))}</li><li>${esc(t("Ссылка — это ключ: не отправляйте её посторонним. «Новая ссылка» отключает старую. С телефона данные магазина изменить нельзя: инвентаризация лишь отправляет подсчёт, а применяете его вы на компьютере."))}</li></ul>${invBlock(m)}`;
  }
  return `<h3 style="margin-top:0">${esc(t("Отчёты на телефоне"))}</h3><p class="muted" style="margin-top:0">${esc(t("Смотрите выручку, прибыль, смену, долги и остатки с телефона, пока вы в магазине (в Wi-Fi магазина)."))}</p>
<div class="checkrow"><input type="checkbox" id="xMob" ${m.enabled ? "checked" : ""}><label for="xMob">${esc(t("Включить доступ с телефона"))}</label></div>${body}`;
}

function updatePanel() {
  const state = upd.state;
  const online = state === "newer" ? `<div class="notice good" style="margin-top:8px">⬆ ${esc(t("Доступна новая версия"))}: <b>${esc(upd.latest)}</b>${upd.notes ? `<div class="muted" style="font-size:12px;white-space:pre-wrap;margin-top:4px">${esc(upd.notes.slice(0, 600))}</div>` : ""}<div class="actions" style="margin-top:8px"><button class="primary" data-x="upd-install">${esc(t("Скачать и установить"))}</button></div></div>`
    : state === "none" ? `<div class="notice good" style="margin-top:8px">✓ ${esc(t("Установлена последняя версия"))}</div>`
    : state === "error" ? `<div class="notice warn" style="margin-top:8px">${esc(upd.msg)}<div class="muted" style="font-size:12px">${esc(t("Если проверка через интернет недоступна, обновите из файла (ниже)."))}</div></div>`
    : state === "checking" ? `<div class="muted" style="margin-top:8px">…</div>` : "";
  return `<h3 style="margin-top:0">${esc(t("Обновление программы"))} <span class="muted" style="font-weight:400;font-size:13px">· ${esc(t("Версия"))} ${esc(current)}</span></h3>
<div class="grid cols2"><div><div class="muted" style="font-size:12.5px">${esc(t("Из интернета (GitHub). Перед обновлением программа сама делает резервную копию."))}</div><div class="actions" style="margin-top:8px"><button data-x="upd-check">⟳ ${esc(t("Проверить обновления"))}</button></div>${online}</div>
<div><div class="muted" style="font-size:12.5px">${esc(t("Из файла: выберите скачанный установщик HookahPOS_Setup_…_x64.exe или zip из GitHub (Actions → Artifacts)."))}</div><div class="actions" style="margin-top:8px"><button data-x="upd-file" ${state === "busy" ? "disabled" : ""}>📂 ${esc(t("Обновить из файла…"))}</button><input type="file" id="xUpdFile" accept=".exe,.zip" class="hidden"></div><div class="muted" style="font-size:12px;margin-top:6px">${esc(t("Данные магазина не затрагиваются. Программа закроется и запустится заново."))}</div></div></div>
<div class="checkrow" style="margin-top:12px"><input type="checkbox" id="xUpdAuto" ${updates.enabled() ? "checked" : ""}><label for="xUpdAuto">${esc(t("Сообщать о новой версии на главном экране"))}</label></div>
${rollbackPanel()}`;
}

function rollbackPanel() {
  const list = rb.state === "list"
    ? (rb.versions.length
      ? `<div class="tablewrap" style="margin-top:8px"><table><tbody>${rb.versions.map((v) => `<tr><td><b>${esc(v.version)}</b></td><td class="muted" style="font-size:12px;white-space:pre-wrap">${esc((v.notes || "").split("\n")[0].slice(0, 160))}</td><td style="text-align:right"><button class="small" data-x="rb-go" data-v="${esc(v.version)}">↩ ${esc(t("Вернуться на эту версию"))}</button></td></tr>`).join("")}</tbody></table></div>`
      : `<div class="muted" style="margin-top:8px">${esc(t("Более ранних версий для отката нет (доступны версии от {m} и старее текущей).", { m: rb.min || "1.5.0" }))}</div>`)
    : rb.state === "error" ? `<div class="notice warn" style="margin-top:8px">${esc(rb.msg)}<div class="muted" style="font-size:12px">${esc(t("Если интернета нет, откатитесь из файла старого установщика."))}</div></div>`
    : rb.state === "loading" ? `<div class="muted" style="margin-top:8px">…</div>` : "";
  return `<div style="border-top:1px solid var(--line);margin-top:14px;padding-top:12px"><h3 style="margin:0 0 4px;font-size:15px">↩ ${esc(t("Откат версии"))}</h3>
<div class="muted" style="font-size:12.5px">${esc(t("Если новая версия работает не так, как нужно, можно вернуться на прежнюю. Перед откатом программа делает резервную копию базы. Возможности новой версии, которых нет в старой (например, наборы и расходы), в старой версии работать не будут, но данные сохранятся."))}</div>
<div class="actions" style="margin-top:8px"><button data-x="rb-list">${esc(t("Показать версии для отката"))}</button><button data-x="rb-file">📂 ${esc(t("Откат из файла…"))}</button><input type="file" id="xRbFile" accept=".exe,.zip" class="hidden"></div>${list}</div>`;
}

function telegramPanel() {
  const found = tgChats.length ? `<div style="margin-top:6px">${tgChats.map((c) => `<button type="button" class="small" data-x="tg-pick" data-id="${c.id}" style="margin:0 6px 6px 0">${esc(c.name || "?")} · <span class="mono">${c.id}</span></button>`).join("")}</div>` : "";
  return `<h3 style="margin-top:0">${iconSend(18)} ${esc(t("Отчёт в Telegram"))}</h3><p class="muted" style="margin-top:0">${esc(t("Когда закрывается смена, вам в Telegram приходит отчёт: выручка, прибыль, расхождение в кассе, что заканчивается. Нужен интернет на компьютере с кассой."))}</p>
<ol class="muted" style="font-size:12.5px;margin:0 0 10px;padding-left:18px"><li>${esc(t("В Telegram найдите @BotFather, отправьте ему /newbot, придумайте имя бота — он пришлёт токен (длинный код). Скопируйте его."))}</li><li>${esc(t("Откройте своего нового бота и нажмите Start (или добавьте бота в группу и напишите там что-нибудь)."))}</li><li>${esc(t("Вставьте токен ниже, нажмите «Найти мой Chat ID» и выберите свой чат. Затем «Сохранить» и «Отправить тест»."))}</li></ol>
<div class="grid cols2"><div class="field"><label for="xTgToken">${esc(t("Токен бота"))}</label><input id="xTgToken" type="password" autocomplete="off" spellcheck="false" placeholder="${tg.tokenSet ? "•••••••• " + esc(t("сохранён (оставьте пустым, чтобы не менять)")) : "123456789:AAE…"}"></div>
<div class="field"><label for="xTgChat">Chat ID</label><input id="xTgChat" value="${esc(tg.chat || "")}" autocomplete="off" spellcheck="false" placeholder="123456789">${found}</div></div>
<div class="checkrow" style="margin:8px 0"><input type="checkbox" id="xTgAuto" ${db.settings.telegramAuto === false ? "" : "checked"}><label for="xTgAuto">${esc(t("Отправлять отчёт автоматически при закрытии смены"))}</label></div>
<div class="actions"><button data-x="tg-detect">${esc(t("Найти мой Chat ID"))}</button><button class="primary" data-x="tg-save">${esc(t("Сохранить"))}</button><button data-x="tg-test" ${tg.configured ? "" : "disabled"}>${esc(t("Отправить тест"))}</button>${tg.tokenSet ? `<button data-x="tg-off">${esc(t("Отключить"))}</button>` : ""}</div>
<div class="muted" style="font-size:12px;margin-top:8px">${tg.configured ? "✓ " + esc(t("Настроено")) : esc(t("Не настроено"))}. ${esc(t("Токен хранится только на этом компьютере и никуда, кроме Telegram, не отправляется. Любой, у кого есть токен, может писать от имени бота — не показывайте его другим."))}</div>`;
}

function whatsappPanel() {
  const L = (id, label, val, ph, type = "text") => `<div class="field"><label for="${id}">${esc(label)}</label><input id="${id}" type="${type}" value="${esc(val || "")}" autocomplete="off" spellcheck="false" placeholder="${esc(ph)}"></div>`;
  return `<h3 style="margin-top:0">${iconChat(18)} ${esc(t("Отчёт в WhatsApp (автоматически)"))}</h3><p class="muted" style="margin-top:0">${esc(t("Автоматическая отправка в WhatsApp возможна только через официальный WhatsApp Business (Meta). Нужен бесплатный аккаунт разработчика Meta. Meta берёт небольшую плату за доставленные шаблонные сообщения (цена зависит от страны). Без этой настройки кнопка «WhatsApp» просто открывает готовое сообщение, которое вы отправляете сами."))}</p>
<ol class="muted" style="font-size:12.5px;margin:0 0 10px;padding-left:18px"><li>${esc(t("Откройте developers.facebook.com → «Мои приложения» → «Создать приложение» (тип «Бизнес») → добавьте продукт WhatsApp."))}</li><li>${esc(t("WhatsApp → «Настройка API»: скопируйте Phone number ID, добавьте свой номер как получателя и подтвердите его кодом."))}</li><li>${esc(t("Токен: временный токен живёт 24 часа. Для постоянного: Business Settings → Пользователи системы → создайте пользователя, назначьте ему приложение и выдайте токен с правом whatsapp_business_messaging."))}</li><li>${esc(t("Шаблон: WhatsApp → «Шаблоны сообщений» → создайте шаблон категории «Utility», имя shift_report, язык русский, текст «Отчёт смены: {{1}}». Дождитесь одобрения Meta."))}</li><li>${esc(t("Вставьте данные ниже, нажмите «Сохранить» и «Отправить тест»."))}</li></ol>
<div class="grid cols2">${L("xWaToken", t("Токен доступа"), "", wa.tokenSet ? t("сохранён (введите новый, чтобы заменить)") : "EAAG…", "password")}${L("xWaPhone", "Phone number ID", wa.phoneId, "1234567890123456")}
${L("xWaTo", t("Ваш номер для отчётов"), wa.to, "+994501234567")}<div class="grid cols2" style="gap:8px">${L("xWaTpl", t("Имя шаблона"), wa.template, "shift_report")}${L("xWaLang", t("Язык шаблона"), wa.lang, "ru")}</div></div>
<div class="checkrow" style="margin:8px 0"><input type="checkbox" id="xWaAuto" ${db.settings.whatsappAuto === false ? "" : "checked"}><label for="xWaAuto">${esc(t("Отправлять отчёт автоматически при закрытии смены"))}</label></div>
<div class="actions"><button class="primary" data-x="wa-save">${esc(t("Сохранить"))}</button><button data-x="wa-test" ${wa.configured ? "" : "disabled"}>${esc(t("Отправить тест"))}</button>${wa.tokenSet || wa.phoneId || wa.to ? `<button data-x="wa-off">${esc(t("Отключить"))}</button>` : ""}</div>
<div class="muted" style="font-size:12px;margin-top:8px">${wa.configured ? "✓ " + esc(t("Настроено")) : esc(t("Не настроено"))}. ${esc(t("Если сообщение обычным текстом не проходит (прошло больше 24 часов с вашего последнего сообщения номеру бизнеса), отчёт уходит через шаблон. Токен хранится только на этом компьютере."))}</div>`;
}

function drawLogoDraft() {
  const cv = document.getElementById("xLogoCv");
  if (!cv || !logoDraft) return;
  const m = monoCanvas(logoDraft.img, logoDraft.threshold);
  cv.width = m.width; cv.height = m.height;
  cv.getContext("2d").drawImage(m, 0, 0);
}
let logoDraft = null; // {img, threshold} while a new logo is being adjusted
function printPanel() {
  const s = db.settings;
  const w = Number(s.paperWidth) || 80;
  const sel = (id, label, cur, opts) => `<div class="field"><label for="${id}">${esc(label)}</label><select id="${id}">${opts.map(([v, l]) => `<option value="${v}" ${cur === v ? "selected" : ""}>${esc(l)}</option>`).join("")}</select></div>`;
  const preview = `<iframe id="xPrevFrame" title="${esc(t("Предпросмотр чека"))}" style="width:${Math.round(w * 3.8)}px;height:430px;border:1px solid var(--line,#ccc);border-radius:8px;background:#fff" srcdoc="${esc(`<!doctype html><meta charset=utf-8><style>${receiptCss(w)}body{margin:8px auto}</style>${receiptHtml(sampleSale())}`)}"></iframe>`;
  const draft = logoDraft ? `<div style="margin:8px 0"><canvas id="xLogoCv" style="border:1px solid var(--line,#ccc);max-width:100%;background:#fff"></canvas><div class="field" style="max-width:320px"><label>${esc(t("Порог чёрного"))}: <b id="xThrV">${logoDraft.threshold}</b></label><input type="range" id="xThr" min="40" max="230" value="${logoDraft.threshold}"></div><div class="actions"><button class="primary" data-x="logo-save">${esc(t("Сохранить логотип"))}</button><button data-x="logo-cancel">${esc(t("Отмена"))}</button></div></div>` : "";
  return `<h3 style="margin-top:0">🧾 ${esc(t("Печать чека"))}</h3>
<div style="display:flex;gap:24px;flex-wrap:wrap;align-items:flex-start"><div style="flex:1;min-width:280px">
<div class="grid">${sel("xDens", t("Плотность печати"), s.receiptDensity || "bold", [["normal", t("Обычная")], ["bold", t("Жирная")], ["extra", t("Очень жирная")]])}${sel("xFont", t("Размер шрифта"), s.receiptFont || "m", [["s", t("Мелкий")], ["m", t("Обычный")], ["l", t("Крупный")]])}</div>
<div style="margin:12px 0 4px"><b>${esc(t("Логотип"))}</b> <span class="muted">${esc(t("печатается вверху чека чёрно-белым"))}</span></div>
${s.receiptLogo && !logoDraft ? `<div style="margin:6px 0"><img src="${esc(s.receiptLogo)}" alt="" style="max-width:220px;border:1px solid var(--line,#ccc);background:#fff;image-rendering:pixelated"></div>` : ""}
<div class="actions"><button data-x="logo-pick">${esc(s.receiptLogo ? t("Заменить логотип") : t("Загрузить логотип"))}</button>${s.receiptLogo ? `<button data-x="logo-del">${esc(t("Убрать"))}</button>` : ""}<input type="file" id="xLogoFile" accept="image/*" hidden></div>${draft}
<div style="margin:14px 0 4px"><b>QR</b> <span class="muted">${esc(t("например, ссылка на Instagram или отзывы"))}</span></div>
<div class="checkrow"><input type="checkbox" id="xQrOn" ${s.receiptQrOn ? "checked" : ""}><label for="xQrOn">${esc(t("Печатать QR-код внизу чека"))}</label></div>
<div class="grid"><div class="field"><label for="xQr">${esc(t("Ссылка или текст (до 200 символов)"))}</label><input id="xQr" maxlength="200" value="${esc(s.receiptQr || "")}" placeholder="https://instagram.com/…"></div><div class="field"><label for="xQrCap">${esc(t("Подпись под QR"))}</label><input id="xQrCap" maxlength="40" value="${esc(s.receiptQrCaption || "")}"></div></div>
<div class="actions" style="margin-top:12px"><button class="primary" data-x="print-test">🖨 ${esc(t("Тестовая печать"))}</button></div>
<p class="muted" style="font-size:12px">${esc(t("Предпросмотр на экране показывает расположение. Насколько тёмной получится печать, зависит от принтера: проверьте тестовой печатью и выберите плотность."))}</p></div>
<div>${preview}</div></div>`;
}

function dailyPanel() {
  const s = db.settings;
  return `<h3 style="margin-top:0">🌙 ${esc(t("Итог дня и напоминания"))}</h3><p class="muted" style="margin-top:0">${esc(t("Работает, пока программа открыта на компьютере. Сообщение уходит в Telegram и/или WhatsApp, если они настроены выше."))}</p>
<div class="checkrow" style="margin:8px 0"><input type="checkbox" id="xDayOn" ${s.dailySummaryOn ? "checked" : ""}><label for="xDayOn">${esc(t("Присылать итог дня в назначенное время (даже если смена не закрыта)"))}</label></div>
<div class="field" style="max-width:200px"><label for="xDayTime">${esc(t("Время отправки"))}</label><input id="xDayTime" type="time" value="${esc(s.dailySummaryTime || "22:00")}"></div>
<div class="checkrow" style="margin:8px 0"><input type="checkbox" id="xLongOn" ${s.longShiftRemind === false ? "" : "checked"}><label for="xLongOn">${esc(t("Напомнить, если смена открыта больше 16 часов"))}</label></div>`;
}

const CHECK_LABEL = () => ({
  disk: t("Свободное место на диске"), write: t("Запись в папку с данными"), db: t("Целостность базы данных"), license: t("Лицензия"),
  backupdir: t("Копия в дополнительную папку"), github: t("Связь с GitHub (обновления)"), telegram: t("Telegram"), whatsapp: t("WhatsApp"),
});
function checkDetail(c) {
  if (c.id === "license") {
    const [k, v] = String(c.detail || "").split(":");
    if (k === "trial") return t("пробный период, осталось дней: {n}", { n: v });
    if (k === "days") return t("осталось дней: {n}", { n: v });
    if (k === "unlimited") return t("бессрочная");
  }
  return c.detail || "";
}
function clientFacts() {
  const mq = (q) => { try { return matchMedia(q).matches; } catch { return false; } };
  let ls = false;
  try { localStorage.setItem("hp_t", "1"); localStorage.removeItem("hp_t"); ls = true; } catch {}
  const wco = navigator.windowControlsOverlay;
  return [
    "\n-- Окно программы (браузер) --",
    `Браузер: ${navigator.userAgent}`,
    `Язык интерфейса: ${document.documentElement.lang}; язык браузера: ${navigator.language}; часовой пояс: ${Intl.DateTimeFormat().resolvedOptions().timeZone}`,
    `Экран: ${screen.width}x${screen.height}, окно ${innerWidth}x${innerHeight}, масштаб ${devicePixelRatio}`,
    `Режим окна: standalone=${mq("(display-mode: standalone)")}, window-controls-overlay=${mq("(display-mode: window-controls-overlay)")}, minimal-ui=${mq("(display-mode: minimal-ui)")}, объединённая планка=${appwin.isMerged()}`,
    `windowControlsOverlay: ${wco ? `есть, видна=${wco.visible}` : "нет"}`,
    `Онлайн: ${navigator.onLine}; защищённый контекст: ${isSecureContext}; хранилище браузера: ${ls}; служебный скрипт: ${navigator.serviceWorker?.controller ? "работает" : "нет"}`,
    `Данные в памяти: товаров ${db.products.length}, продаж ${db.sales.length}, клиентов ${db.customers.length}`,
  ].join("\n");
}

function supportBlock() {
  if (!supportRep) return "";
  if (supportRep.busy) return "";
  if (supportRep.error) return `<div class="notice bad" style="margin-top:10px">${esc(supportRep.error)}</div>`;
  return `<div style="margin-top:12px"><p class="muted" style="margin:0 0 6px">${esc(t("Отчёт не содержит продаж, клиентов и паролей. Скопируйте его и отправьте в поддержку."))}</p><textarea id="xSupportText" readonly rows="12" style="width:100%;font:12px/1.35 ui-monospace,Consolas,monospace;white-space:pre">${esc(supportRep.text)}</textarea><div class="actions" style="margin-top:8px"><button class="primary" data-x="support-copy">${esc(t("Копировать"))}</button><button data-x="support-save">${esc(t("Сохранить в файл"))}</button><a style="align-self:center;padding:0 6px" href="https://wa.me/994553292530" target="_blank" rel="noopener noreferrer">WhatsApp ${esc(t("поддержки"))}</a></div></div>`;
}

function checkPanel() {
  const body = !sysCheck || sysCheck.busy ? "" : sysCheck.error
    ? `<div class="notice bad">${esc(sysCheck.error)}</div>`
    : `<div class="tablewrap"><table><tbody>${sysCheck.checks.map((c) => `<tr><td style="width:26px">${{ ok: "✅", warn: "⚠️", bad: "❌", skip: "➖" }[c.status] || ""}</td><td>${esc(CHECK_LABEL()[c.id] || c.id)}</td><td class="muted">${c.status === "skip" ? esc(t("не настроено")) : esc(checkDetail(c))}</td></tr>`).join("")}</tbody></table></div>`;
  return `<h3 style="margin-top:0">🩺 ${esc(t("Проверка системы"))}</h3><p class="muted" style="margin-top:0">${esc(t("Проверяет диск, запись данных, базу, лицензию и связь с интернет-сервисами. Пригодится перед звонком в поддержку."))}</p><div class="actions"><button class="primary" data-x="syscheck" ${sysCheck?.busy ? "disabled" : ""}>${esc(sysCheck?.busy ? t("Проверяю…") : t("Проверить"))}</button><button data-x="support" ${supportRep?.busy ? "disabled" : ""}>${esc(supportRep?.busy ? t("Собираю…") : t("Отчёт для поддержки"))}</button></div>${body}${supportBlock()}`;
}

function windowPanel() {
  const merged = appwin.isMerged();
  return `<h3 style="margin-top:0">🖥 ${esc(t("Окно программы"))}</h3>${merged
    ? `<div class="notice good">✓ ${esc(t("Верхняя планка объединена с программой: рамки Windows сверху нет."))}</div>`
    : `<p class="muted" style="margin-top:0">${esc(t("Сверху над программой видна отдельная рамка окна Windows (её цвет задаёт Windows). Чтобы верхняя планка была одной целой с кассой, один раз установите кассу как приложение Edge."))}</p><div class="actions"><button class="primary" data-x="win-install">${esc(t("Сделать верхнюю планку целой"))}</button></div><div class="muted" style="font-size:12px;margin-top:8px">${esc(t("Откроется обычное окно Edge: нажмите значок «Установить приложение» справа в адресной строке и подтвердите. После этого закройте старое окно кассы и запустите кассу ярлыком снова."))}</div>`}`;
}

function paint() {
  const set = (id, html) => { const el = document.getElementById(id); if (el) el.innerHTML = html; };
  set("xLicense", license.panelHtml());
  set("xTelegram", telegramPanel());
  set("xWhatsapp", whatsappPanel());
  set("xPrint", printPanel());
  drawLogoDraft();
  set("xDaily", dailyPanel());
  set("xCheck", checkPanel());
  set("xWindow", windowPanel());
  set("xBackup", backupPanel());
  set("xMobile", mobilePanel());
  set("xUpdate", updatePanel());
}

export async function loadExtra() {
  try {
    const [i, m, g, w] = await Promise.all([fetch("/api/info").then((r) => r.json()), fetch("/api/mobile").then((r) => r.json()), fetch("/api/telegram", { cache: "no-store" }).then((r) => r.json()).catch(() => tg), fetch("/api/whatsapp", { cache: "no-store" }).then((r) => r.json()).catch(() => wa), license.fetchLic()]);
    tg = g;
    wa = w;
    extra = i.extra || {};
    mobile = m;
    current = i.version || "";
  } catch {}
  paint();
}

export function mountExtra(root) {
  on(root, "click", "[data-x]", async (el) => {
    const a = el.dataset.x;
    if (a === "lic-copy") {
      try { await navigator.clipboard.writeText(license.lic.machineId); toast(t("Код скопирован")); } catch { toast(t("Выделите код и скопируйте вручную"), "bad"); }
    } else if (a === "lic-go") {
      const res = await license.activate(document.getElementById("xLicKey").value);
      if (!res.ok) return toast(res.message, "bad");
      audit("license", res.license.unlimited ? "unlimited" : res.license.expires);
      license.refreshChip();
      toast(t("Лицензия активирована"));
      paint();
    } else if (a === "tg-detect") {
      const r = await post("/api/telegram/detect", { token: document.getElementById("xTgToken").value.trim() });
      if (!r.ok) return toast(r.error || t("Не удалось связаться с Telegram"), "bad");
      tgChats = r.chats || [];
      if (!tgChats.length) toast(t("Чатов пока нет. Откройте своего бота в Telegram, нажмите Start или напишите ему и повторите."), "bad");
      else if (tgChats.length === 1) { document.getElementById("xTgChat").value = tgChats[0].id; toast(t("Найден чат: {n}", { n: tgChats[0].name })); }
      const keep = { token: document.getElementById("xTgToken").value, chat: document.getElementById("xTgChat").value };
      paint();
      document.getElementById("xTgToken").value = keep.token;
      document.getElementById("xTgChat").value = keep.chat;
    } else if (a === "tg-pick") {
      document.getElementById("xTgChat").value = el.dataset.id;
    } else if (a === "tg-save") {
      if (!(await requireAdmin(t("настройка Telegram")))) return;
      const r = await post("/api/telegram", { token: document.getElementById("xTgToken").value.trim(), chat: document.getElementById("xTgChat").value.trim() });
      if (!r.ok) return toast(r.error || t("Не сохранено"), "bad");
      tg = r;
      audit("telegram_setup", r.configured ? "on" : "partial");
      toast(r.configured ? t("Сохранено. Нажмите «Отправить тест».") : t("Сохранено. Укажите ещё токен и Chat ID."));
      paint();
    } else if (a === "tg-test") {
      const r = await post("/api/telegram/send", { test: true });
      toast(r.ok ? t("Тестовое сообщение отправлено — проверьте Telegram") : t("Не отправлено") + ": " + (r.error || ""), r.ok ? "" : "bad");
    } else if (a === "tg-off") {
      if (!(await requireAdmin(t("настройка Telegram")))) return;
      tg = await post("/api/telegram", { clear: true });
      tgChats = [];
      audit("telegram_setup", "off");
      toast(t("Отключено"));
      paint();
    } else if (a === "wa-save") {
      if (!(await requireAdmin(t("настройка WhatsApp")))) return;
      const v = (id) => document.getElementById(id).value.trim();
      const r = await post("/api/whatsapp", { token: v("xWaToken"), phoneId: v("xWaPhone"), to: v("xWaTo"), template: v("xWaTpl"), lang: v("xWaLang") });
      if (!r.ok) return toast(r.error || t("Не сохранено"), "bad");
      wa = r;
      audit("whatsapp_setup", r.configured ? "on" : "partial");
      toast(r.configured ? t("Сохранено. Нажмите «Отправить тест».") : t("Сохранено. Укажите токен, Phone number ID и номер."));
      paint();
    } else if (a === "wa-test") {
      toast(t("Отправка…"));
      const r = await post("/api/whatsapp/send", { test: true });
      toast(r.ok ? t("Тестовое сообщение отправлено — проверьте WhatsApp") : t("Не отправлено") + ": " + (r.error || ""), r.ok ? "" : "bad");
    } else if (a === "wa-off") {
      if (!(await requireAdmin(t("настройка WhatsApp")))) return;
      wa = await post("/api/whatsapp", { clear: true });
      audit("whatsapp_setup", "off");
      toast(t("Отключено"));
      paint();
    } else if (a === "win-install") {
      const r = await appwin.install();
      if (r === "manual") {
        await post("/api/open-browser");
        await confirmBox(t("Открылось окно Edge с кассой. Справа в адресной строке нажмите значок «Установить приложение» (или меню ⋯ → Приложения → Установить этот сайт как приложение) и подтвердите. Затем закройте это старое окно кассы и запустите кассу ярлыком — верхняя планка станет одной целой."), { ok: t("Понятно"), cancel: t("Закрыть") });
      }
      paint();
    } else if (a === "dir-save" || a === "dir-off") {
      if (!(await requireAdmin(t("папка резервных копий")))) return;
      const dir = a === "dir-off" ? "" : document.getElementById("xDir").value.trim();
      if (a === "dir-save" && !dir) return toast(t("Укажите путь к папке"), "bad");
      const r = await post("/api/config/backup-dir", { dir });
      if (!r.ok) return toast(t("Папка недоступна") + ": " + (r.error || r.status), "bad");
      extra = r.extra;
      audit("backup_dir", dir || "off");
      toast(dir ? t("Готово: копия создана в папке") : t("Отключено"));
      paint();
    } else if (a === "m-copy") {
      try { await navigator.clipboard.writeText(mobile.urls[0]); toast(t("Ссылка скопирована")); } catch { toast(t("Выделите ссылку и скопируйте вручную"), "bad"); }
    } else if (a === "m-copy-inv") {
      try { await navigator.clipboard.writeText((mobile.secureUrls || [])[0] || ""); toast(t("Ссылка скопирована")); } catch { toast(t("Выделите ссылку и скопируйте вручную"), "bad"); }
    } else if (a === "m-regen") {
      if (!(await requireAdmin(t("новая ссылка для телефона")))) return;
      mobile = await post("/api/mobile", { enabled: true, regenerate: true });
      audit("mobile_link_regenerated");
      toast(t("Новая ссылка создана, старая больше не работает"));
      paint();
    } else if (a === "upd-check") {
      upd = { state: "checking" };
      paint();
      const r = await updates.check();
      current = r.current || current;
      upd = r.error ? { state: "error", msg: r.error } : r.newer ? { state: "newer", latest: r.latest, notes: r.notes } : { state: "none" };
      paint();
    } else if (a === "upd-install") {
      upd = { ...upd, state: "busy" };
      paint();
      const r = await updates.installLatest();
      if (!r.ok) { upd = r.cancelled ? { state: "newer", latest: updates.avail?.latest, notes: updates.avail?.notes } : { state: "error", msg: r.error || "?" }; paint(); }
    } else if (a === "rb-list") {
      rb = { ...rb, state: "loading" };
      paint();
      const r = await updates.post("/api/update/releases");
      rb = r.error || !r.ok ? { state: "error", versions: [], msg: r.error || String(r.status), min: "" } : { state: "list", versions: r.versions || [], msg: "", min: r.min };
      paint();
    } else if (a === "rb-go") {
      const v = el.dataset.v;
      if (!(await confirmBox(t("Вернуться на версию {v}? Программа закроется и запустится заново. Перед откатом будет сделана резервная копия базы.", { v }), { ok: t("Откатить"), danger: true }))) return;
      const r = await updates.rollbackTo(v);
      if (!r.ok && !r.cancelled) { rb = { ...rb, state: "error", msg: r.error || "?" }; paint(); }
    } else if (a === "rb-file") {
      if (!(await requireAdmin(t("откат версии")))) return;
      document.getElementById("xRbFile").click();
    } else if (a === "upd-file") {
      if (!(await requireAdmin(t("обновление программы")))) return;
      document.getElementById("xUpdFile").click();
    }
  });
  on(root, "click", "[data-x=syscheck]", async () => {
    sysCheck = { busy: true };
    paint();
    const r = await post("/api/selfcheck");
    sysCheck = r.ok && Array.isArray(r.checks) ? { checks: r.checks } : { error: t("Не удалось выполнить проверку") };
    paint();
  });
  on(root, "click", "[data-x=support]", async () => {
    supportRep = { busy: true };
    paint();
    try {
      const r = await fetch("/api/support-report", { cache: "no-store" });
      const b = await r.json();
      supportRep = r.ok && b.text ? { text: b.text + "\n" + clientFacts() } : { error: t("Не удалось собрать отчёт") };
    } catch { supportRep = { error: t("Не удалось собрать отчёт") }; }
    paint();
  });
  on(root, "click", "[data-x=support-copy]", async () => {
    try { await navigator.clipboard.writeText(supportRep.text); toast(t("Отчёт скопирован")); }
    catch { const ta = document.getElementById("xSupportText"); ta?.select(); toast(t("Выделено — нажмите Ctrl+C"), "bad"); }
  });
  on(root, "click", "[data-x=support-save]", () => download(`HookahPOS_отчёт_${new Date().toISOString().slice(0, 10)}.txt`, supportRep.text));
  const repaintPrint = () => { const a = document.activeElement?.id; const box = document.getElementById("xPrint"); if (box) box.innerHTML = printPanel(); drawLogoDraft(); if (a) document.getElementById(a)?.focus(); };
  on(root, "change", "#xDens", (el) => { db.settings.receiptDensity = el.value; touchSettings(); repaintPrint(); });
  on(root, "change", "#xFont", (el) => { db.settings.receiptFont = el.value; touchSettings(); repaintPrint(); });
  on(root, "change", "#xQrOn", (el) => { db.settings.receiptQrOn = el.checked; touchSettings(); repaintPrint(); });
  on(root, "change", "#xQr", (el) => { db.settings.receiptQr = el.value.trim(); touchSettings(); repaintPrint(); if (db.settings.receiptQr && !qrSvg(db.settings.receiptQr)) toast(t("Слишком длинный текст для QR-кода"), "bad"); });
  on(root, "change", "#xQrCap", (el) => { db.settings.receiptQrCaption = el.value.trim(); touchSettings(); repaintPrint(); });
  on(root, "click", "[data-x=logo-pick]", () => document.getElementById("xLogoFile")?.click());
  on(root, "change", "#xLogoFile", async (el) => {
    const f = el.files?.[0]; el.value = "";
    if (!f) return;
    try { logoDraft = { img: await loadImage(f), threshold: 150 }; } catch { return toast(t("Не удалось открыть картинку"), "bad"); }
    repaintPrint();
  });
  on(root, "input", "#xThr", (el) => { if (!logoDraft) return; logoDraft.threshold = Number(el.value); const v = document.getElementById("xThrV"); if (v) v.textContent = el.value; drawLogoDraft(); });
  on(root, "click", "[data-x=logo-save]", () => { if (!logoDraft) return; db.settings.receiptLogo = monoCanvas(logoDraft.img, logoDraft.threshold).toDataURL("image/png"); logoDraft = null; touchSettings(); audit("receipt_logo", ""); repaintPrint(); });
  on(root, "click", "[data-x=logo-cancel]", () => { logoDraft = null; repaintPrint(); });
  on(root, "click", "[data-x=logo-del]", () => { db.settings.receiptLogo = ""; touchSettings(); repaintPrint(); });
  on(root, "click", "[data-x=print-test]", () => { const w = Number(db.settings.paperWidth) || 80; printHtml(receiptHtml(sampleSale()), receiptCss(w), "Test receipt"); });
  on(root, "change", "#xDayOn", (el) => { db.settings.dailySummaryOn = el.checked; touchSettings(); });
  on(root, "change", "#xDayTime", (el) => { db.settings.dailySummaryTime = el.value || "22:00"; db.settings.dailySummaryLast = ""; touchSettings(); });
  on(root, "change", "#xLongOn", (el) => { db.settings.longShiftRemind = el.checked; touchSettings(); });
  on(root, "change", "#xTgAuto", (el) => { db.settings.telegramAuto = el.checked; touchSettings(); });
  on(root, "change", "#xWaAuto", (el) => { db.settings.whatsappAuto = el.checked; touchSettings(); });
  on(root, "change", "#xMob", async (el) => {
    if (!(await requireAdmin(t("доступ с телефона")))) { el.checked = !el.checked; return; }
    mobile = await post("/api/mobile", { enabled: el.checked });
    audit("mobile_access", el.checked ? "on" : "off");
    paint();
  });
  const upload = async (el, rollback) => {
    const f = el.files?.[0];
    el.value = "";
    if (!f) return;
    if (rollback && !(await confirmBox(t("Откатить программу на версию из файла {f}? Программа закроется и запустится заново. Перед откатом будет сделана резервная копия базы.", { f: f.name }), { ok: t("Откатить"), danger: true }))) return;
    toast(t("Проверяю файл…"));
    const r = await fetch("/api/update/upload?name=" + encodeURIComponent(f.name) + (rollback ? "&rollback=1" : ""), { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: f }).then((x) => x.json().catch(() => ({ ok: false, error: "?" })));
    if (!r.ok) {
      if (rollback) rb = { ...rb, state: "error", msg: r.error || "?" }; else upd = { state: "error", msg: r.error || "?" };
      return paint();
    }
    audit(rollback ? "rollback" : "update", r.version);
    updates.updateDone(r.version, rollback);
  };
  on(root, "change", "#xUpdFile", (el) => void upload(el, false));
  on(root, "change", "#xRbFile", (el) => void upload(el, true));
  on(root, "change", "#xUpdAuto", (el) => { db.settings.updateCheck = el.checked; touchSettings(); updates.refreshChip(); if (el.checked) void updates.autoCheck(); });
}
