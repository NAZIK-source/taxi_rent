// Размещение объявления через сайт (этап B2): пошаговая форма для телефона — фото, автомобиль, условия, телефон, предпросмотр, отправка на модерацию.
// Токены недоступны этому коду (HttpOnly-cookie); владелец определяется сервером из сессии. Любой текст вставляется через textContent (см. h()).
// Черновик: поля формы и порядок фото хранятся в localStorage (ключ привязан к аккаунту), сами фото — на сервере (24 часа) под тем же draft_id.
import { auth, authedGet, checkSession, onAuth, openLogin, refreshOnce } from './auth.js?v=098c95c755';
import { catalogSearch, getCatalogMakes, getCatalogModels, getMeta } from './api.js?v=b41041b152';
import { track } from './analytics.js?v=eda2c66e60';
import { botButton, h, initChrome, money, toast } from './ui.js?v=5f16326445';

initChrome();
const root = document.getElementById('place');
// Режим редактирования: /place/?edit=<id> — та же форма с данными существующего объявления, без шага телефона, сохранение в это же объявление (PATCH).
const EDIT_ID = (() => { const v = new URLSearchParams(location.search).get('edit'); return v && /^\d{1,12}$/.test(v) ? Number(v) : 0; })();
const STEPS = EDIT_ID ? [['photos', 'Фото'], ['car', 'Автомобиль'], ['terms', 'Условия'], ['preview', 'Проверка']]
  : [['photos', 'Фото'], ['car', 'Автомобиль'], ['terms', 'Условия'], ['phone', 'Телефон'], ['preview', 'Проверка']];
const TITLE = EDIT_ID ? 'Редактировать объявление' : 'Разместить авто';
const FIELD_STEP = { photo_ids: 'photos', make: 'car', model: 'car', year: 'car', city: 'car', gearbox: 'car', fuel: 'car',
  price_day: 'terms', price_week: 'terms', price_month: 'terms', deposit: 'terms', mileage_limit_km: 'terms', mileage_unlimited: 'terms', taxi_apps: 'terms', fleet_terms: 'terms', description: 'terms', contact_phone: 'phone' };
const MAX_BYTES = 10 * 1024 * 1024;
const DRAFT_TTL_MS = 7 * 24 * 3600 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const blank = () => ({ make: '', model: '', year: '', city: 'almaty', gearbox: '', fuel: '', price_day: '', price_week: '', price_month: '', deposit: '', mileage: '', mileage_km: '', taxi_apps: [],
  no_downpayment: false, buyout: false, delivery: false, fleet_terms: '', description: '' });
const S = { agree: false, gen: 0, step: 0, form: blank(), photos: [], info: null, meta: null, draft: '', phoneOk: '', sending: false, pumping: 0, done: null, saved: 0, errs: {} };

const uuid = () => {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16)); b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
  const x = [...b].map((v) => v.toString(16).padStart(2, '0')).join('');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
};

// ───── диагностика загрузки фото (только при ?diag=1 или в debug-сборке приложения; без имён файлов, токенов и персональных данных) ─────
const DIAG = /[?&]diag=1\b/.test(location.search) || /TaxiRentDiag/.test(navigator.userAgent);
const NOSHRINK = /[?&]noshrink=1\b/.test(location.search);
let diagBox = null; const diagLines = [];
function dg(msg) {
  if (!DIAG) return;
  try {
    if (!diagBox) { diagBox = h('pre', { class: 'pl-diag', style: 'position:fixed;left:0;right:0;top:0;z-index:99999;margin:0;padding:6px 8px;font:11px/1.35 monospace;background:#000c;color:#fff;max-height:40vh;overflow:auto;white-space:pre-wrap', onclick: () => { diagBox.hidden = true; } }); document.body.append(diagBox); }
    diagLines.push(new Date().toTimeString().slice(0, 8) + ' ' + msg); if (diagLines.length > 30) diagLines.shift();
    diagBox.hidden = false; diagBox.textContent = diagLines.join('\n'); diagBox.scrollTop = diagBox.scrollHeight;
  } catch { /* диагностика не должна ломать страницу */ }
}
if (DIAG) {
  window.addEventListener('error', (e) => dg('JS-ошибка: ' + (e.message || '?')));
  window.addEventListener('unhandledrejection', (e) => dg('необработанный reject: ' + String((e.reason && e.reason.message) || e.reason).slice(0, 120)));
  dg('диагностика: ' + (NOSHRINK ? 'без сжатия, ' : '') + 'WebView/браузер: ' + (navigator.userAgent.match(/Chrome\/[\d.]+/) || ['?'])[0]);
}
const fdesc = (f) => `${f.type || 'тип?'} ${f.size} Б`;

// ───── сеть ─────
const HDR = { 'X-Requested-With': 'taxirent-web', 'X-TaxiRent-Client': 'web', Accept: 'application/json' };
async function raw(method, path, o = {}) {
  const headers = { ...HDR, ...(o.key ? { 'X-Place-Key': o.key } : {}), ...(o.json !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(o.type ? { 'Content-Type': o.type } : {}) };
  try {
    const res = await fetch(path, { method, headers, credentials: 'same-origin', cache: 'no-store', body: o.json !== undefined ? JSON.stringify(o.json) : o.body });
    let data = null; try { data = await res.json(); } catch { /* пусто */ }
    return { net: false, status: res.status, data, retry: Number(res.headers.get('Retry-After')) || 0 };
  } catch { return { net: true, status: 0, data: null, retry: 0 }; }
}
/** Запрос с одним обновлением сессии при 401. Каждый запрос формы несёт ключ аккаунта (X-Place-Key): если после обновления сессии (или вообще) за запросом
 *  оказался другой аккаунт — сервер отвечает 409 account_changed и ничего не выполняет; повтор после обновления не делается, если страница уже сменила аккаунт. */
async function call(method, path, o = {}) {
  const gen = S.gen, key = (S.info && S.info.draft_key) || '';
  const opts = key ? { ...o, key } : o;
  let r = await raw(method, path, opts);
  if (r.status === 401 && await refreshOnce()) {
    if (gen !== S.gen) return { net: false, status: 0, data: null, retry: 0, stale: true };
    r = await raw(method, path, opts);
  }
  if (r.status === 401) checkSession(true);
  if (r.status === 409 && r.data && r.data.error === 'account_changed') checkSession(true);              // страница узнает о новом аккаунте и перестроится
  return r;
}

// ───── черновик в браузере ─────
const storeKey = () => 'tr_place_v1:' + (S.info && S.info.draft_key || '');
function save() {
  if (EDIT_ID || !S.info || !S.draft || S.done) return;                                                       // в режиме редактирования локальный черновик не ведётся                                                                  // пока аккаунт не определён и черновик не загружен, ничего не пишем
  try {
    localStorage.setItem(storeKey(), JSON.stringify({ v: 1, draft: S.draft, step: S.step, form: S.form, order: photoIds(), at: Date.now() }));
    S.saved = Date.now(); drawSaved();
  } catch { /* хранилище недоступно: форма работает, но без сохранения черновика */ }
}
let saveT = 0;
const saveSoon = () => { clearTimeout(saveT); saveT = setTimeout(save, 350); };
const forget = () => { try { localStorage.removeItem(storeKey()); } catch { /* пусто */ } };
function load() {
  try {
    const d = JSON.parse(localStorage.getItem(storeKey()) || 'null');
    if (!d || d.v !== 1 || typeof d.draft !== 'string' || !/^[0-9a-f-]{36}$/.test(d.draft) || Date.now() - Number(d.at) > DRAFT_TTL_MS) return null;
    return d;
  } catch { return null; }
}
addEventListener('pagehide', save);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') save(); });

// ───── общие элементы ─────
const skeleton = () => root.replaceChildren(h('div', { class: 'acc-skel', 'aria-hidden': 'true' }));
const loginPrompt = () => root.replaceChildren(h('div', { class: 'acc-empty' }, h('h1', {}, 'Разместить авто'),
  h('p', {}, 'Войдите, чтобы разместить объявление на сайте.'), h('button', { class: 'btn btn-y', type: 'button', onclick: () => openLogin() }, 'Войти')));
const fail = (msg, retry) => root.replaceChildren(h('div', { class: 'acc-empty' }, h('p', {}, msg), h('button', { class: 'btn btn-dark', type: 'button', onclick: retry }, 'Повторить')));
const unavailable = () => root.replaceChildren(h('div', { class: 'acc-empty' }, h('h1', {}, 'Разместить авто'),
  h('p', {}, 'Размещение через сайт пока недоступно. Пока разместить объявление можно в Telegram-боте.'), botButton('Разместить авто в Telegram')));

const digits = (v) => String(v || '').replace(/\D/g, '');
const toInt = (v) => { const d = digits(v); return d ? Number(d) : null; };
const titleCase = (s) => String(s || '').trim().replace(/\s+/g, ' ').replace(/(^|[\s-])(\p{L})/gu, (_m, a, c) => a + c.toUpperCase());
const fmtPhone = (p) => { const d = digits(p); return d.length === 11 && d[0] === '7' ? `+7 ${d.slice(1, 4)} ${d.slice(4, 7)} ${d.slice(7, 9)} ${d.slice(9)}` : (p || ''); };

function errBox(name) { return h('p', { class: 'cab-err pl-err', role: 'alert', 'data-err': name, hidden: true }); }
function setErr(name, msg) {
  S.errs[name] = msg || null;
  const el = root.querySelector(`[data-err="${name}"]`); if (el) { el.textContent = msg || ''; el.hidden = !msg; }
  const inp = root.querySelector(`[data-f="${name}"]`); if (inp) { if (msg) inp.setAttribute('aria-invalid', 'true'); else inp.removeAttribute('aria-invalid'); }
}
const clearErrs = () => { for (const k of Object.keys(S.errs)) setErr(k, null); S.errs = {}; };
function field(label, name, control, hint) {
  return h('div', { class: 'pl-f' }, h('label', { class: 'cab-lbl', for: 'f-' + name }, label), control, hint ? h('p', { class: 'cab-help' }, hint) : null, errBox(name));
}
function textInput(name, o = {}) {
  const i = h('input', { id: 'f-' + name, class: 'inp', type: 'text', 'data-f': name, autocomplete: 'off', maxlength: o.max || 60, value: S.form[name] ?? '', ...(o.attrs || {}) });
  i.addEventListener('input', () => { S.form[name] = i.value; setErr(name, null); saveSoon(); });
  return i;
}
function moneyInput(name, ph) {
  const i = textInput(name, { max: 12, attrs: { inputmode: 'numeric', placeholder: ph || '' } });
  i.addEventListener('input', () => { const d = digits(i.value); i.value = d ? new Intl.NumberFormat('ru-RU').format(Number(d)).replace(/\u00a0/g, ' ') : ''; S.form[name] = d; });
  if (S.form[name]) i.value = new Intl.NumberFormat('ru-RU').format(Number(S.form[name])).replace(/\u00a0/g, ' ');
  return i;
}
/** Выбор одного/нескольких значений кнопками (удобно пальцем). multi — массив, иначе строка (повторный нажатие снимает выбор). */
function chips(name, items, multi) {
  const box = h('div', { class: 'pl-chips', role: multi ? 'group' : 'radiogroup', 'data-f': name });
  const on = (v) => (multi ? S.form[name].includes(v) : S.form[name] === v);
  const paint = () => box.querySelectorAll('button').forEach((b) => { const a = on(b.dataset.v); b.setAttribute('aria-pressed', String(a)); b.classList.toggle('on', a); });
  for (const [v, t] of items) box.append(h('button', { class: 'chip pl-chip', type: 'button', 'data-v': v, 'aria-pressed': 'false', onclick: () => {
    if (multi) S.form[name] = on(v) ? S.form[name].filter((x) => x !== v) : [...S.form[name], v]; else S.form[name] = on(v) ? '' : v;
    setErr(name, null); paint(); saveSoon();
  } }, t));
  paint(); return box;
}
function check(name, text) {
  const i = h('input', { type: 'checkbox', id: 'f-' + name, 'data-f': name }); i.checked = !!S.form[name];
  i.addEventListener('change', () => { S.form[name] = i.checked; saveSoon(); });
  return h('label', { class: 'pl-check', for: 'f-' + name }, i, h('span', {}, text));
}

// ───── шаг 1: фото ─────
const okPhotos = () => S.photos.filter((p) => p.state === 'ok' && !p.removing);
const photoIds = () => okPhotos().map((p) => p.id);
const photoSrc = (p) => (p.existing ? p.url : `/api/web/me/staged-photos/${p.id}`);                          // existing — уже сохранённое фото объявления
const photoBusy = () => S.photos.some((p) => p.state === 'up' || p.state === 'queued' || p.removing);
const maxPhotos = () => (S.info && S.info.max_photos) || 3;
let photosBox = null, addBtn = null, fileIn = null;

async function shrink(file) {
  if (NOSHRINK) { dg('сжатие пропущено (noshrink=1)'); return file; }
  if (!/^image\/(jpeg|png|webp)$/.test(file.type) || file.size <= 1.5 * 1024 * 1024) return file;       // сервер сам проверит формат; маленькие файлы не трогаем
  try {
    dg('сжатие: createImageBitmap…'); const t0 = Date.now(); const slow = setTimeout(() => dg('сжатие: уже >8 с, возможно зависло'), 8000);
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); dg(`сжатие: bitmap ${bmp.width}x${bmp.height} за ${Date.now() - t0} мс`);
    const k = Math.min(1, 2400 / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(bmp.width * k)); c.height = Math.max(1, Math.round(bmp.height * k));
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height); if (bmp.close) bmp.close();
    const b = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.86));
    clearTimeout(slow); dg(`сжатие: готово ${b ? b.size : 'null'} Б за ${Date.now() - t0} мс`);
    return b && b.size < file.size ? b : file;
  } catch (err) { dg('сжатие: ошибка ' + (err && err.name) + ', отправляем как есть'); return file; }                                                                                  // не получилось уменьшить — отправляем как есть
}
const PHOTO_MSG = { 413: 'Фото слишком большое (не более 10 МБ)', 415: 'Нужна фотография JPEG, PNG или WebP', 422: 'Не удалось обработать это фото', 429: 'Слишком много загрузок. Попробуйте позже', 503: 'Загрузка сейчас недоступна. Попробуйте позже' };

async function uploadOne(e, gen) {
  e.state = 'up'; e.msg = ''; drawPhotos();
  dg('загрузка: старт, ' + fdesc(e.file));
  const blob = await shrink(e.file);
  if (gen !== S.gen || e.gone) return;                                                                      // аккаунт сменился или фото удалили, пока оно сжималось
  if (blob.size > MAX_BYTES) { e.state = 'err'; e.msg = PHOTO_MSG[413]; return drawPhotos(); }
  for (let attempt = 0; attempt < 8; attempt++) {
    if (gen !== S.gen || e.gone) return;
    dg(`POST staged-photos: ${blob.size} Б, попытка ${attempt + 1}`);
    const r = await call('POST', `/api/web/me/staged-photos?draft=${S.draft}`, { body: blob, type: blob.type || 'image/jpeg' });
    dg(`ответ: ${r.net ? 'нет связи/блок запроса' : r.status}${r.data && r.data.error ? ' ' + r.data.error : ''}`);
    if (gen !== S.gen) return;                                                                              // ответ пришёл уже в другом аккаунте: ничего не трогаем
    if (r.status === 201 || r.status === 200) {
      const id = r.data && r.data.photo && r.data.photo.id;
      if (e.gone) { await discardUploaded(id, gen); return; }                                               // фото удалили во время загрузки: серверную копию не оставляем
      if (S.photos.some((p) => p !== e && p.state === 'ok' && p.id === id)) { S.photos = S.photos.filter((p) => p !== e); toast('Это фото уже добавлено'); }
      else { e.id = id; e.state = 'ok'; e.msg = ''; }
      if (e.preview) { URL.revokeObjectURL(e.preview); e.preview = ''; }
      saveSoon(); return drawPhotos();
    }
    const code = r.data && r.data.error;
    if (r.status === 429 && (code === 'busy' || code === 'upload_in_progress')) { e.msg = 'Ждём очереди…'; drawPhotos(); await sleep(Math.max(2, r.retry || 3) * 1000); if (gen !== S.gen || e.gone) return; continue; }
    e.state = 'err'; e.msg = r.net ? 'Нет связи. Проверьте интернет и повторите.' : ((r.data && r.data.message) || (r.status === 413 && blob.size <= MAX_BYTES ? 'Сервер отклонил загрузку (413). Сообщите в поддержку: taxirent.kz@gmail.com' : PHOTO_MSG[r.status]) || 'Не удалось загрузить фото'); return drawPhotos();
  }
  e.state = 'err'; e.msg = 'Сервер занят. Повторите через минуту.'; drawPhotos();
}
/** Серверная копия фото, которое пользователь удалил во время загрузки. Если тот же файл уже есть в списке (сервер вернул тот же id) — не трогаем. */
async function discardUploaded(id, gen) {
  if (!id || S.photos.some((p) => p.state === 'ok' && p.id === id)) return;
  const draft = S.draft;
  for (let i = 0; i < 2; i++) { const r = await call('DELETE', `/api/web/me/staged-photos/${id}?draft=${draft}`); if (gen !== S.gen || r.status === 200 || r.status === 404) return; }
}
async function pump() {
  const gen = S.gen; if (S.pumping === gen) return; S.pumping = gen;                                          // очередь привязана к «поколению» (аккаунту): чужая загрузка не блокирует и не продолжается
  try { for (;;) { const e = S.photos.find((p) => p.state === 'queued'); if (!e || gen !== S.gen) break; await uploadOne(e, gen); } }
  finally { if (S.pumping === gen) S.pumping = 0; if (gen === S.gen && S.photos.some((p) => p.state === 'queued')) pump(); }
}
function addFiles(list) {
  dg(`выбор: файлов ${list ? list.length : 'null'}${list && list[0] ? ', первый ' + fdesc(list[0]) : ''}`);
  const room = maxPhotos() - S.photos.length; const files = [...list];
  if (DIAG) files.slice(0, 3).forEach((f, i) => f.slice(0, 4).arrayBuffer().then((b) => dg(`чтение #${i}: ок, сигнатура ${[...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('')}`), (err) => dg(`чтение #${i}: ОШИБКА ${err && err.name}`)));
  if (!files.length) return;
  if (files.length > room) toast(room > 0 ? `Можно добавить ещё ${room} фото` : `Не более ${maxPhotos()} фотографий`, 'error');
  for (const f of files.slice(0, Math.max(0, room))) S.photos.push({ tmp: uuid(), state: 'queued', file: f, name: f.name, preview: URL.createObjectURL(f), id: 0, msg: '' });
  setErr('photo_ids', null); drawPhotos(); pump();
}
async function removePhoto(p) {
  if (S.sending || p.removing) return;
  const gen = S.gen;
  if (p.state === 'ok' && !p.existing) {
    p.removing = true; drawPhotos();
    const r = await call('DELETE', `/api/web/me/staged-photos/${p.id}?draft=${S.draft}`);
    if (gen !== S.gen) return;
    p.removing = false;
    if (r.status !== 200 && r.status !== 404) { drawPhotos(); return toast(r.net ? 'Нет связи. Фото не удалено.' : 'Не удалось удалить фото', 'error'); }
  } else p.gone = true;              // в очереди или загружается: загрузчик сам удалит серверную копию, когда она появится
  if (p.preview) { URL.revokeObjectURL(p.preview); p.preview = ''; }
  S.photos = S.photos.filter((x) => x !== p); saveSoon(); drawPhotos();
}
function makeMain(p) { S.photos = [p, ...S.photos.filter((x) => x !== p)]; saveSoon(); drawPhotos(); }

function photoCard(p, i) {
  const src = p.state === 'ok' ? photoSrc(p) : p.preview;
  const media = h('div', { class: 'pl-pimg' }, src ? h('img', { src, alt: `Фото ${i + 1}`, decoding: 'async' }) : null,
    i === 0 && p.state === 'ok' && !p.removing ? h('span', { class: 'pl-main' }, 'Главное') : null,
    p.state === 'up' || p.state === 'queued' ? h('span', { class: 'pl-wait' }, h('i', { class: 'spin', 'aria-hidden': 'true' }), p.msg || (p.state === 'queued' ? 'В очереди…' : 'Загружаем…')) : null,
    p.state === 'err' ? h('span', { class: 'pl-bad' }, p.msg) : null);
  const acts = h('div', { class: 'pl-pacts' },
    p.state === 'ok' && !p.removing && i > 0 ? h('button', { class: 'btn btn-line btn-sm', type: 'button', onclick: () => makeMain(p) }, 'Сделать главным') : null,
    p.state === 'err' ? h('button', { class: 'btn btn-line btn-sm', type: 'button', onclick: () => { p.state = 'queued'; p.msg = ''; drawPhotos(); pump(); } }, 'Повторить') : null,
    h('button', { class: 'btn btn-line btn-sm pl-del', type: 'button', 'aria-label': `Удалить фото ${i + 1}`, disabled: p.removing ? '' : null, onclick: () => removePhoto(p) }, p.removing ? 'Удаляем…' : 'Удалить'));
  return h('li', { class: 'pl-photo' + (p.state === 'err' ? ' bad' : ''), 'data-state': p.state }, media, acts);
}
function drawPhotos() {
  if (!photosBox) return;
  photosBox.replaceChildren(...S.photos.map(photoCard));
  const full = S.photos.length >= maxPhotos();
  if (addBtn) { addBtn.hidden = full; addBtn.firstChild.textContent = S.photos.length ? 'Добавить ещё фото' : 'Добавить фото'; }
  const n = document.getElementById('pl-count'); if (n) n.textContent = `${photoIds().length} из ${maxPhotos()}`;
  drawBar();
}
function stepPhotos() {
  photosBox = h('ul', { class: 'pl-photos', 'aria-label': 'Загруженные фото' });
  fileIn = h('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp', multiple: true, class: 'sr', id: 'pl-file', tabindex: '-1' });
  fileIn.addEventListener('change', () => { dg('input change'); addFiles(fileIn.files); fileIn.value = ''; });
  fileIn.addEventListener('cancel', () => dg('input cancel (диалог закрыт без выбора)'));
  addBtn = h('button', { class: 'btn btn-dark pl-add', type: 'button', onclick: () => { dg('кнопка «Добавить фото»: открываем диалог'); fileIn.click(); } }, h('span', {}, 'Добавить фото'));
  const out = h('div', { class: 'pl-step' }, h('h2', { id: 'pl-h', tabindex: '-1' }, 'Фотографии'),
    h('p', { class: 'cab-help' }, `От 1 до ${maxPhotos()} фото. Первое фото — главное: его видят в каталоге и в канале. Загружено: `, h('b', { id: 'pl-count' }, '')),
    photosBox, fileIn, addBtn, errBox('photo_ids'),
    h('p', { class: 'cab-help' }, 'Подойдут JPEG, PNG и WebP до 10 МБ. Большие фото мы уменьшим перед отправкой.'));
  drawPhotos(); return out;
}

// ───── шаг 2: автомобиль ─────
/** Раскрывающийся список под полем ввода (вместо datalist). Поле остаётся обычным: можно набрать своё значение, которого нет в справочнике.
 *  load(запрос) → { items: [{ value, sub, ... }], hint }. Пустой запрос = полный список. Выбор — касанием/кликом без клавиатуры, либо поиск набором, либо стрелки+Enter. */
function combo(input, { load, pick }) {
  const id = input.id, ul = h('ul', { class: 'pl-dd', id: id + '-dd', role: 'listbox', 'aria-label': 'Варианты' });
  ul.hidden = true;
  let items = [], act = -1, seq = 0, t = 0;
  input.setAttribute('role', 'combobox'); input.setAttribute('aria-autocomplete', 'list'); input.setAttribute('aria-expanded', 'false'); input.setAttribute('aria-controls', ul.id);
  const isOpen = () => !ul.hidden;
  const close = () => { ul.hidden = true; act = -1; seq++; input.setAttribute('aria-expanded', 'false'); input.removeAttribute('aria-activedescendant'); };
  const mark = () => { [...ul.children].forEach((li, i) => { const on = i === act; li.classList.toggle('act', on); li.setAttribute('aria-selected', String(on)); if (on) { input.setAttribute('aria-activedescendant', li.id); li.scrollIntoView({ block: 'nearest' }); } }); };
  const choose = (it) => { input.value = it.value; close(); pick(it); };
  const paint = (res) => {
    items = res.items || [];
    ul.replaceChildren(...(items.length
      ? items.map((it, i) => h('li', { id: `${id}-o${i}`, role: 'option', class: 'pl-dd-i', 'aria-selected': 'false', onmousedown: (e) => e.preventDefault(), onclick: () => choose(it) },
        h('span', {}, it.value), it.sub ? h('small', {}, it.sub) : null))
      : [h('li', { class: 'pl-dd-empty', role: 'presentation' }, res.hint || 'Ничего не найдено — введите вручную')]));
    act = -1;
  };
  async function open(query) {
    const my = ++seq; ul.hidden = false; input.setAttribute('aria-expanded', 'true');
    items = []; act = -1; ul.replaceChildren(h('li', { class: 'pl-dd-empty', role: 'presentation' }, 'Загрузка…'));
    let res; try { res = await load(query); } catch { res = { items: [], hint: 'Справочник недоступен — введите вручную' }; }
    if (my !== seq || !isOpen()) return;
    paint(res); ul.scrollTop = 0;
    if (!query) { const cur = items.findIndex((it) => it.value.toLowerCase() === input.value.trim().toLowerCase()); if (cur >= 0) { act = cur; mark(); } }
    ul.scrollIntoView({ block: 'nearest' });
  }
  const toggle = () => { if (isOpen()) close(); else open(''); };
  const btn = h('button', { class: 'pl-dd-btn', type: 'button', tabindex: '-1', 'aria-label': 'Показать список', onmousedown: (e) => e.preventDefault(), onclick: () => { if (!isOpen() && document.activeElement === input) input.blur(); toggle(); } });
  btn.textContent = '\u25BE';
  input.addEventListener('focus', () => { if (!isOpen()) open(''); });
  input.addEventListener('click', () => { if (!isOpen()) open(''); });
  input.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => open(input.value.trim()), 150); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault(); if (!isOpen()) return void open('');
      if (!items.length) return; act = e.key === 'ArrowDown' ? (act + 1) % items.length : (act <= 0 ? items.length - 1 : act - 1); mark();
    } else if (e.key === 'Enter' && isOpen() && act >= 0 && items[act]) { e.preventDefault(); choose(items[act]); }
    else if (e.key === 'Escape' && isOpen()) { e.preventDefault(); close(); }
    else if (e.key === 'Tab') close();
  });
  input.addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== input) close(); }, 120));
  return h('div', { class: 'pl-combo' }, input, btn, ul);
}
// Касание вне поля закрывает открытый список (один обработчик на страницу)
document.addEventListener('pointerdown', (e) => { document.querySelectorAll('.pl-dd:not([hidden])').forEach((u) => { if (!u.parentElement.contains(e.target)) { u.hidden = true; const i = u.parentElement.querySelector('input'); if (i) i.setAttribute('aria-expanded', 'false'); } }); });

/** Справочник: марки и модели выбранной марки; поиск по первым буквам (рус/англ) — существующим /api/catalog/search. Своё значение вводится вручную. */
function catalogCombos(mk, md) {
  let allMakes = null; const modelsOf = new Map();
  let slug = '', slugFor = '', prev = (S.form.make || '').trim();
  const mkItem = (m) => ({ value: m.name_en, sub: m.name_ru && m.name_ru !== m.name_en ? m.name_ru : '', slug: m.slug });
  const same = (m, v) => [m.name_en, m.name_ru].some((x) => x && x.toLowerCase() === v.toLowerCase());
  async function resolveMake() {                                                                               // слаг марки, только если введённое = марка из справочника
    const v = mk.value.trim(); if (!v) return '';
    if (slug && slugFor.toLowerCase() === v.toLowerCase()) return slug;
    let s = '';
    try { const m = ((await catalogSearch({ q: v, kind: 'make', limit: 5 })).makes || []).find((x) => same(x, v)); if (m) { s = m.slug; mk.value = m.name_en; S.form.make = m.name_en; } } catch { /* без справочника */ }
    slug = s; slugFor = s ? mk.value.trim() : ''; return s;
  }
  const afterMake = () => {                                                                                    // сменилась марка → модель сбрасывается
    const v = mk.value.trim(); if (v.toLowerCase() !== prev.toLowerCase()) { md.value = ''; S.form.model = ''; }
    prev = v; setErr('make', null); saveSoon();
  };
  const mkBox = combo(mk, {
    load: async (qv) => {
      if (qv) return { items: ((await catalogSearch({ q: qv, kind: 'make', limit: 20 })).makes || []).map(mkItem), hint: 'Такой марки нет в справочнике — введите вручную' };
      if (!allMakes) allMakes = ((await getCatalogMakes()).items || []).map(mkItem);
      return { items: allMakes };
    },
    pick: (it) => { slug = it.slug; slugFor = it.value; S.form.make = it.value; afterMake(); },
  });
  const mdBox = combo(md, {
    load: async (qv) => {
      const sl = await resolveMake();
      if (!mk.value.trim()) return { items: [], hint: 'Сначала выберите марку или введите модель вручную' };
      if (!sl) return { items: [], hint: 'Этой марки нет в справочнике — введите модель вручную' };
      if (qv) return { items: ((await catalogSearch({ q: qv, kind: 'model', make: sl, limit: 20 })).models || []).map((m) => ({ value: m.name_en, sub: m.name_ru && m.name_ru !== m.name_en ? m.name_ru : '' })), hint: 'Такой модели нет в справочнике — введите вручную' };
      if (!modelsOf.has(sl)) modelsOf.set(sl, ((await getCatalogModels(sl)).items || []).map((m) => ({ value: m.name_en, sub: m.name_ru && m.name_ru !== m.name_en ? m.name_ru : '' })));
      return { items: modelsOf.get(sl), hint: 'В справочнике нет моделей этой марки — введите вручную' };
    },
    pick: (it) => { S.form.model = it.value; setErr('model', null); saveSoon(); },
  });
  mk.addEventListener('change', async () => { await resolveMake(); afterMake(); });                              // набрано вручную: нормализуем только точное совпадение
  return [mkBox, mdBox];
}
function stepCar() {
  const mk = textInput('make', { max: 40, attrs: { placeholder: 'Например, Toyota', autocapitalize: 'words' } });
  const md = textInput('model', { max: 40, attrs: { placeholder: 'Например, Camry', autocapitalize: 'words' } });
  const [mkBox, mdBox] = catalogCombos(mk, md);
  const yr = new Date().getFullYear() + 1;
  const year = h('select', { id: 'f-year', class: 'sel', 'data-f': 'year' }, h('option', { value: '' }, 'Выберите год'), ...Array.from({ length: yr - 1989 }, (_, i) => h('option', { value: String(yr - i) }, String(yr - i))));
  year.value = String(S.form.year || ''); year.addEventListener('change', () => { S.form.year = year.value; setErr('year', null); saveSoon(); });
  const cities = (S.meta && S.meta.cities) || [{ slug: 'almaty', name: 'Алматы' }];
  const city = h('select', { id: 'f-city', class: 'sel', 'data-f': 'city' }, ...cities.map((c) => h('option', { value: c.slug }, c.name)));
  city.value = S.form.city || 'almaty'; city.addEventListener('change', () => { S.form.city = city.value; saveSoon(); });
  return h('div', { class: 'pl-step' }, h('h2', { id: 'pl-h', tabindex: '-1' }, 'Автомобиль'),
    field('Марка', 'make', mkBox), field('Модель', 'model', mdBox),
    h('div', { class: 'pl-row' }, field('Год выпуска', 'year', year), field('Город', 'city', city)),
    h('div', { class: 'pl-f' }, h('span', { class: 'cab-lbl' }, 'Коробка передач'), chips('gearbox', [['auto', 'Автомат'], ['manual', 'Механика']], false), errBox('gearbox')),
    h('div', { class: 'pl-f' }, h('span', { class: 'cab-lbl' }, 'Топливо'), chips('fuel', [['petrol', 'Бензин'], ['gas', 'Газ'], ['hybrid', 'Гибрид'], ['diesel', 'Дизель'], ['electric', 'Электро']], false), errBox('fuel')));
}

// ───── шаг 3: условия ─────
/** Пробег: пользователь обязан выбрать «Без ограничений» или указать лимит км в сутки. Значения по умолчанию нет. */
function mileageBlock() {
  const km = textInput('mileage_km', { max: 6, attrs: { inputmode: 'numeric', placeholder: '300', 'aria-label': 'Лимит пробега, км в сутки' } });
  km.addEventListener('input', () => { const d = digits(km.value); km.value = d; S.form.mileage_km = d; setErr('mileage', null); });
  const row = h('div', { class: 'pl-f pl-km' }, h('label', { class: 'cab-lbl', for: 'f-mileage_km' }, 'Лимит, км в сутки'), km);
  const box = h('div', { class: 'pl-chips', role: 'radiogroup', 'aria-label': 'Пробег', 'data-f': 'mileage' });
  const paint = () => { box.querySelectorAll('button').forEach((b) => { const a = S.form.mileage === b.dataset.v; b.setAttribute('aria-pressed', String(a)); b.classList.toggle('on', a); }); row.hidden = S.form.mileage !== 'limit'; };
  for (const [v, t] of [['unlimited', 'Без ограничений'], ['limit', 'Есть лимит']]) box.append(h('button', { class: 'chip pl-chip', type: 'button', 'data-v': v, 'aria-pressed': 'false',
    onclick: () => { S.form.mileage = v; setErr('mileage', null); paint(); saveSoon(); if (v === 'limit') km.focus(); } }, t));
  paint();
  return h('div', { class: 'pl-f' }, h('span', { class: 'cab-lbl' }, 'Пробег *'), box, row, errBox('mileage'));
}
function stepTerms() {
  const apps = ((S.meta && S.meta.taxiApps) || [{ id: 'yandex_go', name: 'Yandex Go' }, { id: 'indrive', name: 'inDrive' }, { id: 'other', name: 'Другие приложения' }]).map((a) => [a.id, a.name]);
  const ta = (name, max, ph) => { const t = h('textarea', { id: 'f-' + name, class: 'inp pl-ta', 'data-f': name, maxlength: String(max), rows: '3', placeholder: ph }); t.value = S.form[name] || ''; t.addEventListener('input', () => { S.form[name] = t.value; setErr(name, null); saveSoon(); }); return t; };
  return h('div', { class: 'pl-step' }, h('h2', { id: 'pl-h', tabindex: '-1' }, 'Условия аренды'),
    h('p', { class: 'cab-help' }, 'Укажите хотя бы одну цену.'),
    field('Цена за сутки, ₸', 'price_day', moneyInput('price_day', '25 000')),
    h('div', { class: 'pl-row' }, field('За неделю, ₸', 'price_week', moneyInput('price_week')), field('За месяц, ₸', 'price_month', moneyInput('price_month'))),
    field('Залог, ₸', 'deposit', moneyInput('deposit', '0'), 'Если залога нет — оставьте пустым или 0.'),
    mileageBlock(),
    h('div', { class: 'pl-f' }, h('span', { class: 'cab-lbl' }, 'Работа в приложениях'), chips('taxi_apps', apps, true), errBox('taxi_apps')),
    h('div', { class: 'pl-checks' }, check('no_downpayment', 'Без первоначального взноса'), check('buyout', 'Возможен выкуп'), check('delivery', 'Есть доставка')),
    field('Условия автопарка', 'fleet_terms', ta('fleet_terms', 500, 'Например: аренда от 7 суток, страховка включена'), 'Необязательно, до 500 символов.'),
    field('Описание', 'description', ta('description', 2000, 'Состояние, комплектация, особенности'), 'Необязательно.'));
}

// ───── шаг 4: телефон ─────
function stepPhone() {
  const info = S.info; const box = h('div', { class: 'pl-step' }, h('h2', { id: 'pl-h', tabindex: '-1' }, 'Контактный телефон'));
  const editor = h('div', { class: 'pl-pedit', hidden: true });
  const shown = h('div', { class: 'pl-phone' });
  const okBox = h('div', { class: 'pl-confirm' });
  const paint = () => {
    const has = !!info.contact_phone;
    shown.replaceChildren(has ? h('b', {}, fmtPhone(info.contact_phone)) : h('span', { class: 'cab-help' }, 'Номер не указан'));
    okBox.replaceChildren();
    if (has) {
      const cb = h('input', { type: 'checkbox', id: 'f-phoneok', 'data-f': 'contact_phone' }); cb.checked = digits(S.phoneOk) === digits(info.contact_phone);
      cb.addEventListener('change', () => { S.phoneOk = cb.checked ? info.contact_phone : ''; setErr('contact_phone', null); drawBar(); });
      okBox.append(h('label', { class: 'pl-check', for: 'f-phoneok' }, cb, h('span', {}, 'Номер верный, его можно показывать в объявлении')), errBox('contact_phone'));
    }
  };
  const inp = h('input', { id: 'f-newphone', class: 'inp', type: 'tel', inputmode: 'tel', autocomplete: 'tel', maxlength: '24', placeholder: '+7 700 123 45 67' });
  const err = h('p', { class: 'cab-err pl-err', role: 'alert', hidden: true });
  const saveBtn = h('button', { class: 'btn btn-y btn-sm', type: 'button' }, 'Сохранить номер');
  saveBtn.addEventListener('click', async () => {
    err.hidden = true; if (saveBtn.disabled) return;
    saveBtn.disabled = true; saveBtn.textContent = 'Сохраняем…';
    const gen = S.gen;
    const r = await call('PUT', '/api/web/me/contact-phone', { json: { phone: inp.value } });
    if (gen !== S.gen) return;
    saveBtn.disabled = false; saveBtn.textContent = 'Сохранить номер';
    if (r.status === 200) { info.contact_phone = r.data.contact_phone; S.phoneOk = ''; editor.hidden = true; inp.value = ''; paint(); drawBar(); return toast('Номер сохранён. Подтвердите его ниже.'); }
    err.textContent = r.net ? 'Нет связи. Попробуйте ещё раз.' : ((r.data && r.data.message) || 'Не удалось сохранить номер'); err.hidden = false;
  });
  editor.append(h('label', { class: 'cab-lbl', for: 'f-newphone' }, 'Номер телефона'), inp, err, h('div', { class: 'pl-pacts' }, saveBtn,
    info.contact_phone ? h('button', { class: 'btn btn-line btn-sm', type: 'button', onclick: () => { editor.hidden = true; err.hidden = true; } }, 'Отмена') : null));
  paint();
  if (!info.contact_phone && info.phone_editable) editor.hidden = false;
  const change = info.phone_editable && info.contact_phone ? h('button', { class: 'btn btn-line btn-sm', type: 'button', onclick: () => { editor.hidden = false; inp.focus(); } }, 'Изменить номер') : null;
  box.append(h('p', { class: 'cab-help' }, 'По этому номеру арендаторы будут звонить и писать вам в WhatsApp. Проверьте его и подтвердите.'),
    shown, change, editor, okBox,
    h('p', { class: 'cab-help' }, info.phone_editable ? 'Мы не отправляем SMS: номер сохраняется так, как вы его указали. Он не используется для входа.' : 'Номер получен из вашего Telegram-аккаунта и здесь не меняется.'));
  return box;
}

// ───── шаг 5: предпросмотр ─────
function stepPreview() {
  const f = S.form; const ids = okPhotos(); const prices = [['сутки', f.price_day], ['неделя', f.price_week], ['месяц', f.price_month]].filter(([, v]) => toInt(v));
  const city = (((S.meta && S.meta.cities) || []).find((c) => c.slug === f.city) || {}).name || '';
  const apps = ((S.meta && S.meta.taxiApps) || []).filter((a) => f.taxi_apps.includes(a.id)).map((a) => a.name);
  const GEAR = { auto: 'Автомат', manual: 'Механика' }, FUEL = { petrol: 'Бензин', gas: 'Газ', hybrid: 'Гибрид', diesel: 'Дизель', electric: 'Электро' };
  const badges = [f.no_downpayment && 'Без первого взноса', f.buyout && 'С выкупом', f.delivery && 'Доставка', ...apps, GEAR[f.gearbox], FUEL[f.fuel]].filter(Boolean);
  const card = h('article', { class: 'pl-prev', 'aria-label': 'Так объявление увидят арендаторы' },
    ids.length ? h('div', { class: 'pl-prev-img' }, h('img', { src: photoSrc(ids[0]), alt: 'Главное фото' }), ids.length > 1 ? h('span', { class: 'pl-prev-n' }, `1 / ${ids.length}`) : null) : null,
    h('div', { class: 'pl-prev-b' },
      h('h3', {}, `${titleCase(f.make)} ${titleCase(f.model)}, ${f.year}`), h('p', { class: 'cab-help' }, city),
      h('p', { class: 'pl-prices' }, prices.map(([u, v]) => h('span', {}, h('b', {}, money(toInt(v))), ' / ' + u))),
      h('p', {}, 'Залог: ', h('b', {}, toInt(f.deposit) ? money(toInt(f.deposit)) : 'без залога')),
      h('p', {}, 'Пробег: ', h('b', {}, f.mileage === 'limit' ? `до ${new Intl.NumberFormat('ru-RU').format(toInt(f.mileage_km))} км в сутки`.replace(/\u00a0/g, ' ') : 'без ограничений')),
      badges.length ? h('div', { class: 'pl-badges' }, badges.map((b) => h('span', { class: 'chip' }, b))) : null,
      f.fleet_terms.trim() ? h('p', {}, f.fleet_terms.trim()) : null, f.description.trim() ? h('p', { class: 'pl-desc' }, f.description.trim()) : null,
      h('p', {}, 'Телефон: ', h('b', {}, fmtPhone(S.info.contact_phone)))));
  const strip = ids.length > 1 ? h('div', { class: 'pl-strip' }, ids.slice(1).map((ph, i) => h('img', { src: photoSrc(ph), alt: `Фото ${i + 2}` }))) : null;
  return h('div', { class: 'pl-step' }, h('h2', { id: 'pl-h', tabindex: '-1' }, EDIT_ID ? 'Проверьте изменения' : 'Проверьте объявление'), card, strip,
    h('p', { class: 'cab-help' }, EDIT_ID
      ? 'Цена, залог, пробег и условия аренды сохраняются сразу. Если вы меняете марку, модель, год, город, описание или фото, объявление скрывается до проверки модератором, затем возвращается с прежним статусом («Свободна», «Занята» или «Пауза»). Сам статус эта форма не меняет.'
      : 'После отправки объявление проверит модератор. Когда его одобрят, оно появится на сайте и в канале @TaxiRent_kz. Статус виден в личном кабинете.'),
    EDIT_ID ? null : h('label', { class: 'chk pl-agree' }, h('input', { type: 'checkbox', id: 'pl-agree', checked: S.agree ? true : null, onchange: (e) => { S.agree = e.target.checked; sendErr(''); } }),
      h('span', {}, 'Я принимаю ', h('a', { href: '/terms/', target: '_blank', rel: 'noopener' }, 'правила сервиса'), ' и ', h('a', { href: '/privacy/', target: '_blank', rel: 'noopener' }, 'политику конфиденциальности'), ' и подтверждаю, что данные и фото в объявлении достоверны и принадлежат мне')),
    h('p', { class: 'modal-err pl-send-err', role: 'alert', hidden: true }));
}

// ───── проверка и отправка ─────
function validate(stepName) {
  const f = S.form; const out = [];
  const bad = (name, msg) => out.push([name, msg]);
  if (stepName === 'photos') { if (photoBusy()) bad('photo_ids', 'Дождитесь окончания загрузки или удаления фото'); else if (S.photos.some((p) => p.state === 'err')) bad('photo_ids', 'Повторите или удалите фото, которое не загрузилось'); else if (photoIds().length < ((S.info && S.info.min_photos) || 1)) bad('photo_ids', 'Добавьте хотя бы одну фотографию'); }
  if (stepName === 'car') {
    if (!f.make.trim()) bad('make', 'Укажите марку'); if (!f.model.trim()) bad('model', 'Укажите модель'); if (!f.year) bad('year', 'Выберите год выпуска');
  }
  if (stepName === 'terms') {
    if (f.mileage !== 'unlimited' && f.mileage !== 'limit') bad('mileage', 'Выберите: без ограничений или есть лимит пробега');
    else if (f.mileage === 'limit' && !(toInt(f.mileage_km) >= 1 && toInt(f.mileage_km) <= 5000)) bad('mileage', 'Укажите лимит от 1 до 5000 км в сутки');
    const p = [f.price_day, f.price_week, f.price_month].map(toInt);
    if (!p.some((v) => v && v > 0)) bad('price_day', 'Укажите хотя бы одну цену');
    if (p[0] && p[0] > 10000000) bad('price_day', 'Слишком большая цена'); if (p[1] && p[1] > 70000000) bad('price_week', 'Слишком большая цена'); if (p[2] && p[2] > 300000000) bad('price_month', 'Слишком большая цена');
  }
  if (stepName === 'phone') {
    if (!S.info.contact_phone) bad('contact_phone', 'Укажите и сохраните номер телефона'); else if (digits(S.phoneOk) !== digits(S.info.contact_phone)) bad('contact_phone', 'Подтвердите, что номер верный');
  }
  return out;
}
function showErrors(list) {
  clearErrs(); for (const [n, m] of list) setErr(n, m);
  const first = root.querySelector('[data-err]:not([hidden])'); if (first) { const c = first.parentElement.querySelector('input,select,textarea,button'); (c || first).scrollIntoView({ block: 'center', behavior: 'smooth' }); if (c && c.focus) c.focus({ preventScroll: true }); }
}
function editPayload() {
  const f = S.form; const n = (v) => { const x = toInt(v); return x && x > 0 ? x : null; };                       // null — убрать этот тариф
  return { draft_id: S.draft, make: f.make.trim(), model: f.model.trim(), year: Number(f.year), city: f.city || undefined, price_day: n(f.price_day), price_week: n(f.price_week), price_month: n(f.price_month),
    deposit: toInt(f.deposit) || 0, ...(f.mileage === 'limit' ? { mileage_limit_km: toInt(f.mileage_km) } : { mileage_unlimited: true }), gearbox: f.gearbox || null, fuel: f.fuel || null, taxi_apps: f.taxi_apps, no_downpayment: f.no_downpayment, buyout: f.buyout, delivery: f.delivery,
    fleet_terms: f.fleet_terms.trim(), description: f.description.trim(), photos: okPhotos().map((p) => ({ id: p.id, new: !p.existing })) };
}
function payload() {
  const f = S.form; const n = (v) => { const x = toInt(v); return x && x > 0 ? x : undefined; };
  return { draft_id: S.draft, accept_terms: true, make: f.make.trim(), model: f.model.trim(), year: Number(f.year), city: f.city || undefined, price_day: n(f.price_day), price_week: n(f.price_week), price_month: n(f.price_month),
    deposit: toInt(f.deposit) || 0, ...(f.mileage === 'limit' ? { mileage_limit_km: toInt(f.mileage_km) } : { mileage_unlimited: true }), gearbox: f.gearbox || undefined, fuel: f.fuel || undefined, taxi_apps: f.taxi_apps, no_downpayment: f.no_downpayment, buyout: f.buyout, delivery: f.delivery,
    fleet_terms: f.fleet_terms.trim() || undefined, description: f.description.trim() || undefined, photo_ids: photoIds(), contact_phone: S.info.contact_phone };
}
function sendErr(msg) { const e = root.querySelector('.pl-send-err'); if (e) { e.textContent = msg; e.hidden = !msg; if (msg) e.scrollIntoView({ block: 'center', behavior: 'smooth' }); } }
async function submit() {
  if (S.sending) return;
  for (const [i, [name]] of STEPS.entries()) { const bad = validate(name); if (bad.length) { go(i); return showErrors(bad); } }
  if (!EDIT_ID && !S.agree) return sendErr('Примите правила сервиса и политику конфиденциальности, чтобы отправить объявление');
  S.sending = true; drawBar(); sendErr('');
  const gen = S.gen;
  const r = EDIT_ID ? await call('PATCH', `/api/web/me/listings/${EDIT_ID}`, { json: editPayload() }) : await call('POST', '/api/web/me/listings', { json: payload() });
  if (gen !== S.gen) return;                                                                                  // за время отправки сменился аккаунт: результат чужой, интерфейс не трогаем
  S.sending = false;
  if (EDIT_ID && r.status === 200) { S.done = { edit: true, changed: !!(r.data && r.data.changed), moderation: (r.data && r.data.moderation) || 'none' }; return drawDone(); }
  if (EDIT_ID && (r.status === 404 || (r.status === 409 && r.data && r.data.error === 'forbidden'))) { drawBar(); return sendErr('Это объявление уже нельзя изменить. Вернитесь в личный кабинет.'); }
  if (r.status === 201 || r.status === 200) { if (r.status === 201) track('listing_created', { item_id: r.data && r.data.listing && r.data.listing.id }, 'new'); forget(); S.done = { id: r.data && r.data.listing && r.data.listing.id, again: r.status === 200 }; return drawDone(); }
  drawBar();
  const d = r.data || {}; const code = d.error;
  if (r.net) return sendErr('Нет связи с сервером. Проверьте интернет и нажмите «Отправить» ещё раз — дубль не создастся.');
  if (r.status === 409 && code === 'phone_mismatch') { const fi = await call('GET', '/api/web/me/listing-form'); if (gen !== S.gen) return; if (fi.status === 200) S.info = { ...S.info, ...fi.data }; S.phoneOk = ''; go(3); return showErrors([['contact_phone', d.message || 'Номер изменился. Подтвердите его снова']]); }
  if (r.status === 409 && code === 'photos_gone') { await syncPhotos(gen); if (gen !== S.gen) return; go(0); return showErrors([['photo_ids', 'Фотографии устарели. Загрузите их заново']]); }
  if (r.status === 422 && d.field && FIELD_STEP[d.field]) { go(STEPS.findIndex(([k]) => k === FIELD_STEP[d.field])); return showErrors([[/^mileage_/.test(d.field) ? 'mileage' : d.field, d.message || 'Проверьте это поле']]); }
  if (r.status === 422 && code === 'photos_required') { go(0); return showErrors([['photo_ids', 'Добавьте хотя бы одну фотографию']]); }
  if (r.status === 503 && code === 'unknown') return sendErr('Не удалось подтвердить сохранение. Нажмите «Отправить» ещё раз — повтор безопасен, дубль не создастся.');
  sendErr(d.message || 'Не удалось отправить объявление. Попробуйте ещё раз.');
}
async function syncPhotos(gen) {
  const r = await call('GET', `/api/web/me/staged-photos?draft=${S.draft}`); if (gen !== S.gen || r.status !== 200) return;
  const have = new Set((r.data.photos || []).map((p) => p.id));
  S.photos = S.photos.filter((p) => p.state !== 'ok' || have.has(p.id));
}

// ───── каркас, шаги, панель ─────
let stepBox = null;
const BUILD = { photos: stepPhotos, car: stepCar, terms: stepTerms, phone: stepPhone, preview: stepPreview };
function go(i) {
  S.step = Math.max(0, Math.min(STEPS.length - 1, i)); S.errs = {}; photosBox = addBtn = fileIn = null;
  if (!stepBox) return;
  stepBox.replaceChildren(BUILD[STEPS[S.step][0]]()); drawProgress(); drawBar(); saveSoon();
  const hd = document.getElementById('pl-h'); if (hd) { hd.focus({ preventScroll: true }); hd.scrollIntoView({ block: 'start' }); }
}
function next() {
  const bad = validate(STEPS[S.step][0]); if (bad.length) return showErrors(bad);
  clearErrs(); go(S.step + 1);
}
function drawProgress() {
  const p = document.getElementById('pl-prog'); if (!p) return;
  p.replaceChildren(h('p', { class: 'pl-stepn' }, `Шаг ${S.step + 1} из ${STEPS.length} · ${STEPS[S.step][1]}`),
    h('ol', { class: 'pl-dots', 'aria-hidden': 'true' }, STEPS.map((_s, i) => h('li', { class: i < S.step ? 'done' : i === S.step ? 'cur' : '' }))));
}
function drawSaved() {
  const e = document.getElementById('pl-saved'); if (!e) return;
  e.textContent = S.saved ? 'Черновик сохранён' : '';
}
function drawBar() {
  const bar = document.getElementById('pl-bar'); if (!bar) return;
  const last = S.step === STEPS.length - 1; const busy = photoBusy();
  const nx = last
    ? h('button', { class: 'btn btn-y pl-next', type: 'button', disabled: S.sending ? '' : null, onclick: submit }, S.sending ? (EDIT_ID ? 'Сохраняем…' : 'Отправляем…') : EDIT_ID ? 'Сохранить изменения' : 'Отправить на модерацию')
    : h('button', { class: 'btn btn-y pl-next', type: 'button', disabled: S.step === 0 && busy ? '' : null, onclick: next }, S.step === 0 && busy ? 'Загружаем фото…' : 'Далее');
  bar.replaceChildren(S.step > 0 ? h('button', { class: 'btn btn-line pl-back', type: 'button', disabled: S.sending ? '' : null, onclick: () => go(S.step - 1) }, 'Назад') : null, nx);
}
function drawForm() {
  stepBox = h('div', { class: 'pl-body' });
  root.replaceChildren(h('div', { class: 'pl-wrap' },
    h('div', { class: 'pl-head' }, h('h1', {}, TITLE), h('span', { class: 'pl-saved', id: 'pl-saved', 'aria-live': 'polite' })),
    h('div', { id: 'pl-prog', class: 'pl-prog' }), stepBox, h('div', { id: 'pl-bar', class: 'pl-bar' })));
  drawSaved(); go(S.step);
}
const EDIT_DONE = { none: ['Изменения сохранены', 'Цена и условия обновлены на сайте, в боте и в канале.'],
  pending: ['Изменения отправлены на модерацию', 'Объявление скрыто до проверки. После одобрения оно снова появится на сайте и в канале с прежним статусом. Статус виден в личном кабинете.'] };
function drawDone() {
  if (S.done.edit) {
    const [t, d] = S.done.changed ? EDIT_DONE[S.done.moderation] || EDIT_DONE.none : ['Изменений нет', 'Вы ничего не поменяли — объявление осталось прежним.'];
    root.replaceChildren(h('div', { class: 'pl-wrap pl-done' }, h('h1', {}, t), h('p', {}, d), h('div', { class: 'pl-pacts' }, h('a', { class: 'btn btn-y', href: '/account/' }, 'В личный кабинет'))));
    return window.scrollTo({ top: 0 });
  }
  root.replaceChildren(h('div', { class: 'pl-wrap pl-done' },
    h('h1', {}, S.done.again ? 'Объявление уже отправлено' : 'Объявление отправлено на модерацию'),
    h('p', {}, 'Модератор проверит фотографии и данные. После одобрения объявление появится на сайте и в канале @TaxiRent_kz. Следить за статусом можно в личном кабинете.'),
    h('div', { class: 'pl-pacts' }, h('a', { class: 'btn btn-y', href: '/account/' }, 'В личный кабинет'),
      h('button', { class: 'btn btn-line', type: 'button', onclick: () => { reset(); drawForm(); } }, 'Разместить ещё одно'))));
  window.scrollTo({ top: 0 });
}
function reset() { for (const p of S.photos) if (p.preview) URL.revokeObjectURL(p.preview); S.photos = []; S.form = blank(); S.draft = uuid(); S.step = 0; S.phoneOk = ''; S.done = null; S.saved = 0; S.errs = {}; }

// ───── запуск ─────
async function restore(my) {
  const d = load();
  if (!d) { S.draft = uuid(); return; }
  const draft = d.draft;
  const r = await call('GET', `/api/web/me/staged-photos?draft=${draft}`);
  if (my !== S.gen) return;                                                                                   // пока шёл запрос, аккаунт сменился: чужой черновик в состояние не попадает
  S.draft = draft; S.form = { ...blank(), ...d.form, taxi_apps: Array.isArray(d.form && d.form.taxi_apps) ? d.form.taxi_apps : [] }; S.step = Math.max(0, Math.min(STEPS.length - 1, Number(d.step) || 0));
  const list = r.status === 200 ? (r.data.photos || []) : [];
  const byId = new Map(list.map((p) => [p.id, p]));
  const ordered = [...(d.order || []).filter((id) => byId.has(id)), ...list.map((p) => p.id).filter((id) => !(d.order || []).includes(id))];
  S.photos = ordered.map((id) => ({ tmp: uuid(), state: 'ok', id, name: '', preview: '', msg: '' }));
  if (S.step > 0 && !S.photos.length && (d.order || []).length) S.step = 0;                          // фото просрочились — начинаем с загрузки
  toast('Черновик восстановлен');
}
function fillFromListing(l) {
  const sv = (v) => (v == null ? '' : String(v));
  S.form = { ...blank(), make: l.make, model: l.model, year: sv(l.year), city: l.city || 'almaty', gearbox: l.gearbox || '', fuel: l.fuel || '',
    price_day: sv(l.price_day), price_week: sv(l.price_week), price_month: sv(l.price_month), deposit: l.deposit ? sv(l.deposit) : '',
    mileage: l.mileage_limit_km ? 'limit' : 'unlimited', mileage_km: sv(l.mileage_limit_km), taxi_apps: Array.isArray(l.taxi_apps) ? l.taxi_apps : [],
    no_downpayment: !!l.no_downpayment, buyout: !!l.buyout, delivery: !!l.delivery, fleet_terms: l.fleet_terms || '', description: l.description || '' };
  S.photos = (l.photos || []).map((p) => ({ tmp: uuid(), state: 'ok', id: p.id, existing: true, url: p.url, name: '', preview: '', msg: '' }));
}
function resetState() {
  clearTimeout(saveT);                                                                                        // отложенное сохранение прежнего аккаунта не должно записаться под ключ нового
  for (const p of S.photos) { p.gone = true; if (p.preview) URL.revokeObjectURL(p.preview); }
  S.info = null; S.meta = null; S.photos = []; S.form = blank(); S.draft = ''; S.step = 0; S.phoneOk = ''; S.sending = false; S.done = null; S.saved = 0; S.errs = {};
  photosBox = addBtn = fileIn = null;
}
async function start() {
  const my = ++S.gen; resetState();
  if (auth.status === 'loading') return skeleton();
  if (auth.status !== 'auth') { S.info = null; return loginPrompt(); }
  if (auth.user && auth.user.registration === 'pending') return skeleton();
  skeleton();
  const [fi, meta] = await Promise.all([authedGet('/api/web/me/listing-form'), getMeta().catch(() => null)]);
  if (my !== S.gen) return;
  if (auth.status !== 'auth') return loginPrompt();
  if (fi.status !== 200) return fail('Не удалось загрузить форму размещения.', start);
  if (!fi.data.enabled) return unavailable();
  S.info = fi.data; S.meta = meta;
  if (EDIT_ID) {
    const er = await authedGet(`/api/web/me/listings/${EDIT_ID}/edit`);
    if (my !== S.gen) return;
    if (auth.status !== 'auth') return loginPrompt();
    if (er.status === 404) return root.replaceChildren(h('div', { class: 'acc-empty' }, h('h1', {}, TITLE), h('p', {}, 'Объявление не найдено или его уже нельзя изменить.'), h('a', { class: 'btn btn-y', href: '/account/' }, 'В личный кабинет')));
    if (er.status !== 200) return fail('Не удалось загрузить объявление.', start);
    fillFromListing(er.data.listing); S.draft = uuid();
  } else await restore(my);
  if (my !== S.gen) return;
  drawForm();
}

let lastStatus = auth.status, lastSid = auth.user && auth.user.sid, lastReg = auth.user && auth.user.registration;
start();
onAuth(() => {
  const sid = auth.user && auth.user.sid; const reg = auth.user && auth.user.registration;
  if (auth.status === lastStatus && (!sid || !lastSid || sid === lastSid) && reg === lastReg) { lastSid = sid || lastSid; return; }
  lastStatus = auth.status; lastSid = sid; lastReg = reg;
  start();
});
