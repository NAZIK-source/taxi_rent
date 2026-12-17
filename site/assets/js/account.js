import { auth, authedGet, checkSession, logout, onAuth, openLogin } from './auth.js';
import { BOT_URL } from './config.js';
import { botButton, h, initChrome, mainPrice, money, placeholder } from './ui.js';

initChrome();
const root = document.getElementById('account');
let gen = 0, loaded = 0;

function loginPrompt() {
  root.replaceChildren(h('div', { class: 'acc-empty' }, h('h1', {}, 'Личный кабинет'),
    h('p', {}, 'Войдите, чтобы увидеть свои объявления и управлять ими.'),
    h('button', { class: 'btn btn-y', type: 'button', onclick: () => openLogin() }, 'Войти через Telegram')));
}
function skeleton() { root.replaceChildren(h('div', { class: 'acc-skel', 'aria-hidden': 'true' })); }

function listingCard(l) {
  const p = mainPrice(l);
  const media = h('div', { class: 'acc-img' });
  if (l.photo_url) { const img = h('img', { src: l.photo_url, alt: l.title, decoding: 'async', loading: 'lazy' }); img.addEventListener('error', () => img.replaceWith(placeholder('Фото недоступно')), { once: true }); media.append(img); }
  else media.append(placeholder());
  const body = h('div', { class: 'acc-body' },
    h('h3', {}, l.title),
    h('div', { class: 'acc-meta' }, `${l.year} · ${l.city}`),
    p ? h('div', { class: 'price' }, h('b', {}, money(p.value)), h('small', {}, p.unit)) : null,
    h('div', { class: 'acc-foot' }, h('span', { class: 'st st-' + l.status }, l.status_label),
      l.public_url ? h('a', { class: 'acc-link', href: l.public_url }, 'Открыть на сайте') : null));
  return h('article', { class: 'acc-card' }, media, body);
}

async function render() {
  const my = ++gen;
  if (auth.status === 'loading') return skeleton();
  if (auth.status !== 'auth') return loginPrompt();
  skeleton();
  const [me, ls] = await Promise.all([authedGet('/api/web/me'), authedGet('/api/web/me/listings?limit=20')]);
  if (my !== gen) return;                                     // устаревший ответ (например, после выхода) ничего не рисует
  if (auth.status !== 'auth') return loginPrompt();
  if (me.status !== 200 || ls.status !== 200) {
    return root.replaceChildren(h('div', { class: 'acc-empty' }, h('p', {}, 'Не удалось загрузить данные кабинета.'), h('button', { class: 'btn btn-dark', type: 'button', onclick: () => render() }, 'Повторить')));
  }
  const u = me.data;
  const out = h('button', { class: 'btn btn-line btn-sm', type: 'button', onclick: async () => { out.disabled = true; if (!(await logout())) { out.disabled = false; out.textContent = 'Не удалось выйти — повторить'; } } }, 'Выйти');
  const list = h('div', { class: 'acc-list' });
  const more = h('button', { class: 'btn btn-line', type: 'button', hidden: true }, 'Показать ещё');
  const fill = (d) => { list.append(...d.items.map(listingCard)); loaded = d.items.length + loaded; more.hidden = d.next_offset == null; more.dataset.next = d.next_offset ?? ''; };
  loaded = 0; fill(ls.data);
  more.addEventListener('click', async () => {
    more.disabled = true; const r = await authedGet('/api/web/me/listings?limit=20&offset=' + more.dataset.next); more.disabled = false;
    if (r.status === 200 && my === gen) fill(r.data);
  });
  root.replaceChildren(
    h('h1', {}, 'Личный кабинет'),
    h('section', { class: 'acc-prof', 'aria-label': 'Профиль' },
      h('span', { class: 'avatar avatar-lg', 'aria-hidden': 'true' }, u.initials || 'T'),
      h('div', { class: 'acc-prof-t' }, h('b', {}, u.name || 'Пользователь TaxiRent'), u.phone ? h('span', {}, u.phone) : null,
        h('span', { class: 'acc-login' }, 'Вход: ', u.providers.includes('telegram') ? 'Telegram' : '—')), out),
    h('section', { 'aria-label': 'Мои объявления' }, h('h2', {}, 'Мои объявления'),
      ls.data.total === 0 ? h('div', { class: 'acc-empty' }, h('p', {}, 'У вас пока нет объявлений.'), botButton('Разместить авто')) : [list, more]));
}
onAuth(() => render());
render();
checkSession();
