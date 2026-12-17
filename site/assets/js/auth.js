// Вход на сайте через Telegram-бота. Токены живут только в HttpOnly-cookie и недоступны этому коду;
// здесь нет ни localStorage, ни sessionStorage, ни IndexedDB. Имена вставляются через textContent.
import { h } from './ui.js';

const HDR = { 'X-Requested-With': 'taxirent-web', Accept: 'application/json' };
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
export const auth = { status: hasHint() ? 'loading' : 'anon', user: null };      // loading | anon | auth
const listeners = new Set();
export const onAuth = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
const bc = typeof BroadcastChannel === 'function' ? new BroadcastChannel('taxirent-auth') : null;
function setState(status, user = null, fromPeer = false) {
  const changed = auth.status !== status;
  auth.status = status; auth.user = user;
  renderHeader(); listeners.forEach((fn) => fn(auth));
  if (changed && !fromPeer && bc && status !== 'loading') bc.postMessage(status);
}
if (bc) bc.onmessage = (e) => { if (e.data === 'auth' || e.data === 'anon') checkSession(true); };

let refreshing = null;
/** Одно обновление на вкладку; без повторов по кругу: после неудачи — выход из «авторизован». */
export function refreshOnce() {
  refreshing ||= postJson('/api/web/auth/refresh').then((r) => r.status === 200).finally(() => { setTimeout(() => { refreshing = null; }, 0); });
  return refreshing;
}
let checking = null;
export function checkSession(force = false) {
  if (checking && !force) return checking;
  checking = (async () => {
    if (!hasHint()) { setState('anon'); return auth; }
    let r = await call('GET', '/api/web/session');
    if (r.net) { if (auth.status === 'loading') setState('anon'); return auth; }
    if (r.status === 200 && !r.data.authenticated) {
      if (await refreshOnce()) r = await call('GET', '/api/web/session');
    }
    if (r.status === 200 && r.data.authenticated) setState('auth', r.data.user); else setState('anon');
    return auth;
  })().finally(() => { checking = null; });
  return checking;
}
/** GET приватного ресурса с одним обновлением сессии при 401. */
export async function authedGet(path) {
  let r = await call('GET', path);
  if (r.status === 401 && await refreshOnce()) r = await call('GET', path);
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
        h('span', { class: 'avatar', 'aria-hidden': 'true' }, (auth.user && auth.user.initials) || 'T'), name ? h('span', { class: 'prof-name' }, short(name, 22)) : null);
      const menu = h('div', { class: 'prof-menu', id: 'prof-menu', hidden: true, role: 'menu' },
        h('a', { href: '/account/', role: 'menuitem' }, 'Личный кабинет'),
        h('button', { type: 'button', role: 'menuitem', onclick: () => doLogout() }, 'Выйти'));
      menu.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeMenu(); btn.focus(); } });
      slot.replaceChildren(btn, menu);
    }
  }
  if (mslot) {
    if (auth.status === 'auth') mslot.replaceChildren(h('a', { href: '/account/' }, 'Личный кабинет'), h('button', { class: 'mnav-out', type: 'button', onclick: () => doLogout() }, 'Выйти'));
    else if (auth.status === 'anon') mslot.replaceChildren(h('button', { class: 'mnav-in', type: 'button', onclick: () => { const m = document.getElementById('mnav'); if (m) m.hidden = true; openLogin(); } }, 'Войти'));
    else mslot.replaceChildren();
  }
}
async function doLogout() {
  closeMenu();
  const ok = await logout();
  if (!ok) { const t = h('div', { class: 'toast', role: 'alert' }, 'Не удалось выйти. Проверьте соединение и повторите.'); document.body.append(t); setTimeout(() => t.remove(), 3500); }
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
function viewStart(err) {
  const btn = h('button', { class: 'btn btn-y btn-block', type: 'button', 'data-autofocus': '' }, ico('tg'), 'Войти через Telegram');
  btn.addEventListener('click', () => { if (btn.disabled) return; btn.disabled = true; btn.setAttribute('aria-busy', 'true'); btn.lastChild.textContent = 'Подождите…'; startLogin(); });
  setView(title('Вход в TaxiRent'),
    h('p', { class: 'modal-p' }, 'Войдите, чтобы размещать автомобили и управлять своими объявлениями.'),
    err ? h('p', { class: 'modal-err', role: 'alert' }, err) : null, btn,
    h('p', { class: 'modal-note' }, 'При первом входе аккаунт создастся автоматически.'));
}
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
  if (r.status === 200 && st === 'ok') { endWait(); closeLogin(true); await checkSession(true); return; }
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
  abortStart();
  if (!done) cancelCurrent();
  modal.remove(); modal = null; document.body.classList.remove('no-scroll');
  if (lastFocus && document.contains(lastFocus)) lastFocus.focus(); lastFocus = null;
}

// ───── запуск ─────
function init() {
  renderHeader();
  document.querySelectorAll('[data-login]').forEach((b) => b.addEventListener('click', () => openLogin()));
  checkSession();
  window.addEventListener('pageshow', (e) => { if (e.persisted) { setState('loading'); checkSession(true); } });   // «назад» из bfcache: приватные данные не показываются без проверки
}
init();
