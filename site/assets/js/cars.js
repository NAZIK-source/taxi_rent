import { catalogSearch, getListings, getMeta } from './api.js?v=77e3430444';
import { track } from './analytics.js?v=ddd39c0064';
import { PAGE_SIZE } from './config.js?v=2e2cbf29eb';
import { botButton, carCard, emptyState, errorState, fillSelect, h, initChrome, skeletons } from './ui.js?v=4933c79bf1';

initChrome();

const $ = (id) => document.getElementById(id);
const applyBtn = $('f-apply');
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
  for (const k of ['city', 'taxiApp', 'yearMin']) if (form.elements[k].value !== (p[k] || '')) form.elements[k].value = '';
}
const urlParams = () => Object.fromEntries(new URLSearchParams(location.search));
function pushUrl(p, replace) {
  const qs = new URLSearchParams(p).toString();
  const url = location.pathname + (qs ? '?' + qs : '');
  (replace ? history.replaceState : history.pushState).call(history, null, '', url);
}
const ADV = ['model', 'priceWeekMax', 'priceMonthMax', 'depositMax', 'taxiApp', 'yearMin', 'gearbox', 'fuel'];
const LABELS = { city: 'Город', make: 'Марка', model: 'Модель', priceMin: 'От', priceMax: 'До', priceWeekMax: 'В неделю до', priceMonthMax: 'В месяц до', depositMax: 'Залог до', yearMin: 'Год от', gearbox: 'Коробка', fuel: 'Топливо', taxiApp: 'Такси' };
const FLAG_LABELS = { noDownpayment: 'Без первого взноса', buyout: 'С выкупом', unlimitedMileage: 'Без лимита пробега', delivery: 'Доставка' };
const adv = $('f-adv');
const isDesktop = () => matchMedia('(min-width: 980px)').matches;
function activeLabel(k, p) {
  if (FLAG_LABELS[k]) return FLAG_LABELS[k];
  const el = form.elements[k];
  const v = el && el.tagName === 'SELECT' ? (el.selectedOptions[0] ? el.selectedOptions[0].textContent.replace(/\s*\(\d+\)$/, '') : p[k]) : p[k];
  const num = /^(priceMin|priceMax|priceWeekMax|priceMonthMax|depositMax)$/.test(k);
  return `${LABELS[k]}: ${num ? new Intl.NumberFormat('ru-RU').format(Number(p[k])) + ' ₸' : v}`;
}
function renderActive(p) {
  const box = $('active-f'); const keys = Object.keys(p).filter((k) => k !== 'sort');
  box.hidden = keys.length === 0;
  box.replaceChildren(...keys.map((k) => h('button', { class: 'af', type: 'button', 'aria-label': 'Убрать фильтр: ' + activeLabel(k, p), onclick: () => { const q = readForm(); delete q[k]; writeForm(q); apply(); } }, activeLabel(k, p), h('span', { 'aria-hidden': 'true' }, '×'))),
    ...(keys.length > 1 ? [h('button', { class: 'af af-reset', type: 'button', onclick: reset }, 'Сбросить всё')] : []));
}
function badge(p) {
  const n = Object.keys(p).filter((k) => k !== 'sort').length;
  const b = $('f-badge'); b.hidden = n === 0; b.textContent = n;
  const na = ADV.filter((k) => p[k]).length; const ab = $('f-adv-badge'); ab.hidden = na === 0; ab.textContent = na;
  if (na > 0 || isDesktop()) adv.open = true;
  renderActive(p);
}

// Аналитика: в событие поиска попадают ТОЛЬКО значения, подтверждённые справочником (марка/модель — точное совпадение с name_en из каталога,
// город — slug из справочника городов). Всё набранное вручную и не найденное в справочнике (имена, телефоны, токены) в GA не отправляется.
let knownCities = new Set();
async function confirmedSearch(p) {
  let term = '', slug;
  try {
    const mk = (p.make || '').trim(), md = (p.model || '').trim(), out = [];
    if (mk) { const m = (await catalogSearch({ q: mk, kind: 'make', limit: 1 })).makes?.[0]; if (m && m.name_en.toLowerCase() === mk.toLowerCase()) { out.push(m.name_en); slug = m.slug; } }
    if (md && (!mk || slug)) { const r = (await catalogSearch({ q: md, kind: 'model', make: slug, limit: 1 })).models?.[0]; if (r && r.name_en.toLowerCase() === md.toLowerCase()) out.push(r.name_en); }
    term = out.join(' ');
  } catch { term = ''; }
  return { term, city: knownCities.has(p.city) ? p.city : '' };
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
    if (!append && Object.keys(p).some((k) => k !== 'sort')) {                      // поиск: только выбранные из справочника марка/модель и город; свободный текст и цены не отправляются
      const key = JSON.stringify(p);
      confirmedSearch(p).then((c) => track('search', { search_term: c.term, city: c.city }, key));
    }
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
      applyBtn.textContent = `Показать результаты (${total})`;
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
let fPrev = null;
const sheetOpen = () => panel.classList.contains('open');
function openF() {
  fPrev = document.activeElement; panel.classList.add('open'); document.body.classList.add('lock');
  panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-modal', 'true');
  $('f-close').focus();
}
function closeF() {
  if (!sheetOpen()) return;
  panel.classList.remove('open'); document.body.classList.remove('lock');
  panel.removeAttribute('role'); panel.removeAttribute('aria-modal');
  if (fPrev && fPrev.focus) fPrev.focus();
}
$('f-open').addEventListener('click', openF);
$('f-close').addEventListener('click', closeF);
$('f-apply').addEventListener('click', () => { clearTimeout(t); apply(); closeF(); window.scrollTo({ top: 0, behavior: 'smooth' }); });
panel.addEventListener('click', (e) => { if (e.target === panel) closeF(); });
document.addEventListener('keydown', (e) => {
  if (!sheetOpen()) return;
  if (e.key === 'Escape') { closeF(); return; }
  if (e.key !== 'Tab') return;           // ловушка фокуса внутри шторки
  const f = [...panel.querySelectorAll('button, input, select, summary, a[href]')].filter((n) => !n.disabled && n.offsetParent !== null);
  if (!f.length) return;
  const first = f[0], last = f[f.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
});
matchMedia('(min-width: 980px)').addEventListener('change', () => { if (isDesktop()) { closeF(); adv.open = true; } });

// ── старт: справочники из API, затем фильтры из URL ──
let catalogInit = () => {};
// Автодополнение марки и модели по справочнику (RU/EN, опечатки). Ошибки справочника не мешают вводу и фильтру.
{
  const mkInp = form.elements.make, mkDl = $('f-make-list'), inp = form.elements.model, dl = $('f-model-list');
  let tMk = 0, tMd = 0, sMk = 0, sMd = 0, prevMake = '';
  let metaMakes = [];
  const opt = (v, label) => h('option', { value: v }, label);
  const showMeta = () => mkDl.replaceChildren(...metaMakes.map((m) => opt(m.make, `${m.n}`)));
  const suggestMake = async () => {
    const my = ++sMk;
    if (!mkInp.value.trim()) return showMeta();
    try {
      const r = await catalogSearch({ q: mkInp.value, kind: 'make', limit: 10 });
      if (my !== sMk) return;
      mkDl.replaceChildren(...(r.makes || []).map((m) => opt(m.name_en, m.name_ru && m.name_ru !== m.name_en ? m.name_ru : '')));
    } catch { /* без подсказок */ }
  };
  const suggestModel = async () => {
    const my = ++sMd;
    try {
      const mk = mkInp.value.trim();
      let slug;
      if (mk) slug = (await catalogSearch({ q: mk, kind: 'make', limit: 1 })).makes?.[0]?.slug;
      const r = await catalogSearch({ q: inp.value, kind: 'model', make: slug, limit: 10 });
      if (my !== sMd) return;
      dl.replaceChildren(...(r.models || []).map((m) => opt(m.name_en, [m.make_name, m.name_ru].filter(Boolean).join(' · '))));
    } catch { /* без подсказок */ }
  };
  // Подтверждение марки (выбор из списка / уход из поля): русское или неточное название → каноническое; смена марки сбрасывает модель.
  const commitMake = async () => {
    const v = mkInp.value.trim();
    if (v) {
      try { const m = (await catalogSearch({ q: v, kind: 'make', limit: 1 })).makes?.[0]; if (m && mkInp.value.trim() === v) mkInp.value = m.name_en; } catch { /* оставляем как набрано */ }
    }
    if (mkInp.value.trim().toLowerCase() !== prevMake.toLowerCase()) { inp.value = ''; dl.replaceChildren(); }
    prevMake = mkInp.value.trim();
  };
  mkInp.addEventListener('input', () => { clearTimeout(tMk); tMk = setTimeout(suggestMake, 200); });
  mkInp.addEventListener('focus', suggestMake);
  mkInp.addEventListener('change', commitMake);
  inp.setAttribute('list', 'f-model-list');
  inp.addEventListener('input', () => { clearTimeout(tMd); tMd = setTimeout(suggestModel, 200); });
  inp.addEventListener('focus', suggestModel);
  catalogInit = (makes, initial) => { if (makes) metaMakes = makes; if (initial !== undefined) prevMake = initial; showMeta(); };
}

(async () => {
  const yr = new Date().getFullYear();
  fillSelect($('f-year'), Array.from({ length: 16 }, (_, i) => ({ value: yr - i, label: `${yr - i} и новее` })), 'Любой');
  try {
    const meta = await getMeta();
    fillSelect($('f-city'), meta.cities.map((c) => ({ value: c.slug, label: c.name })), 'Все города');
    knownCities = new Set(meta.cities.map((c) => c.slug));
    catalogInit(meta.makes);
    fillSelect($('f-app'), meta.taxiApps.map((a) => ({ value: a.id, label: a.name })), 'Любое');
  } catch {
    fillSelect($('f-city'), [], 'Все города'); fillSelect($('f-app'), [], 'Любое');
  }
  const p = urlParams();
  writeForm(p); catalogInit(null, p.make || ''); badge(readForm());
  load();
})();
