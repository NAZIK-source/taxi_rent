// Личный кабинет: профиль и управление своими объявлениями. Токены недоступны этому коду (HttpOnly-cookie);
// владелец определяется сервером из сессии, любой текст из API вставляется через textContent (см. h()).
import { mountSpecial } from './cabinet-special.js?v=03936f6312';
import { mountStats } from './statsView.js?v=1fde591d99';
import { auth, authedGet, checkSession, logout, onAuth, openLinkDialog, openLogin, refreshOnce } from './auth.js?v=616ff0052b';
import { avatarEl, avatarImg, AvatarPickError, prepareAvatar } from './avatar.js?v=e0b3ef2977';
import { levelPanel } from './level.js?v=f02b59aaf3';
import { botButton, h, initChrome, mainPrice, money, placeholder, toast } from './ui.js?v=4933c79bf1';

initChrome();
const root = document.getElementById('account');
const PAGE = 12;
const FILTERS = [
  ['all', 'Все текущие'], ['active', 'Свободные'], ['rented', 'Занятые'], ['paused', 'На паузе'],
  ['pending', 'На модерации'], ['rejected', 'Отклонённые'], ['archived', 'Архив'],
];
const ACTION_TEXT = { to_rented: 'Занята', to_paused: 'Пауза', to_active: 'Свободна' };
const HDR = { 'X-Requested-With': 'taxirent-web', 'X-TaxiRent-Client': 'web', Accept: 'application/json', 'Content-Type': 'application/json' };

const fresh = () => ({ filter: 'all', profile: null, counts: null, items: [], next: null, total: 0, editing: false, levelOpen: false, lvlSeq: 0, draft: null, busy: new Set(), listState: 'idle', loadingMore: false, cardErr: {}, dlg: null });
const S = { gen: 0, epoch: 0, ...fresh() };             // epoch растёт при каждом входе/выходе/смене аккаунта: ответы прежней эпохи игнорируются

// ───── сеть ─────
async function raw(method, path, body) {
  try {
    const res = await fetch(path, { method, headers: HDR, credentials: 'same-origin', cache: 'no-store', body: JSON.stringify(body ?? {}) });
    let data = null; try { data = await res.json(); } catch { /* пусто */ }
    return { net: false, status: res.status, data };
  } catch { return { net: true, status: 0, data: null }; }
}
/** Запись (POST/PUT): при 401 — одно обновление сессии и один повтор; если не вышло — состояние «не вошли». */
async function send(method, path, body) {
  let r = await raw(method, path, body);
  if (r.status === 401 && await refreshOnce()) r = await raw(method, path, body);
  if (r.status === 401) checkSession(true);
  return r;
}

// ───── общие элементы ─────
const skeleton = () => root.replaceChildren(h('div', { class: 'acc-skel', 'aria-hidden': 'true' }));
function loginPrompt() {
  root.replaceChildren(h('div', { class: 'acc-empty' }, h('h1', {}, 'Личный кабинет'),
    h('p', {}, 'Войдите, чтобы увидеть свои объявления и управлять ими.'),
    h('button', { class: 'btn btn-y', type: 'button', onclick: () => openLogin() }, 'Войти')));
}
const fail = (msg, retry) => root.replaceChildren(h('div', { class: 'acc-empty' }, h('p', {}, msg || 'Не удалось загрузить данные кабинета.'),
  h('button', { class: 'btn btn-dark', type: 'button', onclick: retry }, 'Повторить')));

/** Модальное окно: Esc и клик по фону закрывают, фокус возвращается на вызвавший элемент. */
function modal({ title, body, actions }) {
  const opener = document.activeElement;
  const ov = h('div', { class: 'modal-ov', role: 'presentation' });
  const close = () => { ov.remove(); document.body.classList.remove('no-scroll'); document.removeEventListener('keydown', onKey, true); if (S.closeModal === close) S.closeModal = null; if (opener && opener.focus && document.contains(opener)) opener.focus(); };
  const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  const box = h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    h('button', { class: 'modal-x', type: 'button', 'aria-label': 'Закрыть', onclick: close }, '✕'),
    h('h2', {}, title), h('div', { class: 'modal-body' }, body), h('div', { class: 'cab-macts' }, actions(close)));
  ov.append(box);
  ov.addEventListener('mousedown', (e) => { if (e.target === ov) close(); });
  document.addEventListener('keydown', onKey, true);
  if (S.closeModal) S.closeModal();                                       // одно окно за раз
  S.closeModal = close;
  document.body.append(ov); document.body.classList.add('no-scroll');
  const first = box.querySelector('input,select,textarea') || box.querySelector('.btn');
  if (first) first.focus();
  return close;
}

// ───── профиль ─────
const publicNameOf = (type, name, company) => (type === 'company' ? (company || '').trim() : ((name || '').trim().split(' ')[0] || ''));

const loginNames = (p) => [p.providers.includes('telegram') ? 'Telegram' : null, p.providers.includes('email') ? 'почта' : null].filter(Boolean).join(' и ') || '—';
async function reloadProfile() {
  const ep = S.epoch; const r = await authedGet('/api/web/me/profile');
  if (ep !== S.epoch || r.status !== 200) return;
  S.profile = r.data; drawProfile(); toast('Способ входа добавлен');
}
async function reloadPassword() {
  const ep = S.epoch; const r = await authedGet('/api/web/me/profile');
  if (ep !== S.epoch || r.status !== 200) return;
  S.profile = r.data; drawProfile(); toast('Пароль сохранён');
}
/** «Способы входа»: Telegram и почта отдельно от контактного телефона. Добавление требует подтверждения нового способа (и свежего входа). */
function loginMethods() {
  const p = S.profile; const tg = p.providers.includes('telegram'), em = p.providers.includes('email');
  const can = p.can_link || {};
  const row = (name, state, btn) => h('div', { class: 'cab-login-row' }, h('div', {}, h('b', {}, name), ' ', h('span', {}, state)), btn);
  const open = S.loginOpen !== undefined && S.loginOpen !== null ? S.loginOpen : !!((!tg && can.telegram) || (!em && can.email));   // пока есть что подключить — раздел раскрыт; выбор пользователя запоминается
  return h('details', { class: 'cab-login', open: open ? '' : null, ontoggle: (e) => { S.loginOpen = e.target.open; } }, h('summary', {}, 'Способы входа: ', loginNames(p)),
    row('Telegram', tg ? 'подключён' : 'не подключён', !tg && can.telegram ? h('button', { class: 'btn btn-line btn-sm', type: 'button', 'data-link-tg': '', onclick: () => openLinkDialog('telegram', reloadProfile) }, 'Подключить Telegram') : null),
    row('Электронная почта', em ? (p.email_masked || 'подключена') : can.email ? 'не подключена' : 'сейчас недоступна', !em && can.email ? h('button', { class: 'btn btn-line btn-sm', type: 'button', 'data-link-email': '', onclick: () => openLinkDialog('email', reloadProfile) }, 'Подключить') : null),
    row('Пароль', !em ? 'сначала подключите почту' : p.has_password ? 'задан' : 'не задан', em ? h('button', { class: 'btn btn-line btn-sm', type: 'button', 'data-set-password': '', onclick: () => openLinkDialog('password', reloadPassword, { hasPassword: !!p.has_password }) }, p.has_password ? 'Изменить пароль' : 'Задать пароль') : null),
    row('Контактный телефон', p.contact_phone || p.phone || 'не указан', null),
    h('p', { class: 'cab-help' }, 'Контактный телефон нужен для связи и не используется для входа. Любой способ входа (Telegram, код на почту, почта и пароль) ведёт в один и тот же аккаунт с вашими объявлениями.'));
}

function profileCard() {
  const p = S.profile;
  const shown = p.type === 'company' ? p.company_name : p.name;
  const out = h('button', { class: 'btn btn-line btn-sm', type: 'button', onclick: async () => { out.disabled = true; if (!(await logout())) { out.disabled = false; out.textContent = 'Не удалось выйти'; } } }, 'Выйти');
  return h('section', { class: 'acc-prof', 'aria-label': 'Профиль' },
    avatarEl('avatar-lg', p.initials, p.avatar_v),
    h('div', { class: 'acc-prof-t' },
      h('b', {}, shown || 'Пользователь TaxiRent'),
      h('span', { class: 'cab-type' }, p.type === 'company' ? 'Компания / автопарк' : 'Частное лицо'),
      p.type === 'company' && p.name ? h('span', {}, 'Контактное лицо: ' + p.name) : null,
      p.phone ? h('span', {}, p.phone) : null,
      h('span', { class: 'acc-login' }, 'Вход: ', loginNames(p))),
    h('div', { class: 'cab-prof-acts' },
      h('button', { class: 'btn btn-dark btn-sm', type: 'button', onclick: () => { S.editing = true; S.draft = { type: p.type, name: p.name || '', company: p.company_name || '', avatar: { mode: 'keep', data: null, canvas: null } }; drawProfile(); } }, 'Редактировать профиль'), out),
    !p.public_name ? h('p', { class: 'cab-hint' }, 'Укажите имя — оно показывается в ваших объявлениях. Это можно сделать в один шаг.') : null);
}

function profileForm() {
  const p = S.profile;
  const d = S.draft;                                                       // введённое хранится в состоянии, а не только в полях: пересборка страницы его не теряет
  let type = d.type;
  const nameIn = h('input', { id: 'pf-name', type: 'text', maxlength: '60', autocomplete: 'name', value: d.name });
  const compIn = h('input', { id: 'pf-company', type: 'text', maxlength: '60', autocomplete: 'organization', value: d.company });
  const nameErr = h('p', { class: 'cab-err', role: 'alert', hidden: true }), compErr = h('p', { class: 'cab-err', role: 'alert', hidden: true });
  const formErr = h('p', { class: 'modal-err', role: 'alert', hidden: true });
  const preview = h('b', {});
  const nameLabel = h('label', { for: 'pf-name' }), nameHelp = h('p', { class: 'cab-help' });
  const compBox = h('div', { class: 'cab-field' }, h('label', { for: 'pf-company' }, 'Название компании или бренда'), compIn, compErr,
    h('p', { class: 'cab-help' }, 'Показывается в объявлениях вместо вашего имени. Статус «проверенной» компании не присваивается.'));
  const seg = h('div', { class: 'cab-seg', role: 'radiogroup', 'aria-label': 'Тип профиля' });
  const opts = [['private', 'Частное лицо'], ['company', 'Компания / автопарк']].map(([v, t]) =>
    h('button', { type: 'button', role: 'radio', class: 'cab-seg-b', 'data-v': v, onclick: () => { type = v; d.type = v; sync(); } }, t));
  seg.append(...opts);
  function sync() {
    for (const b of opts) { const on = b.dataset.v === type; b.setAttribute('aria-checked', String(on)); b.classList.toggle('on', on); }
    compBox.hidden = type !== 'company';
    nameLabel.textContent = type === 'company' ? 'Имя контактного лица' : 'Имя';
    nameHelp.textContent = type === 'company'
      ? 'Видно только вам и не показывается в объявлениях. Можно не заполнять.'
      : 'В объявлениях показывается только первое слово имени.';
    const pn = publicNameOf(type, nameIn.value, compIn.value);
    preview.textContent = pn || 'имя не задано';
  }
  nameIn.addEventListener('input', () => { d.name = nameIn.value; sync(); }); compIn.addEventListener('input', () => { d.company = compIn.value; sync(); });

  // фото или логотип (необязательно): выбор и удаление действуют только после «Сохранить»; предпросмотр локальный, на сервер ничего не уходит
  const av = d.avatar;
  const avErr = h('p', { class: 'cab-err', role: 'alert', hidden: true });
  const avPrev = h('span', { class: 'avatar avatar-xl', 'aria-hidden': 'true' });
  const file = h('input', { type: 'file', class: 'sr-only', id: 'pf-avatar', accept: 'image/jpeg,image/png,image/webp', tabindex: '-1', 'aria-label': 'Выбрать фото' });
  const pick = h('button', { class: 'btn btn-line btn-sm', type: 'button', onclick: () => file.click() });
  const drop = h('button', { class: 'btn btn-line btn-sm', type: 'button', onclick: () => { av.mode = p.avatar_v ? 'remove' : 'keep'; av.data = null; av.canvas = null; avErr.hidden = true; syncAv(); } }, 'Удалить фото');
  const avNote = h('p', { class: 'cab-help' });
  function syncAv() {
    const showing = av.mode === 'set' ? 'set' : av.mode === 'remove' || !p.avatar_v ? 'none' : 'cur';
    avPrev.replaceChildren(...(showing === 'set' ? [av.canvas] : showing === 'cur' ? [p.initials || 'T', avatarImg(p.avatar_v)] : [p.initials || 'T']));
    pick.textContent = showing === 'none' ? 'Выбрать фото' : 'Заменить фото';
    drop.hidden = showing === 'none';
    avNote.textContent = av.mode === 'remove' ? 'Фото будет удалено после «Сохранить». Останется круг с инициалами.' : av.mode === 'set' ? 'Новое фото появится после «Сохранить». «Отмена» оставит прежнее.' : 'Необязательно. JPEG, PNG или WebP. Фото обрежется до круга и видно только вам.';
  }
  file.addEventListener('change', async () => {
    const f = file.files && file.files[0]; file.value = '';
    if (!f) return;
    avErr.hidden = true; pick.disabled = true;
    try { const r = await prepareAvatar(f); av.mode = 'set'; av.data = r.data; av.canvas = r.canvas; }
    catch (e) { avErr.textContent = e instanceof AvatarPickError ? e.message : 'Не удалось прочитать изображение. Выберите другое фото.'; avErr.hidden = false; }
    pick.disabled = false; syncAv();
  });
  const avBox = h('div', { class: 'cab-field cab-av' }, h('label', { for: 'pf-avatar' }, 'Фото или логотип'),
    h('div', { class: 'cab-av-row' }, avPrev, h('div', { class: 'cab-av-acts' }, pick, drop, file)), avErr, avNote);
  const save = h('button', { class: 'btn btn-y', type: 'submit' }, 'Сохранить');
  const cancel = h('button', { class: 'btn btn-line', type: 'button', onclick: () => { S.editing = false; S.draft = null; drawProfile(); } }, 'Отмена');
  const form = h('form', { class: 'cab-form', novalidate: true, 'aria-label': 'Редактирование профиля' },
    h('h2', {}, 'Редактировать профиль'), avBox, seg,
    compBox,
    h('div', { class: 'cab-field' }, nameLabel, nameIn, nameErr, nameHelp),
    h('div', { class: 'cab-field' }, h('label', {}, 'Телефон'), h('input', { type: 'text', value: p.phone || p.contact_phone || 'не указан', disabled: true, 'aria-readonly': 'true' }),
      h('p', { class: 'cab-help' }, 'Берётся из аккаунта, пока изменить нельзя.')),
    h('div', { class: 'cab-field' }, h('label', {}, 'Способ входа'), h('input', { type: 'text', value: loginNames(p), disabled: true })),
    h('p', { class: 'cab-preview' }, 'В объявлениях вас увидят как: ', preview),
    formErr,
    h('div', { class: 'cab-form-acts' }, save, cancel));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (save.disabled) return;                                             // защита от повторного нажатия
    for (const el of [nameErr, compErr, formErr, avErr]) el.hidden = true;
    save.disabled = true; cancel.disabled = true; save.textContent = 'Сохраняем…';
    const ep = S.epoch;
    const r = await send('PUT', '/api/web/me/profile', { type, name: nameIn.value, company_name: type === 'company' ? compIn.value : null, ...(av.mode === 'set' ? { avatar: { data: av.data } } : av.mode === 'remove' ? { avatar: { remove: true } } : {}) });
    if (ep !== S.epoch) return;                                            // за время запроса вышли или сменили аккаунт — ответ чужой
    save.disabled = false; cancel.disabled = false; save.textContent = 'Сохранить';
    if (r.status === 200) { S.profile = r.data; S.editing = false; S.draft = null; drawProfile(); toast('Профиль сохранён'); checkSession(true); return; }
    if (r.status === 401) return;
    const er = r.data || {};                                                // при ошибке ввод остаётся: форма не перерисовывается
    const box = er.field === 'company_name' ? compErr : er.field === 'name' ? nameErr : er.field === 'avatar' ? avErr : formErr;
    const tooBig = r.status === 413 && !r.net;                              // тело выше лимита маршрута: сообщение о фото, а не общая ошибка
    const target = tooBig ? avErr : box;
    target.textContent = r.net ? 'Нет связи. Проверьте интернет и повторите.' : tooBig ? 'Фото слишком большое. Выберите другое.' : (er.message || 'Не удалось сохранить. Попробуйте ещё раз.');
    target.hidden = false;
    if (r.net) toast('Нет связи. Профиль не сохранён.', 'error');
  });
  sync(); syncAv();
  return form;
}

// ───── объявления ─────
function filterBar() {
  const bar = h('div', { class: 'cab-filters', role: 'tablist', 'aria-label': 'Фильтр объявлений' });
  for (const [key, label] of FILTERS) {
    const n = S.counts ? S.counts[key] : 0;
    bar.append(h('button', { type: 'button', role: 'tab', class: 'cab-chip' + (S.filter === key ? ' on' : '') + (n === 0 && S.filter !== key ? ' zero' : ''),
      'aria-selected': String(S.filter === key), onclick: () => setFilter(key) }, label, h('span', { class: 'cab-n' }, String(n))));
  }
  return bar;
}

function btn(text, cls, fn, disabled) { return h('button', { class: 'btn btn-sm ' + cls, type: 'button', disabled, onclick: fn }, text); }

function listingCard(l) {
  const busy = S.busy.has(l.id);
  const p = mainPrice(l);
  const media = h('div', { class: 'cab-img' });
  if (l.photo_url) { const img = h('img', { src: l.photo_url, alt: l.title, decoding: 'async', loading: 'lazy' }); img.addEventListener('error', () => img.replaceWith(placeholder('Фото недоступно')), { once: true }); media.append(img); }
  else media.append(placeholder('Нет фото'));
  const acts = h('div', { class: 'cab-acts' });
  for (const a of l.actions) {
    if (a.startsWith('to_')) acts.append(btn(a === 'to_active' && l.status === 'paused' ? 'Возобновить' : ACTION_TEXT[a], 'btn-line', () => changeStatus(l, a.slice(3)), busy));
  }
  if (l.actions.includes('edit')) acts.append(h('a', { class: 'btn btn-sm btn-y', href: '/place/?edit=' + l.id }, 'Редактировать объявление'));
  if (l.actions.includes('submit')) acts.append(btn('Подтвердить и отправить на модерацию', 'btn-y', () => submitDialog(l), busy));
  if (l.actions.includes('price')) acts.append(btn('Изменить цену', 'btn-line', () => priceDialog(l), busy));
  if (l.public_url) acts.append(h('a', { class: 'btn btn-sm btn-line', href: l.public_url }, 'Открыть на сайте'));
  if (l.channel_url) acts.append(h('a', { class: 'btn btn-sm btn-line', href: l.channel_url, target: '_blank', rel: 'noopener' }, 'Открыть в канале'));
  if (l.actions.includes('archive')) acts.append(btn('В архив', 'btn-ghost-bad', () => archiveDialog(l), busy));
  return h('article', { class: 'cab-card' + (busy ? ' busy' : ''), 'data-id': l.id, 'aria-busy': String(busy) },
    h('div', { class: 'cab-top' }, media,
      h('div', { class: 'cab-info' },
        h('h3', {}, l.title),
        h('div', { class: 'acc-meta' }, `${l.city} · ID ${l.id}`),
        p ? h('div', { class: 'price' }, h('b', {}, money(p.value)), h('small', {}, p.unit)) : null,
        h('div', { class: 'cab-line' }, h('span', { class: 'st st-' + l.status }, l.status_label), h('span', { class: 'cab-views' }, 'Просмотры: ' + l.views)))),
    l.reject_reason ? h('p', { class: 'cab-reject' }, 'Причина отказа: ' + l.reject_reason) : null,
    l.status === 'pending' ? h('p', { class: 'cab-note' }, l.needs_review ? 'Изменения проверяются модератором. После одобрения вернётся прежний статус (занята или пауза).' : 'Объявление проверяется модератором. Опубликуем после проверки.') : null,
    acts.childNodes.length ? acts : null,
    l.id && S.cardErr && S.cardErr[l.id] ? h('p', { class: 'cab-err', role: 'alert' }, S.cardErr[l.id]) : null);
}

function emptyView() {
  const total = S.counts ? S.counts.all + S.counts.archived : 0;
  if (total === 0) return h('div', { class: 'acc-empty' }, h('p', {}, S.profile && S.profile.web_listings ? 'У вас пока нет объявлений. Разместить авто можно на сайте или в Telegram-боте.' : 'У вас пока нет объявлений. Разместить авто можно в Telegram-боте.'), ...(S.profile && S.profile.web_listings ? [h('a', { class: 'btn btn-y', href: '/place/' }, 'Разместить на сайте'), botButton('Разместить в Telegram', 'btn btn-line')] : [botButton('Разместить авто')]));
  const f = FILTERS.find((x) => x[0] === S.filter);
  return h('div', { class: 'acc-empty' }, h('p', {}, S.filter === 'all' ? 'Нет текущих объявлений. Архивные — в разделе «Архив».' : `В разделе «${f[1]}» пока пусто.`),
    S.filter !== 'all' ? h('button', { class: 'btn btn-line', type: 'button', onclick: () => setFilter('all') }, 'Показать все текущие') : null);
}

function listView() {
  if (S.listState === 'loading') return h('div', { class: 'acc-skel', 'aria-hidden': 'true' });
  if (S.listState === 'error') return h('div', { class: 'acc-empty' }, h('p', {}, 'Не удалось загрузить объявления.'), h('button', { class: 'btn btn-dark', type: 'button', onclick: () => loadList(true) }, 'Повторить'));
  if (!S.items.length) return emptyView();
  const more = S.next != null ? h('button', { class: 'btn btn-line', type: 'button', disabled: S.loadingMore, onclick: () => loadList(false) }, S.loadingMore ? 'Загрузка…' : 'Показать ещё') : null;
  return h('div', {}, h('div', { class: 'cab-list' }, S.items.map(listingCard)), more ? h('div', { class: 'cab-more' }, more) : null,
    S.filter === 'archived' ? h('p', { class: 'cab-note' }, 'Архив — только просмотр. Восстановить объявление пока нельзя.') : null);
}

/** Каркас страницы строится один раз на вход; профиль и список перерисовываются независимо — форма профиля не пересоздаётся при смене фильтра, догрузке и обновлении карточек. */
let shell = null;
function ensureShell() {
  if (shell && root.contains(shell.prof)) return shell;
  shell = { special: h('section', { 'aria-label': 'Спецтехника', id: 'cab-special', hidden: true }), prof: h('div', { id: 'cab-prof' }), blocks: h('section', { 'aria-label': 'Скрытые арендодатели', id: 'cab-blocks', hidden: true }), list: h('section', { 'aria-label': 'Мои объявления', id: 'cab-list' }), stats: statsSection() };
  const foot = h('section', { class: 'acc-foot', 'aria-label': 'Данные и аккаунт' },
    h('a', { href: '/privacy/' }, 'Конфиденциальность'), h('a', { href: '/terms/' }, 'Правила сервиса'),
    h('button', { class: 'linkbtn', type: 'button', onclick: deleteDialog }, 'Удалить аккаунт'));
  root.replaceChildren(h('h1', {}, 'Личный кабинет'), shell.prof, shell.stats, shell.list, shell.special, shell.blocks, foot);
  loadBlocks();
  mountSpecial(shell.special);
  return shell;
}
/** Статистика раскрывается по кнопке: без клика запросов нет. */
function statsSection() {
  const box = h('div', { hidden: true });
  let mounted = false;
  const toggle = h('button', { class: 'btn btn-line btn-sm', type: 'button', 'aria-expanded': 'false', onclick: () => {
    box.hidden = !box.hidden; toggle.setAttribute('aria-expanded', String(!box.hidden));
    if (!mounted) { mounted = true; mountStats(box, { base: '/api/web/me/stats', load: statsFetch }); }
  } }, 'Показать статистику');
  return h('section', { 'aria-label': 'Статистика', id: 'cab-stats' }, h('h2', {}, 'Статистика'), toggle, box);
}
async function statsFetch(url) {
  const get = () => fetch(url, { headers: HDR, credentials: 'same-origin', cache: 'no-store' });
  let r = await get();
  if (r.status === 401 && await refreshOnce()) r = await get();
  if (r.status === 401) checkSession(true);
  return r;
}
/** Скрытые арендодатели: список с кнопкой «Показать снова» (имя — публичное, как в объявлениях). */
async function loadBlocks() {
  const ep = S.epoch;
  const r = await authedGet('/api/web/me/blocks');
  if (ep !== S.epoch || auth.status !== 'auth' || !shell || r.status !== 200) return;
  const items = r.data.items || [];
  shell.blocks.hidden = !items.length;
  shell.blocks.replaceChildren(...(items.length ? [h('h2', {}, 'Скрытые арендодатели'), h('p', { class: 'cab-note' }, 'Их объявления не показываются вам в каталоге. Другим пользователям они видны.'),
    h('ul', { class: 'blk-list' }, items.map((b) => h('li', {}, h('span', {}, b.name || 'Арендодатель'),
      h('button', { class: 'btn btn-line btn-sm', type: 'button', onclick: async (e) => { e.currentTarget.disabled = true; const x = await send('DELETE', '/api/web/me/blocks/' + b.id); if (x.status === 200 || x.status === 404) loadBlocks(); else { e.currentTarget.disabled = false; toast('Не удалось вернуть арендодателя', 'error'); } } }, 'Показать снова'))))] : []));
}
function drawProfile() {
  if (auth.status !== 'auth' || !S.profile) return;
  ensureShell().prof.replaceChildren(...(S.editing && S.draft ? [profileForm()] : [profileCard(), loginMethods(), levelPanel(S.profile.level, { open: S.levelOpen, onToggle: (v) => { S.levelOpen = v; } })].filter(Boolean)));
}
function drawList() {
  if (auth.status !== 'auth' || !S.profile) return;
  const keep = window.scrollY;
  ensureShell().list.replaceChildren(h('div', { class: 'cab-head' }, h('h2', {}, 'Мои объявления'), ...(S.profile && S.profile.web_listings ? [h('a', { class: 'btn btn-y btn-sm', href: '/place/' }, 'Разместить на сайте'), botButton('Через Telegram', 'btn btn-line btn-sm')] : [botButton('Разместить авто', 'btn btn-y btn-sm')])), filterBar(), listView());
  window.scrollTo(0, keep);
}
function draw() { drawProfile(); drawList(); }

// ───── загрузка ─────
async function loadList(reset) {
  const my = ++S.gen;
  const offset = reset ? 0 : S.items.length;
  const ep = S.epoch;
  if (reset) { S.listState = 'loading'; S.items = []; S.next = null; } else S.loadingMore = true;
  drawList();
  const r = await authedGet(`/api/web/me/listings?status=${S.filter}&limit=${PAGE}&offset=${offset}`);
  if (my !== S.gen || ep !== S.epoch) return;                                // ответ устарел (другой фильтр / выход / другой аккаунт) — ничего не рисуем
  S.loadingMore = false;
  if (auth.status !== 'auth') return;
  if (r.status !== 200) { if (reset) S.listState = 'error'; drawList(); if (!reset) toast('Не удалось загрузить ещё', 'error'); return; }
  const d = r.data;
  S.counts = d.counts; S.total = d.total; S.next = d.next_offset;
  const seen = new Set(S.items.map((x) => x.id));
  S.items = S.items.concat(d.items.filter((x) => !seen.has(x.id)));
  S.listState = 'ok'; drawList();
}
function setFilter(f) { if (S.filter === f) return; S.filter = f; S.cardErr = {}; loadList(true); }          // профиль и введённое в форме не затрагиваются

async function start() {
  const my = ++S.gen, ep = ++S.epoch;
  if (S.closeModal) S.closeModal();                                          // окна и формы прежнего пользователя не переживают выход/смену аккаунта
  Object.assign(S, fresh()); shell = null;
  if (auth.status === 'loading') return skeleton();
  if (auth.status !== 'auth') return loginPrompt();
  if (auth.user && auth.user.registration === 'pending') return skeleton();     // пока не указан контакт, кабинет закрыт; окно контакта поверх
  skeleton();
  const pr = await authedGet('/api/web/me/profile');
  if (my !== S.gen || ep !== S.epoch) return;
  if (auth.status !== 'auth') return loginPrompt();
  if (pr.status !== 200) return fail(null, start);
  S.profile = pr.data; drawProfile();
  loadList(true);
}

// ───── действия ─────
/** Применить ответ сервера к карточке: актуальное объявление и счётчики; если оно больше не подходит фильтру — убрать из списка.
 *  Открытое подтверждение архива относится к версии, которую видел пользователь: если карточка стала другой — подтверждение закрывается. */
function applyListing(id, d) {
  if (d && d.counts) S.counts = d.counts;
  const l = d && d.listing;
  const dlg = S.dlg; let told = false;
  if (dlg && dlg.id === id && (!l || l.version !== dlg.version) && l && l.status !== 'archived') { dlg.close(); toast('Объявление изменилось. Проверьте данные и подтвердите архив заново.', 'error'); told = true; }
  const i = S.items.findIndex((x) => x.id === id);
  if (i < 0) return told;
  const fits = l && (S.filter === 'all' ? l.status !== 'archived' : l.status === S.filter);
  if (fits) S.items[i] = l; else { S.items.splice(i, 1); if (S.total > 0) S.total -= 1; }
  return told;
}
/** Уровень зависит от статусов объявлений: после любого действия обновляем его сразу, без перезагрузки страницы.
 *  Меняется только поле level; открытая форма профиля и введённое в ней не затрагиваются (при открытой форме блок уровня перерисуется после «Отмена»/«Сохранить»). */
async function refreshLevel() {
  const ep = S.epoch, seq = ++S.lvlSeq;
  const r = await authedGet('/api/web/me/profile');
  if (ep !== S.epoch || seq !== S.lvlSeq || r.status !== 200 || !S.profile || !r.data) return;
  S.profile = { ...S.profile, level: r.data.level };
  if (!S.editing) drawProfile();
}
async function act(l, path, body, okText) {
  if (S.busy.has(l.id)) return null;                                          // повторный и параллельный клик по той же карточке
  const ep = S.epoch;
  S.busy.add(l.id); S.cardErr = { ...S.cardErr, [l.id]: null }; drawList();
  const r = await send('POST', `/api/web/me/listings/${l.id}/${path}`, body);
  if (ep !== S.epoch) return null;                                            // вышли или сменили аккаунт: ответ прежнего пользователя ничего не меняет
  S.busy.delete(l.id);
  if (r.status === 200) { applyListing(l.id, r.data); drawList(); toast(okText(r.data)); refreshLevel(); return r; }
  if (r.status === 401) { drawList(); return r; }
  if (r.status === 404) { S.items = S.items.filter((x) => x.id !== l.id); drawList(); toast('Объявление не найдено', 'error'); loadList(true); return r; }
  if (r.status === 409) { const told = applyListing(l.id, r.data); drawList(); if (!told) toast((r.data && r.data.message) || 'Данные изменились. Показаны актуальные.', 'error'); refreshLevel(); return r; }
  S.cardErr = { ...S.cardErr, [l.id]: r.net ? 'Нет связи. Проверьте интернет и повторите.' : ((r.data && r.data.message) || 'Не удалось выполнить действие. Попробуйте ещё раз.') };
  drawList(); return r;
}
const changeStatus = (l, to) => act(l, 'status', { status: to, from: l.status }, (d) => (d.changed ? 'Статус обновлён' : 'Статус уже установлен'));

function priceDialog(l) {
  const inp = h('input', { id: 'price-in', type: 'text', inputmode: 'numeric', autocomplete: 'off', value: l.price_day != null ? String(l.price_day) : '', 'aria-describedby': 'price-err' });
  const err = h('p', { class: 'cab-err', id: 'price-err', role: 'alert', hidden: true });
  const body = [h('p', { class: 'modal-p' }, l.title + ' · ID ' + l.id), h('label', { for: 'price-in', class: 'cab-lab' }, 'Цена за сутки, ₸'), inp, err,
    h('p', { class: 'cab-help' }, 'Цена обновится на сайте, в боте и в посте канала.')];
  modal({
    title: 'Изменить цену', body,
    actions: (close) => {
      const ok = h('button', { class: 'btn btn-y', type: 'button' }, 'Сохранить');
      const run = async () => {
        if (ok.disabled) return;
        const v = inp.value.replace(/[\s\u00a0]/g, '');
        if (!/^\d{1,8}$/.test(v) || Number(v) < 1 || Number(v) > 10000000) { err.textContent = 'Введите целое число от 1 до 10 000 000.'; err.hidden = false; return; }
        err.hidden = true; ok.disabled = true; ok.textContent = 'Сохраняем…';
        const r = await act(l, 'price', { price_day: Number(v), current_price_day: l.price_day ?? null }, (d) => (d.changed ? 'Цена обновлена' : 'Цена уже такая'));
        if (r && (r.status === 200 || r.status === 409 || r.status === 404)) close();
        else { ok.disabled = false; ok.textContent = 'Сохранить'; if (r && r.status === 422) { err.textContent = (r.data && r.data.message) || 'Некорректная цена'; err.hidden = false; } }
      };
      ok.addEventListener('click', run); inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') run(); });
      return [ok, h('button', { class: 'btn btn-line', type: 'button', onclick: close }, 'Отмена')];
    },
  });
}

function submitDialog(l) {
  const version = l.version;                                                  // версия карточки, которую пользователь видит в момент подтверждения
  const agree = h('input', { type: 'checkbox', id: 'sub-agree' });
  const err = h('p', { class: 'modal-err', role: 'alert', hidden: true });
  modal({
    title: 'Отправить на модерацию?',
    body: [h('p', { class: 'modal-p' }, `${l.title} · ID ${l.id}`),
      h('p', { class: 'modal-p' }, 'Проверьте фото, цены и условия. После проверки модератором объявление появится на сайте. Исправить данные можно кнопкой «Редактировать объявление».'),
      h('label', { class: 'cab-check', for: 'sub-agree' }, agree, ' Принимаю ', h('a', { href: '/terms/', target: '_blank', rel: 'noopener' }, 'правила сервиса')), err],
    actions: (close0) => {
      const close = () => { if (S.dlg && S.dlg.close === close) S.dlg = null; close0(); };
      S.dlg = { id: l.id, version, close };
      const ok = h('button', { class: 'btn btn-y', type: 'button' }, 'Отправить');
      ok.addEventListener('click', async () => {
        if (ok.disabled) return;
        if (!agree.checked) { err.textContent = 'Примите правила сервиса'; err.hidden = false; return; }
        ok.disabled = true; ok.textContent = 'Отправляем…';
        const r = await act(l, 'submit', { version, accept_terms: true }, (d) => (d.changed ? 'Отправлено на модерацию' : 'Уже на модерации'));
        if (r && (r.status === 200 || r.status === 404 || r.status === 409)) close(); else if (document.contains(ok)) { ok.disabled = false; ok.textContent = 'Отправить'; }
      });
      return [ok, h('button', { class: 'btn btn-line', type: 'button', onclick: close }, 'Отмена')];
    },
  });
}

function archiveDialog(l) {
  const version = l.version;                                                  // версия карточки, которую пользователь видит в момент подтверждения
  modal({
    title: 'Отправить в архив?',
    body: [h('p', { class: 'modal-p' }, `${l.title} · ID ${l.id}`),
      h('p', { class: 'modal-p' }, 'Объявление исчезнет с сайта и из канала. Данные сохранятся, но восстановить объявление из архива пока нельзя.')],
    actions: (close0) => {
      const close = () => { if (S.dlg && S.dlg.close === close) S.dlg = null; close0(); };
      S.dlg = { id: l.id, version, close };
      const ok = h('button', { class: 'btn btn-dark', type: 'button' }, 'В архив');
      ok.addEventListener('click', async () => {
        if (ok.disabled) return;
        ok.disabled = true; ok.textContent = 'Архивируем…';
        const r = await act(l, 'archive', { version }, (d) => (d.changed ? 'Объявление в архиве' : 'Уже в архиве'));
        if (r && (r.status === 200 || r.status === 404 || r.status === 409)) close(); else if (document.contains(ok)) { ok.disabled = false; ok.textContent = 'В архив'; }
      });
      return [ok, h('button', { class: 'btn btn-line', type: 'button', onclick: close }, 'Отмена')];
    },
  });
}

async function deleteDialog() {
  const prep = await send('POST', '/api/web/me/delete-account/prepare', {});          // метка подтверждения привязана к этому аккаунту и этой сессии
  if (prep.status !== 200 || !prep.data || !prep.data.token) return toast(prep.net ? 'Нет связи с сервером. Повторите позже.' : 'Не удалось открыть подтверждение. Обновите страницу.', 'error');
  const agree = h('input', { type: 'checkbox', id: 'del-agree' });
  const err = h('p', { class: 'modal-err', role: 'alert', hidden: true });
  modal({
    title: 'Удалить аккаунт?',
    body: [h('p', { class: 'modal-p' }, 'Аккаунт закроется сразу: вход станет невозможен, все ваши объявления уйдут в архив и пропадут с сайта и из канала. Контакты и данные для входа будут стёрты в течение 30 дней. Отменить это нельзя.'),
      h('label', { class: 'chk' }, agree, h('span', {}, 'Я понимаю, что это необратимо')), err],
    actions: (close) => {
      const ok = h('button', { class: 'btn btn-dark', type: 'button' }, 'Удалить аккаунт');
      ok.addEventListener('click', async () => {
        if (ok.disabled) return;
        if (!agree.checked) { err.hidden = false; err.textContent = 'Подтвердите, что понимаете последствия'; return; }
        ok.disabled = true; err.hidden = true; ok.textContent = 'Удаляем…';
        const r = await send('POST', '/api/web/me/delete-account', { confirm: true, token: prep.data.token });
        if (r.status === 200) { close(); location.assign('/delete-account/?done=1'); return; }
        ok.disabled = false; ok.textContent = 'Удалить аккаунт'; err.hidden = false;
        err.textContent = r.net ? 'Нет связи с сервером. Повторите позже.' : (r.data && r.data.message) || 'Не удалось удалить аккаунт. Попробуйте позже.';
      });
      return [ok, h('button', { class: 'btn btn-line', type: 'button', onclick: close }, 'Отмена')];
    },
  });
}

let lastStatus = auth.status, lastSid = auth.user && auth.user.sid, lastReg = auth.user && auth.user.registration + ':' + auth.user.has_telegram;
start();                                                                       // первое состояние уже могло быть выставлено до загрузки этого модуля
onAuth(() => {
  const sid = auth.user && auth.user.sid;
  const reg = auth.user && auth.user.registration + ':' + auth.user.has_telegram;
  if (auth.status === lastStatus && (!sid || !lastSid || sid === lastSid) && reg === lastReg) { lastSid = sid || lastSid; return; }     // вошли другим аккаунтом в другой вкладке — всё сбрасывается
  lastStatus = auth.status; lastSid = sid; lastReg = reg; start();
});   // обновление шапки после сохранения профиля страницу не перезапускает
