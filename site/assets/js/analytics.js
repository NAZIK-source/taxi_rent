// Google Analytics 4 — только с согласия посетителя. Без рекламных функций, без Яндекса, без персональных данных.
// Правила: (1) скрипт Google не загружается и ничего не отправляется, пока нет согласия; (2) отказ и смена решения доступны в подвале и в политике;
// (3) уходят только события из белого списка и только перечисленные параметры; (4) собирается трафик ТОЛЬКО с боевого домена,
// без автотестов, отладочной сборки Android и при включённом «Не отслеживать»/GPC.
const GA_ID = 'G-CHHDME8CWG';
const HOST = 'taxirent.kz';
const KEY = 'tr_analytics_consent';                          // 'granted' | 'denied'
const TEST = window.__TR_ANALYTICS_TEST;                      // только для автотестов вне боевого домена: подменяет адрес скрипта на локальную заглушку

const allowedEnv = () => {
  if (TEST && location.hostname !== HOST && typeof TEST.src === 'string') return true;
  if (location.hostname !== HOST || navigator.webdriver) return false;
  if (/TaxiRentDiag/.test(navigator.userAgent)) return false;                       // отладочная сборка Android
  if (navigator.doNotTrack === '1' || navigator.globalPrivacyControl === true) return false;
  return true;
};
const read = () => { try { const v = localStorage.getItem(KEY); return v === 'granted' || v === 'denied' ? v : null; } catch { return null; } };
const write = (v) => { try { localStorage.setItem(KEY, v); } catch { /* хранилище недоступно: решение действует до закрытия страницы */ mem = v; } };
let mem = null;
const consent = () => read() || mem;

// Параметры: белый список по событиям; значения — короткие безопасные строки/числа.
// Свободный текст пользователя в GA не уходит никогда: название объявления не отправляется вообще, method — из закрытого списка,
// item_id — только число, city — slug города из справочника, search_term — только марка/модель, ПОДТВЕРЖДЁННЫЕ справочником каталога (это проверяет cars.js,
// здесь — вторая, независимая защита: только буквы/цифры/пробел/дефис/точка, ≤ 40 символов, не больше 5 цифр суммарно; телефоны, имена с «()», токены не проходят).
const ALLOWED = {
  page_view: [], login: ['method'], sign_up: ['method'], view_item: ['item_id'], search: ['search_term', 'city'],
  contact_click: ['method', 'item_id'], listing_created: ['item_id'], generate_lead: ['item_id'],
};
const METHODS = ['telegram', 'email', 'site', 'call', 'whatsapp'];
const cleanVal = (k, v) => {
  if (v === undefined || v === null) return null;
  const raw = String(v);
  if (k === 'item_id') return /^[0-9]{1,12}$/.test(raw) ? raw : null;
  if (k === 'method') return METHODS.includes(raw) ? raw : null;
  if (k === 'city') return /^[a-z][a-z0-9-]{1,30}$/.test(raw) ? raw : null;
  if (k === 'search_term') {
    const t = raw.replace(/\s+/g, ' ').trim();
    if (!t || t.length > 40 || !/^[\p{L}\p{N} .+-]+$/u.test(t) || (t.match(/[0-9]/g) || []).length > 5) return null;
    return t;
  }
  return null;
};
// Заголовок страницы для GA — фиксированный по типу страницы: настоящий <title> может содержать пользовательский текст (марка/модель из объявления).
const TITLES = { '/': 'Главная', '/cars/': 'Каталог автомобилей', '/car/': 'Карточка автомобиля', '/place/': 'Размещение объявления', '/account/': 'Личный кабинет',
  '/privacy/': 'Политика конфиденциальности', '/terms/': 'Условия использования', '/delete-account/': 'Удаление аккаунта' };
const safeTitle = () => TITLES[location.pathname] || 'TaxiRent';
const safeLocation = () => {
  const id = location.pathname === '/car/' ? new URLSearchParams(location.search).get('id') : null;
  return location.origin + location.pathname + (id && /^[0-9]{1,12}$/.test(id) ? `?id=${id}` : '');   // остальные параметры адреса (фильтры, токены) не уходят
};

let loaded = false, active = false;                       // loaded — gtag.js подключён на этой странице; active — сбор сейчас разрешён
const once = new Set();
function gtag() { (window.dataLayer = window.dataLayer || []).push(arguments); }

function load() {
  if (loaded) { resume(); return; }
  loaded = true; active = true;
  window['ga-disable-' + GA_ID] = false;
  window.dataLayer = window.dataLayer || [];
  gtag('consent', 'default', { analytics_storage: 'denied', ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied' });
  gtag('consent', 'update', { analytics_storage: 'granted' });
  gtag('set', 'ads_data_redaction', true);
  gtag('set', { page_location: safeLocation(), page_referrer: '', page_title: safeTitle() });          // действует на ВСЕ события, в т.ч. автоматические (page_view, view_search_results): без query, токенов и referrer
  gtag('js', new Date());
  gtag('config', GA_ID, {
    allow_google_signals: false, allow_ad_personalization_signals: false,
    cookie_flags: 'SameSite=Lax;Secure', page_location: safeLocation(), page_referrer: '', page_title: safeTitle(),
  });
  const s = document.createElement('script'); s.async = true; s.referrerPolicy = 'no-referrer';
  s.src = TEST && location.hostname !== HOST ? TEST.src : 'https://www.googletagmanager.com/gtag/js?id=' + encodeURIComponent(GA_ID);
  document.head.append(s);
}
/** Повторное согласие на уже загруженной странице: снимаем блокировку и возвращаем analytics_storage; тег не подключаем второй раз, page_view не повторяем. */
function resume() {
  active = true; window['ga-disable-' + GA_ID] = false;
  gtag('consent', 'update', { analytics_storage: 'granted' });
}
function stop() {
  active = false;
  window['ga-disable-' + GA_ID] = true;
  if (loaded) gtag('consent', 'update', { analytics_storage: 'denied' });
  for (const n of document.cookie.split(';').map((c) => c.split('=')[0].trim()).filter((n) => n === '_ga' || n.startsWith('_ga_'))) {
    for (const d of [location.hostname, '.' + location.hostname]) document.cookie = `${n}=; Max-Age=0; path=/; domain=${d}`;
    document.cookie = `${n}=; Max-Age=0; path=/`;
  }
}

/** Отправка события. Без согласия и вне боевого домена — ничего не происходит. `key` — защита от повторов в рамках страницы. */
export function track(name, params = {}, key = '') {
  if (!allowedEnv() || consent() !== 'granted' || !ALLOWED[name] || !loaded || !active || window['ga-disable-' + GA_ID]) return false;
  if (key) { const k = name + ':' + key; if (once.has(k)) return false; once.add(k); }
  const p = {};
  for (const k of ALLOWED[name]) { const v = cleanVal(k, params[k]); if (v !== null) p[k] = v; }
  gtag('event', name, p);
  return true;
}

export function setConsent(v) {
  write(v);
  if (v === 'granted' && allowedEnv()) { load(); } else stop();
  paint();
}

// ── интерфейс согласия (только DOM-методы создания узлов) ──
const el = (tag, attrs = {}, ...kids) => { const n = document.createElement(tag); for (const [k, v] of Object.entries(attrs)) k === 'class' ? (n.className = v) : n.setAttribute(k, v); n.append(...kids); return n; };
let banner = null;
function paint() {
  const c = consent();
  if (banner) { banner.remove(); banner = null; }
  if (allowedEnv() && !c) {
    const yes = el('button', { class: 'btn btn-y btn-sm', type: 'button', 'data-consent': 'granted' }, 'Принять');
    const no = el('button', { class: 'btn btn-line btn-sm', type: 'button', 'data-consent': 'denied' }, 'Отклонить');
    yes.addEventListener('click', () => setConsent('granted')); no.addEventListener('click', () => setConsent('denied'));
    banner = el('div', { class: 'cc', role: 'region', 'aria-label': 'Согласие на аналитику', id: 'cc-banner' },
      el('p', {}, 'Мы хотим использовать Google Analytics, чтобы понимать, как работает сайт. Данные обезличены, реклама не подключается. Без вашего согласия ничего не собирается. ',
        el('a', { href: '/privacy/#analytics' }, 'Подробнее')), el('div', { class: 'cc-act' }, no, yes));
    document.body.append(banner);
  }
  for (const box of document.querySelectorAll('[data-analytics-status]')) box.textContent = c === 'granted' ? 'Аналитика включена.' : c === 'denied' ? 'Аналитика отключена.' : 'Решение ещё не принято.';
}
function mountControls() {
  const nav = document.querySelector('.ftr nav');
  if (nav && allowedEnvOrShown() && !nav.querySelector('[data-cookie-settings]')) {
    const b = el('button', { class: 'linkbtn-plain', type: 'button', 'data-cookie-settings': '' }, 'Настройки аналитики');
    b.addEventListener('click', () => { try { localStorage.removeItem(KEY); } catch { /* нет хранилища */ } mem = null; stop(); paint(); });
    nav.append(b);
  }
  const host = document.getElementById('analytics-settings');
  if (host && !host.childElementCount) {
    const on = el('button', { class: 'btn btn-y btn-sm', type: 'button' }, 'Разрешить аналитику'), off = el('button', { class: 'btn btn-line btn-sm', type: 'button' }, 'Отключить аналитику');
    on.addEventListener('click', () => setConsent('granted')); off.addEventListener('click', () => setConsent('denied'));
    host.append(el('p', { 'data-analytics-status': '' }), el('div', { class: 'cc-act' }, off, on));
  }
}
const allowedEnvOrShown = () => allowedEnv() || !!document.getElementById('analytics-settings');

/** Привести состояние страницы к сохранённому решению (вызывается при смене решения в другой вкладке и при возврате во вкладку). */
function sync() {
  if (consent() === 'granted' && allowedEnv()) { if (!active) load(); }       // load() на уже загруженной странице только возобновляет сбор
  else if (active) stop();
  paint();
}

export function initAnalytics() {
  mountControls(); paint();
  if (allowedEnv() && consent() === 'granted') { load(); }
  // Решение приняли/отозвали в другой вкладке: localStorage сообщает об этом событием storage — подчиняемся без перезагрузки.
  window.addEventListener('storage', (e) => { if (e.key === KEY || e.key === null) sync(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); });
  window.addEventListener('pageshow', () => sync());
}
