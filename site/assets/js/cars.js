import { getListings, getMeta } from './api.js';
import { PAGE_SIZE } from './config.js';
import { botButton, carCard, emptyState, errorState, fillSelect, h, initChrome, skeletons } from './ui.js';

initChrome();

const $ = (id) => document.getElementById(id);
const form = $('ff'), grid = $('grid'), moreBtn = $('more'), countEl = $('count'), sortEl = $('sort');
const FIELDS = ['city', 'make', 'model', 'priceMin', 'priceMax', 'priceWeekMax', 'priceMonthMax', 'depositMax', 'taxiApp', 'yearMin', 'gearbox', 'fuel'];
const FLAGS = ['noDownpayment', 'buyout', 'unlimitedMileage', 'delivery'];
const SORTS = ['new', 'price_asc', 'price_desc', 'updated'];

let offset = 0, total = 0, seq = 0;

// ── фильтры ⇄ URL ──
function readForm() {
  const p = {};
  for (const k of FIELDS) { const v = String(form.elements[k].value || '').trim(); if (v) p[k] = v; }
  for (const k of FLAGS) if (form.elements[k].checked) p[k] = 'true';
  if (sortEl.value !== 'new') p.sort = sortEl.value;
  return p;
}
function writeForm(p) {
  for (const k of FIELDS) form.elements[k].value = p[k] || '';
  for (const k of FLAGS) form.elements[k].checked = p[k] === 'true';
  sortEl.value = SORTS.includes(p.sort) ? p.sort : 'new';
  // Значение, которого нет в списке (например, устаревшая ссылка), не должно тихо исказить выдачу.
  for (const k of ['city', 'make', 'taxiApp', 'yearMin']) if (form.elements[k].value !== (p[k] || '')) form.elements[k].value = '';
}
const urlParams = () => Object.fromEntries(new URLSearchParams(location.search));
function pushUrl(p, replace) {
  const qs = new URLSearchParams(p).toString();
  const url = location.pathname + (qs ? '?' + qs : '');
  (replace ? history.replaceState : history.pushState).call(history, null, '', url);
}
function badge(p) {
  const n = Object.keys(p).filter((k) => k !== 'sort').length;
  const b = $('f-badge'); b.hidden = n === 0; b.textContent = n;
}

// ── загрузка ──
async function load({ append = false } = {}) {
  const my = ++seq, p = readForm();
  moreBtn.disabled = true;
  if (!append) { offset = 0; grid.replaceChildren(...skeletons(6)); moreBtn.hidden = true; countEl.textContent = 'Загрузка…'; }
  try {
    const r = await getListings({ ...p, limit: PAGE_SIZE, offset });
    if (my !== seq) return;                       // пришёл ответ на устаревший запрос
    total = r.total;
    if (!append) grid.replaceChildren();
    if (!r.items.length && !append) {
      countEl.textContent = 'Ничего не найдено';
      const filtered = Object.keys(p).some((k) => k !== 'sort');
      grid.append(emptyState(filtered
        ? { title: 'Ничего не нашлось', text: 'Попробуйте расширить фильтры: убрать часть условий или увеличить цену.', actions: [h('button', { class: 'btn btn-dark', type: 'button', onclick: reset }, 'Сбросить фильтры')] }
        : { title: 'Объявлений пока нет', text: 'Каталог наполняется. Если вы сдаёте автомобиль, разместите первое объявление через Telegram-бота.', actions: [botButton('Разместить авто')] }));
    } else {
      grid.append(...r.items.map(carCard));
      offset += r.items.length;
      countEl.textContent = `Найдено: ${total}`;
    }
    moreBtn.hidden = offset >= total;
  } catch (err) {
    if (my !== seq) return;
    if (!append) { grid.replaceChildren(errorState(err, () => load())); countEl.textContent = 'Ошибка загрузки'; }
    else { moreBtn.hidden = false; moreBtn.textContent = 'Не удалось загрузить. Повторить'; }
  } finally {
    if (my === seq) { moreBtn.disabled = false; }
  }
}
function apply() { const p = readForm(); pushUrl(p, false); badge(p); load(); }
function reset() { writeForm({}); apply(); }

let t;
form.addEventListener('input', (e) => {
  if (e.target.matches('input[type=number], input[type=text]')) { clearTimeout(t); t = setTimeout(apply, 500); }
});
form.addEventListener('change', (e) => { if (!e.target.matches('input[type=number], input[type=text]')) { clearTimeout(t); apply(); } });
sortEl.addEventListener('change', apply);
form.addEventListener('submit', (e) => e.preventDefault());
$('f-reset').addEventListener('click', reset);
moreBtn.addEventListener('click', () => { moreBtn.textContent = 'Показать ещё'; load({ append: true }); });
window.addEventListener('popstate', () => { writeForm(urlParams()); badge(readForm()); load(); });

// ── мобильная шторка ──
const panel = $('filters');
const openF = () => { panel.classList.add('open'); document.body.classList.add('lock'); };
const closeF = () => { panel.classList.remove('open'); document.body.classList.remove('lock'); };
$('f-open').addEventListener('click', openF);
$('f-close').addEventListener('click', closeF);
$('f-apply').addEventListener('click', () => { clearTimeout(t); apply(); closeF(); window.scrollTo({ top: 0, behavior: 'smooth' }); });
panel.addEventListener('click', (e) => { if (e.target === panel) closeF(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeF(); });

// ── старт: справочники из API, затем фильтры из URL ──
(async () => {
  const yr = new Date().getFullYear();
  fillSelect($('f-year'), Array.from({ length: 16 }, (_, i) => ({ value: yr - i, label: `${yr - i} и новее` })), 'Любой');
  try {
    const meta = await getMeta();
    fillSelect($('f-city'), meta.cities.map((c) => ({ value: c.slug, label: c.name })), 'Все города');
    fillSelect($('f-make'), meta.makes.map((m) => ({ value: m.make, label: `${m.make} (${m.n})` })), 'Все марки');
    fillSelect($('f-app'), meta.taxiApps.map((a) => ({ value: a.id, label: a.name })), 'Любое');
  } catch {
    fillSelect($('f-city'), [], 'Все города'); fillSelect($('f-make'), [], 'Все марки'); fillSelect($('f-app'), [], 'Любое');
  }
  const p = urlParams();
  // Марка из ссылки может отсутствовать в списке (регистр/нет объявлений) — добавим её, чтобы фильтр не потерялся.
  if (p.make) {
    const o = [...form.elements.make.options].find((x) => x.value.toLowerCase() === p.make.toLowerCase());
    if (o) p.make = o.value; else form.elements.make.append(h('option', { value: p.make }, p.make));
  }
  writeForm(p); badge(readForm());
  load();
})();
