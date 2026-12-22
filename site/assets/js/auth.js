// Вход на сайте через Telegram-бота. Токены живут только в HttpOnly-cookie и недоступны этому коду;
// здесь нет ни localStorage, ни sessionStorage, ни IndexedDB. Имена вставляются через textContent.
import { clearToasts, h, toast } from './ui.js?v=d30f3f4358';
import { avatarEl } from './avatar.js?v=e7e2d617fb';
import { mountEmailFlow, mountPasswordSet } from './emailflow.js?v=091f011dfe';
import { BOT_URL } from './config.js?v=2e2cbf29eb';
import { track } from './analytics.js?v=ddd39c0064';

const HDR = { 'X-Requested-With': 'taxirent-web', 'X-TaxiRent-Client': 'web', Accept: 'application/json' };
const hasHint = () => /(?:^|;\s*)tr_s=1(?:;|$)/.test(document.cookie);   // не секрет: «возможно, есть сессия»

async function call(method, path, { signal } = {}) {
  let res;
  try { res = await fetch(path, { method, headers: HDR, credentials: 'same-origin', cache: 'no-store', signal, body: method === 'POST' ? '{}' : undefined }); }
  catch (e) { if (e && e.name === 'AbortError') throw e; return { net: true, status: 0, data: null }; }
  let data = null; try { data = await res.json(); } catch { /* пусто */ }
  return { net: false, status: res.status, data };
}
const postJson = (path, o) => call('POST', path, o);

// ───── состояние сессии ─────
export const auth = { status: hasHint() ? 'loading' : 'anon', user: null, unsure: false };      // loading | anon | auth
const listeners = new Set();
export const onAuth = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
const bc = typeof BroadcastChannel === 'function' ? new BroadcastChannel('taxirent-auth') : null;
let seenKey = null;
let seenTg = null;
function setState(status, user = null, fromPeer = false, unsure = false) {
  const tg = status === 'auth' && user ? user.has_telegram !== false : null;
  const changed = auth.status !== status || (tg !== null && seenTg !== null && tg !== seenTg); seenTg = tg;
  if (status !== 'loading') { const key = status === 'auth' && user ? 'u:' + user.sid : 'anon'; if (seenKey !== null && seenKey !== key) clearToasts(); seenKey = key; }     // другой аккаунт или выход: чужие уведомления не остаются
  auth.status = status; auth.user = user; auth.unsure = unsure && status !== 'auth';
  guardBotLinks();
  renderHeader(); listeners.forEach((fn) => fn(auth));
  contactGate();
  if (changed && !fromPeer && bc && status !== 'loading') bc.postMessage(status);
}
if (bc) bc.onmessage = (e) => { if (e.data === 'auth' || e.data === 'anon') checkSession(true); };

let refreshing = null;
/** Одно обновление на вкладку (без повторов по кругу). Возвращает HTTP-статус: 200 — обновлено, 401 — сессия окончательно недействительна, остальное (0 = сеть, 429, 5xx) — неопределённость. */
function refreshStatus() {
  refreshing ||= postJson('/api/web/auth/refresh').then((r) => (r.net ? 0 : r.status)).finally(() => { setTimeout(() => { refreshing = null; }, 0); });
  return refreshing;
}
/** Булев вариант для остальных потребителей: true только при успешном обновлении. */
export const refreshOnce = () => refreshStatus().then((st) => st === 200);
/** Разбор ответа /api/web/session: 'auth' | 'anon' (достоверно: 200 и булево authenticated) | 'unsure' (сеть, 429, 5xx, иной статус, битый JSON). */
function sessionKind(r) {
  if (r.net || r.status !== 200 || !r.data || typeof r.data.authenticated !== 'boolean') return 'unsure';
  return r.data.authenticated ? (r.data.user && typeof r.data.user === 'object' ? 'auth' : 'unsure') : 'anon';
}
let checking = null, checkSeq = 0;
export function checkSession(force = false) {
  if (checking && !force) return checking;
  const my = ++checkSeq;
  const p = (async () => {
    if (!hasHint()) { setState('anon'); return auth; }
    let r = await call('GET', '/api/web/session'), kind = sessionKind(r);
    if (kind === 'anon') {
      const st = await refreshStatus();
      if (st === 200) { r = await call('GET', '/api/web/session'); kind = sessionKind(r); }
      else if (st !== 401) kind = 'unsure';               // обновление не удалось по неопределённой причине — это не выход
    }
    if (my !== checkSeq) return auth;                      // за время запроса стартовала более новая проверка — устаревший ответ ничего не откатывает
    if (kind === 'auth') setState('auth', r.data.user);
    else if (kind === 'anon') setState('anon');
    else if (auth.status === 'auth') { auth.unsure = true; guardBotLinks(); }   // состояние не меняем, но бот блокируем до достоверной проверки
    else setState('anon', null, false, true);
    return auth;
  })().finally(() => { if (checking === p) checking = null; });
  checking = p;
  return p;
}
/** GET приватного ресурса с одним обновлением сессии при 401. */
export async function authedGet(path) {
  let r = await call('GET', path);
  if (r.status === 401) {
    const st = await refreshStatus();
    if (st === 200) r = await call('GET', path);
    else if (st !== 401) { auth.unsure = true; guardBotLinks(); return r; }     // неопределённость, не выход
  }
  if (r.status === 401) setState('anon');
  return r;
}

export async function logout() {
  const r = await postJson('/api/web/auth/logout');
  if (r.status !== 200) return false;                 // сервер не отозвал сессию — выход не считается выполненным
  setState('anon'); return true;
}

// ───── шапка ─────
const ico = (n) => h('i', { class: 'ico ico-' + n, 'aria-hidden': 'true' });
const short = (s, n) => (s && s.length > n ? s.slice(0, n - 1) + '…' : s);
function loginBtn(cls) { return h('button', { class: cls, type: 'button', 'data-login': '', onclick: () => openLogin() }, 'Войти'); }
/** Разделы администратора в меню профиля — только если сервер сообщил роль admin (это подсказка интерфейса; доступ к данным проверяется сервером). */
function adminLinks() {
  if (!(auth.status === 'auth' && auth.user && auth.user.admin === true)) return [];
  return [
    { href: '/admin/', text: 'Панель управления' },
    { href: '/admin/landlords/', text: 'Арендодатели' },
    { href: '/cars/', text: 'Объявления' },
    { href: 'https://t.me/TaxiRent_kz_bot', text: 'Модерация', ext: true },
  ];
}
let menuOpen = false;
function closeMenu() { menuOpen = false; const m = document.getElementById('prof-menu'); if (m) m.hidden = true; const b = document.getElementById('prof-btn'); if (b) b.setAttribute('aria-expanded', 'false'); }

function renderHeader() {
  const slot = document.getElementById('hdr-auth'), mslot = document.getElementById('mnav-auth');
  if (slot) {
    if (auth.status === 'loading') slot.replaceChildren(h('span', { class: 'prof-skel', 'aria-hidden': 'true' }));
    else if (auth.status === 'anon') slot.replaceChildren(loginBtn('btn btn-line btn-sm hdr-login'));
    else {
      const name = auth.user && auth.user.name;
      const btn = h('button', { class: 'prof-btn', id: 'prof-btn', type: 'button', 'aria-haspopup': 'true', 'aria-expanded': 'false', 'aria-controls': 'prof-menu', 'aria-label': 'Профиль' + (name ? ': ' + name : ''), onclick: (e) => { e.stopPropagation(); menuOpen = !menuOpen; menu.hidden = !menuOpen; btn.setAttribute('aria-expanded', String(menuOpen)); if (menuOpen) menu.querySelector('a').focus(); } },
        avatarEl('', auth.user && auth.user.initials, auth.user && auth.user.avatar_v), name ? h('span', { class: 'prof-name' }, short(name, 22)) : null);
      const menu = h('div', { class: 'prof-menu', id: 'prof-menu', hidden: true, role: 'menu' },
        h('a', { href: '/account/', role: 'menuitem' }, 'Личный кабинет'),
        ...adminLinks().map((l) => h('a', { href: l.href, role: 'menuitem', ...(l.ext ? { target: '_blank', rel: 'noopener' } : {}) }, l.text)),
        h('button', { type: 'button', role: 'menuitem', onclick: () => doLogout() }, 'Выйти'));
      menu.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeMenu(); btn.focus(); } });
      slot.replaceChildren(btn, menu);
    }
  }
  if (mslot) {
    if (auth.status === 'auth') mslot.replaceChildren(h('a', { href: '/account/' }, 'Личный кабинет'), ...adminLinks().map((l) => h('a', { href: l.href, ...(l.ext ? { target: '_blank', rel: 'noopener' } : {}) }, l.text)), h('button', { class: 'mnav-out', type: 'button', onclick: () => doLogout() }, 'Выйти'));
    else if (auth.status === 'anon') mslot.replaceChildren(h('button', { class: 'mnav-in', type: 'button', onclick: () => { const m = document.getElementById('mnav'); if (m) m.hidden = true; openLogin(); } }, 'Войти'));
    else mslot.replaceChildren();
  }
}
async function doLogout() {
  closeMenu();
  const ok = await logout();
  if (!ok) toast('Не удалось выйти. Проверьте соединение и повторите.', 'error');
}
document.addEventListener('click', (e) => { if (menuOpen && !e.target.closest('#hdr-auth')) closeMenu(); });

// ───── окно входа ─────
let modal = null, attempt = 0, current = null, lastFocus = null;
const MSG = {
  net: 'Нет соединения с сервером. Проверьте интернет и попробуйте ещё раз.',
  rate: 'Слишком много попыток входа. Подождите несколько минут и попробуйте снова.',
  down: 'Вход через Telegram сейчас недоступен. Попробуйте позже.',
  fail: 'Не удалось выполнить вход. Попробуйте ещё раз.',
  denied: 'Вход отклонён: выбрано неверное число или вы отказались. Начните вход заново.',
  expired: 'Время подтверждения истекло. Начните вход заново.',
  blocked: 'Вход для этого аккаунта недоступен.',
};
function focusables() { return [...modal.querySelectorAll('button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])')].filter((el) => !el.hidden && el.offsetParent !== null); }
function onKey(e) {
  if (e.key === 'Escape') { e.preventDefault(); closeLogin(); return; }
  if (e.key !== 'Tab') return;
  const f = focusables(); if (!f.length) return;
  const first = f[0], last = f[f.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}
// null/undefined/false не должны попадать в DOM: replaceChildren превращает null в текст «null»
function setView(...nodes) { const box = modal.querySelector('.modal-body'); box.replaceChildren(...nodes.filter((n) => n !== null && n !== undefined && n !== false)); const t = modal.querySelector('[data-autofocus]'); if (t) t.focus(); }
const title = (t) => h('h2', { id: 'login-title' }, t);

export function openLogin() {
  if (auth.status === 'auth') return;
  if (modal) return;
  lastFocus = document.activeElement;
  modal = h('div', { class: 'modal-ov', onclick: (e) => { if (e.target === modal) closeLogin(); } },
    h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'login-title' },
      h('button', { class: 'modal-x', type: 'button', 'aria-label': 'Закрыть', onclick: () => closeLogin() }, '✕'),
      h('div', { class: 'modal-body' })));
  document.body.append(modal); document.body.classList.add('no-scroll');
  modal.addEventListener('keydown', onKey);
  viewStart();
}
// Какие способы входа включены на сервере (почта включается отдельно). Ошибка сети = только Telegram.
let options = null, optionsAt = 0;
async function loadOptions() {
  if (options && Date.now() - optionsAt < 60000) return options;
  const r = await call('GET', '/api/web/auth/options');
  options = r.status === 200 && r.data ? { telegram: true, email: !!r.data.email } : { telegram: true, email: false }; optionsAt = Date.now();
  return options;
}
function viewStart(err) {
  const btn = h('button', { class: 'btn btn-y btn-block', type: 'button', 'data-autofocus': '' }, ico('tg'), 'Войти через Telegram');
  btn.addEventListener('click', () => { if (btn.disabled) return; btn.disabled = true; btn.setAttribute('aria-busy', 'true'); btn.lastChild.textContent = 'Подождите…'; startLogin(); });
  setView(title('Вход в TaxiRent'),
    h('p', { class: 'modal-p' }, 'Войдите, чтобы размещать автомобили и управлять своими объявлениями.'),
    err ? h('p', { class: 'modal-err', role: 'alert' }, err) : null, btn,
    options && options.email ? h('div', { class: 'btn-or' }, 'или') : null,
    options && options.email ? h('button', { class: 'btn btn-line btn-block', type: 'button', 'data-login-email': '', onclick: () => viewEmail() }, ico('mail'), 'По электронной почте') : null,
    h('p', { class: 'modal-note' }, options && options.email ? 'Через Telegram аккаунт создаётся автоматически. Для новой почты вы сами выберете: создать аккаунт или войти в существующий.' : 'При первом входе аккаунт создастся автоматически.'));
  if (!options || Date.now() - optionsAt >= 60000) loadOptions().then((o) => { if (modal && o.email && !current && !emailFlow && !modal.querySelector('[data-login-email]') && modal.querySelector('#login-title') && modal.querySelector('#login-title').textContent === 'Вход в TaxiRent') viewStart(err); });
}
let emailFlow = null;
function viewEmail() {
  endEmail(); cancelCurrent();
  const box = h('div', { class: 'em-box' }); const t = h('h2', { id: 'login-title' }, 'Вход по электронной почте');
  setView(t, box);
  emailFlow = mountEmailFlow(box, { mode: 'login', startPath: '/api/web/auth/email/start', setTitle: (x) => { t.textContent = x; }, onBack: () => { endEmail(); viewStart(); },
    onLogin: () => { endEmail(); closeLogin(true); track('login', { method: 'email' }); checkSession(true); } });
}
function endEmail() { if (emailFlow) { const f = emailFlow; emailFlow = null; f.destroy(); } }
// Устаревшие запросы прежней попытки обрываются: браузер не применит Set-Cookie ответа, который пришёл бы после новой попытки.
let startCtl = null;
const abortStart = () => { if (startCtl) { startCtl.abort(); startCtl = null; } };
async function startLogin() {
  const my = ++attempt; current = null; abortStart();
  const ctl = startCtl = new AbortController();
  let r; try { r = await postJson('/api/web/auth/challenge', { signal: ctl.signal }); } catch { return; }      // прервано: попытка заменена или окно закрыто
  if (startCtl === ctl) startCtl = null;
  if (my !== attempt || !modal) return;
  if (r.net) return viewStart(MSG.net);
  if (r.status === 429) return viewStart(MSG.rate);
  if (r.status === 503) return viewStart(MSG.down);
  if (r.status !== 201 || !r.data) return viewStart(MSG.fail);
  const d = r.data;
  current = { my, id: d.challenge_id, deadline: Date.now() + d.expires_in * 1000, interval: Math.max(1, d.poll_interval || 2) * 1000, timer: null, tick: null, busy: false, ctl: new AbortController() };
  viewWait(d); schedulePoll(current, current.interval);
}
function viewWait(d) {
  const cd = h('span', { class: 'count', 'aria-hidden': 'true' });
  const live = h('span', { class: 'sr-only', role: 'status' }, 'Ожидаем подтверждения');
  const c = current;
  const upd = () => { const s = Math.max(0, Math.ceil((c.deadline - Date.now()) / 1000)); cd.textContent = `Осталось ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; if (s === 0 && c === current) { endWait(); viewStart(MSG.expired); } };
  upd(); c.tick = setInterval(upd, 1000);
  setView(title('Подтвердите вход в Telegram'),
    h('div', { class: 'matchnum', 'aria-label': 'Число для подтверждения: ' + d.match_number }, String(d.match_number)),
    h('p', { class: 'modal-p' }, 'Откройте бота TaxiRent и выберите это число, чтобы подтвердить вход.'),
    h('a', { class: 'btn btn-y btn-block', href: d.deep_link, target: '_blank', rel: 'noopener', 'data-autofocus': '' }, ico('tg'), 'Открыть Telegram'),
    h('p', { class: 'modal-wait' }, h('i', { class: 'spin', 'aria-hidden': 'true' }), 'Ожидаем подтверждения…', live),
    cd,
    h('button', { class: 'btn btn-line btn-block', type: 'button', onclick: () => { cancelCurrent(); viewStart(); } }, 'Отменить'));
}
function endWait() { if (current) { clearTimeout(current.timer); clearInterval(current.tick); current.ctl.abort(); } current = null; attempt++; }
function schedulePoll(c, ms) { clearTimeout(c.timer); c.timer = setTimeout(() => pollNow(c), ms); }
async function pollNow(c) {
  if (c !== current || c.busy || !modal) return;
  c.busy = true;
  let r; try { r = await postJson(`/api/web/auth/challenge/${encodeURIComponent(c.id)}/poll`, { signal: c.ctl.signal }); } catch { c.busy = false; return; }   // оборван: попытка отменена или заменена
  c.busy = false;
  if (c !== current || !modal) return;                 // результат устаревшего или отменённого входа игнорируется
  const st = r.data && r.data.status;
  if (r.status === 200 && st === 'ok') { endWait(); closeLogin(true); track('login', { method: 'telegram' }); await checkSession(true); return; }
  if (r.status === 200 && st === 'pending') return schedulePoll(c, c.interval);
  if (r.status === 429) return schedulePoll(c, c.interval * 3);
  if (r.net || r.status >= 500) { const n = modal.querySelector('.modal-wait'); if (n) n.firstChild.nextSibling.textContent = 'Нет связи, пробуем снова…'; return schedulePoll(c, c.interval * 2); }
  endWait();
  if (st === 'denied') return viewStart(MSG.denied);
  if (st === 'expired') return viewStart(MSG.expired);
  if (r.status === 403) return viewStart(MSG.blocked);
  viewStart(MSG.expired);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && current) pollNow(current); });   // возврат из Telegram на мобильном
window.addEventListener('focus', () => { if (current) pollNow(current); });
function cancelCurrent() {
  const c = current; endWait();
  if (c) fetch(`/api/web/auth/challenge/${encodeURIComponent(c.id)}/cancel`, { method: 'POST', headers: HDR, credentials: 'same-origin', body: '{}', keepalive: true }).catch(() => {});
}
export function closeLogin(done = false) {
  if (!modal) return;
  abortStart(); endEmail();
  if (!done) cancelCurrent();
  modal.remove(); modal = null; document.body.classList.remove('no-scroll');
  if (lastFocus && document.contains(lastFocus)) lastFocus.focus(); lastFocus = null;
}

// ───── обязательный контактный телефон при новой регистрации ─────
// Окно нельзя закрыть без ввода (только «Выйти»); состояние хранит сервер, поэтому после обновления страницы и повторного входа оно возвращается.
let gate = null;
export function normalizePhone(raw) {
  const s = String(raw || '').trim(); if (!s) return null;
  if (/[^\d\s()+\-.]/.test(s) || (s.includes('+') && !s.startsWith('+'))) return null;
  const d = s.replace(/\D/g, '');
  if (s.startsWith('+')) return d.length >= 8 && d.length <= 15 && d[0] !== '0' && !(d[0] === '7' && d.length !== 11) ? '+' + d : null;
  if (d.length === 11 && (d[0] === '8' || d[0] === '7')) return '+7' + d.slice(1);
  if (d.length === 10) return '+7' + d;
  return null;
}
function contactGate() {
  const need = auth.status === 'auth' && auth.user && auth.user.registration === 'pending';
  if (!need) { if (gate) { gate.remove(); gate = null; if (!modal) document.body.classList.remove('no-scroll'); } return; }
  if (gate) return;
  if (modal) closeLogin(true);
  const inp = h('input', { id: 'reg-phone', type: 'tel', inputmode: 'tel', autocomplete: 'tel', maxlength: '24', placeholder: '+7 700 123 45 67', 'data-autofocus': '', 'aria-describedby': 'reg-phone-cap', 'aria-label': 'Контактный телефон' });
  const err = h('p', { class: 'modal-err', role: 'alert', hidden: true });
  const go = h('button', { class: 'btn btn-y btn-block', type: 'submit' }, 'Продолжить');
  const out = h('button', { class: 'btn btn-line btn-block', type: 'button' }, 'Выйти');
  const form = h('form', { class: 'em-form', novalidate: true },
    h('label', { for: 'reg-phone', class: 'cab-lbl' }, 'Контактный телефон *'), inp,
    h('p', { class: 'modal-note', id: 'reg-phone-cap' }, 'Для связи. Номер не используется для входа и не публикуется при регистрации.'), err, go, out);
  const say = (t) => { err.textContent = t; err.hidden = false; inp.setAttribute('aria-invalid', 'true'); inp.focus(); };
  form.addEventListener('submit', async (e) => {
    e.preventDefault(); if (go.disabled) return; err.hidden = true; inp.removeAttribute('aria-invalid');
    const v = inp.value.trim();
    if (!v) return say('Укажите контактный телефон');
    const n = normalizePhone(v); if (!n) return say('Проверьте номер: например, +7 700 123 45 67');
    go.disabled = true; go.textContent = 'Сохраняем…';
    let r; try { r = await fetch('/api/web/me/registration/contact', { method: 'POST', headers: { ...HDR, 'Content-Type': 'application/json' }, credentials: 'same-origin', cache: 'no-store', body: JSON.stringify({ phone: v }) }); } catch { r = null; }
    go.disabled = false; go.textContent = 'Продолжить';
    if (!r) return say('Нет соединения с сервером. Попробуйте ещё раз.');
    if (r.status === 200 || r.status === 409) { if (r.status === 200) track('sign_up', { method: 'site' }); await checkSession(true); return; }
    let d = null; try { d = await r.json(); } catch { /* пусто */ }
    if (r.status === 401) { await checkSession(true); return; }
    say(r.status === 422 && d && d.message ? d.message : 'Не удалось сохранить номер. Попробуйте ещё раз.');
  });
  out.addEventListener('click', async () => { out.disabled = true; await logout(); });
  gate = h('div', { class: 'modal-ov modal-lock' }, h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'reg-title' }, h('div', { class: 'modal-body' }, h('h2', { id: 'reg-title' }, 'Остался один шаг'),
    h('p', { class: 'modal-p' }, 'Укажите номер телефона для связи с вами по объявлениям и поддержкой.'), form)));
  gate.addEventListener('keydown', (e) => { if (e.key === 'Escape') e.preventDefault(); if (e.key === 'Tab') { const f = [...gate.querySelectorAll('input,button:not([disabled])')]; if (!f.length) return; const a = f[0], z = f[f.length - 1]; if (e.shiftKey && document.activeElement === a) { e.preventDefault(); z.focus(); } else if (!e.shiftKey && document.activeElement === z) { e.preventDefault(); a.focus(); } } });
  document.body.append(gate); document.body.classList.add('no-scroll'); inp.focus();
}

// ───── привязка способа входа из кабинета (почта или Telegram) ─────
let linkDlg = null, linkDone = null;
export function closeLinkDialog() { if (!linkDlg) return; const d = linkDlg; linkDlg = null; if (d.stop) d.stop(); d.el.remove(); if (!modal && !gate) document.body.classList.remove('no-scroll'); if (d.prev && document.contains(d.prev)) d.prev.focus(); }
export function openLinkDialog(kind, onDone, opts = {}) {
  if (linkDlg) return;
  const place = !!opts.place;
  const t = h('h2', { id: 'link-title' }, place ? 'Сначала подключите Telegram' : kind === 'email' ? 'Добавить почту' : kind === 'password' ? (opts.hasPassword ? 'Изменить пароль' : 'Задать пароль') : 'Подключить Telegram'); const body = h('div', { class: 'modal-body' });
  const el = h('div', { class: 'modal-ov', onclick: (e) => { if (e.target === el) closeLinkDialog(); } }, h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'link-title' },
    h('button', { class: 'modal-x', type: 'button', 'aria-label': 'Закрыть', onclick: () => closeLinkDialog() }, '✕'), t, body));
  el.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); closeLinkDialog(); } if (e.key === 'Tab') { const f = [...el.querySelectorAll('button:not([disabled]), a[href], input:not([disabled])')].filter((x) => !x.hidden && x.offsetParent !== null); if (!f.length) return; const a = f[0], z = f[f.length - 1]; if (e.shiftKey && document.activeElement === a) { e.preventDefault(); z.focus(); } else if (!e.shiftKey && document.activeElement === z) { e.preventDefault(); a.focus(); } } });
  linkDlg = { el, prev: document.activeElement, stop: null }; document.body.append(el); document.body.classList.add('no-scroll');
  const fin = () => {
    if (!place) { closeLinkDialog(); if (onDone) onDone(); return; }
    checkSession(true); if (onDone) onDone();
    t.textContent = 'Telegram подключён';
    body.replaceChildren(h('p', { class: 'modal-p' }, 'Теперь объявления, размещённые через бота, появятся в этом же кабинете. Можно продолжить размещение.'),
      h('a', { class: 'btn btn-y btn-block', href: BOT_URL, target: '_blank', rel: 'noopener', 'data-autofocus': '', 'data-place-continue': '', 'data-keep-href': '', onclick: () => setTimeout(closeLinkDialog, 0) }, 'Продолжить размещение'),
      h('button', { class: 'btn btn-line btn-block', type: 'button', onclick: () => closeLinkDialog() }, 'Закрыть'));
    body.querySelector('[data-autofocus]').focus();
  };
  if (place) {
    body.replaceChildren(h('p', { class: 'modal-p' }, 'Объявления размещаются через Telegram-бота. Чтобы они появились в этом же кабинете, подключите Telegram к своему аккаунту.'),
      h('button', { class: 'btn btn-y btn-block', type: 'button', 'data-autofocus': '', 'data-place-link': '', onclick: () => linkTelegram(body, linkDlg, fin) }, ico('tg'), 'Подключить Telegram'),
      h('button', { class: 'btn btn-line btn-block', type: 'button', onclick: () => closeLinkDialog() }, 'Отмена'),
      h('p', { class: 'modal-note' }, 'Аккаунты не объединяются автоматически: подключается только Telegram, который вы подтвердите в боте.'));
    body.querySelector('[data-autofocus]').focus(); return;
  }
  if (kind === 'password') {
    const f = mountPasswordSet(body, { hasPassword: !!opts.hasPassword, onDone: fin, onClose: () => closeLinkDialog() });
    linkDlg.stop = () => f.destroy(); return;
  }
  if (kind === 'email') {
    const f = mountEmailFlow(body, { mode: 'link', startPath: '/api/web/auth/email/link/start', setTitle: (x) => { t.textContent = x; }, onLinked: fin, onLogin: fin });
    linkDlg.stop = () => f.destroy();
  } else linkTelegram(body, linkDlg, fin);
}
async function linkTelegram(body, dlg, fin) {
  let id = null, timer = null, dead = false;
  dlg.stop = () => { dead = true; clearTimeout(timer); if (id) fetch(`/api/web/auth/telegram/link/${encodeURIComponent(id)}/cancel`, { method: 'POST', headers: HDR, credentials: 'same-origin', body: '{}', keepalive: true }).catch(() => {}); };
  const conflict = () => { if (dead) return; id = null; body.replaceChildren(
    h('p', { class: 'modal-err', role: 'alert' }, 'Этот Telegram уже связан с другим аккаунтом TaxiRent. Аккаунты автоматически не объединяются, данные не переносятся.'),
    h('p', { class: 'modal-p' }, 'Чтобы продолжить в исходном аккаунте: выйдите и войдите через Telegram. Почту можно будет добавить там, в разделе «Способы входа».'),
    h('button', { class: 'btn btn-y btn-block', type: 'button', 'data-autofocus': '', onclick: async () => { closeLinkDialog(); if (await logout()) openLogin(); } }, 'Выйти и войти через Telegram'),
    h('button', { class: 'btn btn-line btn-block', type: 'button', onclick: () => closeLinkDialog() }, 'Закрыть')); const f = body.querySelector('[data-autofocus]'); if (f) f.focus(); };
  const fail = (m) => { if (dead) return; body.replaceChildren(h('p', { class: 'modal-err', role: 'alert' }, m), h('button', { class: 'btn btn-line btn-block', type: 'button', onclick: () => closeLinkDialog() }, 'Закрыть')); };
  const r = await postJson('/api/web/auth/telegram/link/start');
  if (dead) return;
  if (r.net) return fail(MSG.net);
  if (r.status === 403) return fail('Для безопасности войдите в кабинет заново и повторите.');
  if (r.status === 409) return fail('Telegram уже подключён к вашему аккаунту.');
  if (r.status === 429) return fail(MSG.rate);
  if (r.status !== 201 || !r.data) return fail('Не удалось начать подключение. Попробуйте ещё раз.');
  const d = r.data; id = d.challenge_id; const until = Date.now() + d.expires_in * 1000, step = Math.max(1, d.poll_interval || 2) * 1000;
  body.replaceChildren(h('div', { class: 'matchnum', 'aria-label': 'Число для подтверждения: ' + d.match_number }, String(d.match_number)),
    h('p', { class: 'modal-p' }, 'Откройте бота TaxiRent и выберите это число. Telegram будет подключён к вашему аккаунту.'),
    h('a', { class: 'btn btn-y btn-block', href: d.deep_link, target: '_blank', rel: 'noopener', 'data-autofocus': '' }, ico('tg'), 'Открыть Telegram'),
    h('p', { class: 'modal-wait' }, h('i', { class: 'spin', 'aria-hidden': 'true' }), 'Ожидаем подтверждения…'),
    h('button', { class: 'btn btn-line btn-block', type: 'button', onclick: () => closeLinkDialog() }, 'Отменить'));
  const poll = async () => {
    if (dead) return;
    if (Date.now() > until) { id = null; return fail(MSG.expired); }
    const p = await postJson(`/api/web/auth/telegram/link/${encodeURIComponent(id)}/poll`); if (dead) return;
    const st = p.data && p.data.status;
    if (p.status === 200 && st === 'ok') { id = null; return fin(); }
    if (p.status === 200 && st === 'pending') { timer = setTimeout(poll, step); return; }
    if (p.net || p.status >= 500 || p.status === 429) { timer = setTimeout(poll, step * 2); return; }
    id = null;
    if (st === 'conflict' || p.status === 409) return conflict();
    if (st === 'denied') return fail(MSG.denied);
    fail(MSG.expired);
  };
  timer = setTimeout(poll, step);
}

// ───── ссылки на бота: пользователь только с почтой не получает прямой адрес бота ─────
// Обычный /start в боте при ещё не привязанном Telegram создал бы второго владельца. Поэтому, пока вход пользователя не подтверждён
// (загрузка, ошибка проверки) и пока он вошёл только по почте, у ВСЕХ ссылок на бота href заменён на внутреннюю страницу сайта
// (Ctrl/Cmd+click, средняя кнопка, «открыть в новой вкладке», копирование адреса и перетаскивание не ведут в бот).
// Гость и пользователь с привязанным Telegram получают обычную ссылку.
const norm = (u) => String(u || '').replace(/\/$/, '');
const PLACE = '/account/?place=1';
const emailOnly = () => auth.status === 'auth' && !!auth.user && auth.user.has_telegram === false;
const botLocked = () => auth.status === 'loading' || auth.unsure || emailOnly() || (auth.status === 'auth' && !auth.user);
// Единый маркер: data-bot-href хранит настоящий адрес бота, href в исходном HTML и в генераторе кнопок — внутренний PLACE.
// Прямой адрес возвращается только когда это достоверно безопасно (подтверждённый гость или связанный Telegram).
const BOT_SEL = `a[data-bot-href], a[href="${BOT_URL}"], a[href="${BOT_URL}/"]`;
function guardBotLinks() {
  const want = botLocked() ? PLACE : BOT_URL;
  for (const a of document.querySelectorAll(BOT_SEL)) {
    if (a.hasAttribute('data-keep-href')) continue;
    if (!a.hasAttribute('data-bot-href')) a.setAttribute('data-bot-href', BOT_URL);
    if (a.getAttribute('href') !== want) a.setAttribute('href', want);          // идемпотентно: повторный запуск ничего не меняет, петли мутаций нет
  }
}
let guardQueued = false;
const guardSoon = () => { if (guardQueued) return; guardQueued = true; queueMicrotask(() => { guardQueued = false; guardBotLinks(); }); };
if (typeof MutationObserver === 'function') new MutationObserver(guardSoon).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['href'] });   // динамические карточки и подмена href у существующего узла
guardBotLinks();
window.addEventListener('online', () => { if (auth.unsure) checkSession(true); });
/** Открыть бота в новой вкладке. Без 'noopener' в features (с ним window.open всегда возвращает null): opener обнуляем вручную; location.href — только если вкладку реально заблокировали. */
const goBot = () => { const w = window.open(BOT_URL, '_blank'); if (w) { try { w.opener = null; } catch { /* нечего */ } } else location.href = BOT_URL; };
function openRetryDialog(retry) {
  if (linkDlg) closeLinkDialog();
  const t = h('h2', { id: 'link-title' }, 'Не удалось проверить вход');
  const body = h('div', { class: 'modal-body' }, h('p', { class: 'modal-p' }, 'Проверьте соединение и повторите. Пока вход не подтверждён, в бота мы вас не перенаправляем.'),
    h('button', { class: 'btn btn-y btn-block', type: 'button', 'data-autofocus': '', 'data-retry': '', onclick: () => { closeLinkDialog(); retry(); } }, 'Повторить'),
    h('button', { class: 'btn btn-line btn-block', type: 'button', onclick: () => closeLinkDialog() }, 'Закрыть'));
  const el = h('div', { class: 'modal-ov', onclick: (e) => { if (e.target === el) closeLinkDialog(); } }, h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'link-title' },
    h('button', { class: 'modal-x', type: 'button', 'aria-label': 'Закрыть', onclick: () => closeLinkDialog() }, '✕'), t, body));
  el.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); closeLinkDialog(); } });
  linkDlg = { el, prev: document.activeElement, stop: null }; document.body.append(el); document.body.classList.add('no-scroll');
  const f = body.querySelector('[data-autofocus]'); if (f) f.focus();
}
/** Достоверная проверка, затем действие. Ошибка проверки — диалог с повтором, переход в бот не выполняется; намерение сохраняется в retry. */
async function placeFlow(onGo) {
  await checkSession(true);
  if (auth.unsure || auth.status === 'loading') { openRetryDialog(() => placeFlow(onGo)); return; }
  if (auth.user && auth.user.registration === 'pending') return;
  if (emailOnly()) openLinkDialog('telegram', null, { place: true }); else onGo();
}
document.addEventListener('click', (e) => {
  if (e.defaultPrevented || e.button > 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
  if (!a || a.hasAttribute('data-keep-href') || !a.hasAttribute('data-bot-href')) return;
  if (!botLocked() && a.getAttribute('href') === BOT_URL) return;     // подтверждённый гость / связанный: обычная ссылка
  e.preventDefault();
  if (emailOnly()) { openLinkDialog('telegram', null, { place: true }); return; }
  placeFlow(goBot);
}, true);
// Переход по внутренней ссылке (новая вкладка, Ctrl+click, JS загрузился поздно): проверяем сессию при открытии.
async function placeEntry() {
  if (!/[?&]place=1(?:&|$)/.test(location.search)) return;
  history.replaceState(null, '', location.pathname + location.hash);
  await placeFlow(() => location.replace(BOT_URL));
}

// ───── запуск ─────
function init() {
  renderHeader();
  document.querySelectorAll('[data-login]').forEach((b) => b.addEventListener('click', () => openLogin()));
  checkSession().then(placeEntry);
  window.addEventListener('pageshow', (e) => { if (e.persisted) { setState('loading'); checkSession(true); } });   // «назад» из bfcache: приватные данные не показываются без проверки
}
init();
