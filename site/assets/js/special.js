// Каталог и карточка спецтехники. Текст из API — только через textContent (h()).
import { getContact, recordView } from './api.js?v=77e3430444';
import { createContactAction, contactNavUrl } from './contact.js?v=0dce5541bd';
import { reportBlock } from './report.js?v=3b74f0904d';
import { watchCard } from './stats.js?v=8fd41c73a8';
import { emptyState, errorState, h, initChrome, money, placeholder, toast } from './ui.js?v=4933c79bf1';

initChrome();
const root = document.getElementById('special');
const UNIT = { hour: 'за час', shift: 'за смену', day: 'за сутки', trip: 'за рейс' };
let meta = null;

const api = async (path) => {
  const r = await fetch(path, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
  if (!r.ok) throw Object.assign(new Error('http'), { status: r.status });
  return r.json();
};
const photo = (id, thumb) => (meta.preview ? `/api/special/admin-photos/${id}` : `/api/photos/${id}${thumb ? '/thumb' : ''}`);
const prices = (l) => Object.keys(UNIT).filter((u) => l['price_' + u] != null).map((u) => [u, l['price_' + u]]);
const specs = (l) => (meta.categories[l.category]?.fields || []).filter(([k]) => l.specs?.[k] !== undefined && l.specs[k] !== '').map(([k, label]) => [label, String(l.specs[k])]);
const tags = (l) => [l.with_operator ? 'С оператором' : 'Без оператора', l.delivery ? 'Есть доставка' : null].filter(Boolean);
const img = (id, alt, thumb) => { const i = h('img', { src: photo(id, thumb), alt, loading: 'lazy', decoding: 'async' }); i.addEventListener('error', () => i.replaceWith(placeholder('Фото недоступно')), { once: true }); return i; };
const previewNote = () => (meta.preview ? h('p', { class: 'note' }, 'Предпросмотр администратора: раздел закрыт для посетителей.') : null);

function card(l, unit) {
  const main = prices(l).find(([u]) => u === unit) || prices(l)[0];
  const href = '/special/?id=' + l.id;
  const el = h('a', { class: 'card', href },
    h('div', { class: 'card-img' }, l.photo_ids.length ? img(l.photo_ids[0], l.title, true) : placeholder('Нет фото')),
    h('div', { class: 'card-body' },
      h('div', { class: 'spec' }, l.category_name, ' · ', l.city),
      h('h3', {}, l.title),
      main ? h('div', { class: 'price' }, h('b', {}, money(main[1])), h('small', {}, UNIT[main[0]])) : null,
      h('div', { class: 'spec' }, specs(l).slice(0, 2).map(([k, v]) => h('span', {}, `${k}: ${v}`))),
      h('div', { class: 'sp-tags' }, tags(l).map((t) => h('span', {}, t)))));
  return watchCard(l.id, el);
}

const field = (label, control) => h('label', { class: 'field' }, h('span', {}, label), control);
const select = (name, label, options, value) => {
  const s = h('select', { class: 'sel', name }, options.map(([v, t]) => h('option', { value: v }, t)));
  s.value = value || '';
  return field(label, s);
};
const input = (name, label, value, attrs = {}) => field(label, h('input', { class: 'inp', name, value: value || '', ...attrs }));
const check = (name, label, on) => h('label', { class: 'sp-check' }, h('input', { type: 'checkbox', name, value: 'true', checked: on }), label);

async function catalog() {
  const q = new URLSearchParams(location.search);
  const cat = q.get('category') || '';
  const specFields = (meta.categories[cat]?.fields || []).filter(([k]) => k !== 'kind');
  const results = h('div', {}, h('p', { class: 'cab-note' }, 'Загрузка…'));
  const filters = h('div', { class: 'sp-filters', id: 'sp-filters' },
    select('city', 'Город', [['', 'Все города'], ...meta.cities.map((c) => [c.slug, c.name])], q.get('city')),
    select('category', 'Категория', [['', 'Все категории'], ...Object.entries(meta.categories).map(([k, v]) => [k, v.name])], cat),
    input('q', 'Марка и модель', q.get('q'), { maxlength: 60 }),
    input('yearFrom', 'Год выпуска от', q.get('yearFrom'), { type: 'number', inputmode: 'numeric' }),
    select('unit', 'Единица оплаты', [['', 'Любая'], ...Object.entries(UNIT)], q.get('unit')),
    input('priceMax', 'Цена до, ₸', q.get('priceMax'), { type: 'number', inputmode: 'numeric' }),
    specFields.map(([k, label]) => input('spec_' + k, label + ' — от', q.get('spec_' + k), { type: 'number', step: 'any', inputmode: 'decimal' })),
    check('operator', 'С оператором', q.get('operator') === 'true'),
    check('delivery', 'С доставкой', q.get('delivery') === 'true'),
    select('sort', 'Сортировка', [['', 'Сначала новые'], ['price', 'Дешевле (выберите единицу оплаты)']], q.get('sort')),
    h('button', { class: 'btn btn-y', type: 'submit' }, 'Найти технику'),
    h('a', { class: 'btn btn-line btn-sm', href: '/special/' }, 'Сбросить'));
  const form = h('form', { class: 'sp-layout', id: 'sp-results', onsubmit: (e) => {
    e.preventDefault();
    const p = new URLSearchParams();
    for (const [k, v] of new FormData(e.target)) if (v) p.set(k, v);
    if (p.get('category') !== cat) for (const k of [...p.keys()]) if (k.startsWith('spec_')) p.delete(k);
    location.search = p.toString();
  } }, filters, results);
  root.replaceChildren(previewNote() || '', h('h1', {}, 'Аренда спецтехники в Казахстане'), banner(),
    h('div', { class: 'chips' }, Object.entries(meta.categories).map(([k, v]) => h('a', { class: 'chip', href: '/special/?category=' + k, 'aria-current': k === cat ? 'true' : null }, v.name))),
    h('button', { class: 'btn btn-line sp-toggle', type: 'button', onclick: () => filters.classList.toggle('open') }, 'Фильтры'), form);
  const page = Number(q.get('page')) || 1;
  try {
    const d = await api('/api/special/listings?' + q);
    const go = (n) => { q.set('page', n); return '/special/?' + q; };
    results.replaceChildren(
      h('p', { class: 'cab-note' }, 'Найдено: ' + d.total),
      d.items.length ? h('div', { class: 'grid g3' }, d.items.map((l) => card(l, q.get('unit')))) : emptyState({ title: 'Объявлений пока нет', text: 'Измените условия поиска.' }),
      h('div', { class: 'cab-more' }, page > 1 ? h('a', { class: 'btn btn-line', href: go(page - 1) }, 'Назад') : null, page < d.pages ? h('a', { class: 'btn btn-line', href: go(page + 1) }, 'Дальше') : null));
  } catch { results.replaceChildren(errorState(null, () => location.reload())); }
}

// Баннер раздела: текст, кнопки и категории — HTML/CSS; фото техники — фон. Категории только существующие (есть в meta).
const BANNER_CATS = [['excavator', 'Экскаваторы', 'excavator'], ['front-loader', 'Погрузчики', 'loader'], ['dump-truck', 'Самосвалы', 'dump'], ['truck-crane', 'Автокраны', 'crane'], ['bulldozer', 'Бульдозеры', 'bulldozer']];
const IMG = '/assets/img/special/';
function banner() {
  const tile = (src, text, alt = '') => h('span', { class: 'spb-ic' }, h('img', { src: IMG + src, alt, width: 64, height: 48, loading: 'lazy' }), text);
  return h('section', { class: 'sp-hero', 'aria-label': 'Аренда спецтехники' },
    h('img', { class: 'sp-hero-bg', src: IMG + 'banner-machines.webp', alt: '', width: 972, height: 552, decoding: 'async' }),
    h('div', { class: 'sp-hero-in' },
      h('div', { class: 'spb-brand' },
        h('span', { class: 'spb-logo' }, h('img', { src: IMG + 'logo-special.svg', alt: '', width: 64, height: 48 })),
        h('span', { class: 'spb-name' }, h('b', {}, 'TaxiRent.kz'), h('small', {}, 'СПЕЦТЕХНИКА')),
        h('span', { class: 'spb-tag' }, 'Аренда спецтехники в Алматы и по Казахстану')),
      h('p', { class: 'spb-h' }, 'Найдите и арендуйте ', h('mark', {}, 'спецтехнику'), ' в одном месте'),
      h('ul', { class: 'spb-perks' }, ['Быстрый поиск', 'Проверенные арендодатели', 'Выгодные условия'].map((t) => h('li', {}, t))),
      h('div', { class: 'spb-row' },
        h('a', { class: 'spb-cta', href: '#sp-results' }, h('span', { class: 'spb-mag', 'aria-hidden': 'true' }), h('span', {}, 'Перейти в каталог спецтехники'), h('span', { 'aria-hidden': 'true' }, '›')),
        h('nav', { class: 'spb-cats', 'aria-label': 'Категории спецтехники' }, BANNER_CATS.filter(([k]) => meta.categories[k]).map(([k, label, ic]) => h('a', { class: 'spb-cat', href: '/special/?category=' + k + '#sp-results' }, tile('ic-' + ic + '.svg', label)))))));
}

async function detail(id) {
  let l;
  try { l = await api('/api/special/listings/' + encodeURIComponent(id)); }
  catch (e) {
    return root.replaceChildren(e.status === 404 ? emptyState({ title: 'Объявление не найдено', text: 'Возможно, оно снято с публикации.' }) : errorState(null, () => location.reload()),
      h('a', { class: 'btn btn-line', href: '/special/' }, 'В каталог'));
  }
  document.title = `${l.title} — аренда спецтехники`;
  if (meta.open) document.head.append(h('link', { rel: 'canonical', href: `${location.origin}/special/?id=${l.id}` }));
  recordView(l.id);
  const buttons = [['whatsapp', 'WhatsApp', 'btn-y'], ['call', 'Позвонить', 'btn-dark'], ['telegram', 'Telegram', 'btn-line']].filter(([k]) => l.contacts[k]);
  const run = createContactAction({ fetchContact: (kind) => getContact(l.id, kind), navigate: (url) => { location.href = contactNavUrl(url); }, onError: (m) => toast(m, 'error') });
  root.replaceChildren(previewNote() || '', h('a', { href: '/special/' }, '← Все объявления'),
    h('div', { class: 'sp-detail' },
      h('div', { class: 'sp-photos' }, l.photo_ids.length ? l.photo_ids.map((p) => img(p, l.title)) : placeholder('Нет фото')),
      h('div', {},
        h('div', { class: 'acc-meta' }, `${l.category_name} · ${l.city} · ID ${l.id}`),
        h('h1', {}, l.title),
        prices(l).map(([u, v]) => h('div', { class: 'price' }, h('b', {}, money(v)), h('small', {}, UNIT[u]))),
        h('div', { class: 'sp-tags' }, tags(l).map((t) => h('span', {}, t))),
        h('div', { class: 'sp-contacts' }, buttons.map(([k, t, c]) => h('button', { class: 'btn ' + c, type: 'button', onclick: () => run(k) }, t))),
        l.owner_name ? h('p', { class: 'cab-note' }, 'Арендодатель: ' + l.owner_name) : null,
        h('dl', { class: 'sp-dl' }, [['Год выпуска', l.year], ...specs(l)].flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])),
        l.description ? [h('h2', {}, 'Описание'), h('p', {}, l.description)] : null,
        l.terms ? [h('h2', {}, 'Условия'), h('p', {}, l.terms)] : null,
        reportBlock(l.id))));
}

try {
  meta = await api('/api/special/meta');
  if (!meta.open && !meta.preview) root.replaceChildren(h('h1', {}, 'Аренда спецтехники'), emptyState({ title: 'Раздел скоро откроется', text: 'Сейчас мы собираем первые объявления.' }),
    h('p', {}, h('a', { class: 'btn btn-y', href: '/special/place/' }, 'Разместить технику')));
  else {
    const id = new URLSearchParams(location.search).get('id');
    await (id ? detail(id) : catalog());
  }
} catch { root.replaceChildren(errorState(null, () => location.reload())); }
