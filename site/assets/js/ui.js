// Общие помощники интерфейса. Весь текст из API вставляется через textContent — HTML из данных не исполняется.
import { photoUrl } from './api.js?v=77e3430444';
import { watchCard } from './stats.js?v=8fd41c73a8';
import { BOT_URL } from './config.js?v=2e2cbf29eb';

export function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v === null || v === undefined) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return el;
}

const NS = 'http://www.w3.org/2000/svg';
export const CAR_PATH = 'M3 33c0-3 2-5 5-6l7-9c2-2 4-3 7-3h22c3 0 5 1 7 3l7 9c3 1 5 3 5 6v5c0 1-1 2-2 2h-4a7 7 0 0 1-14 0H27a7 7 0 0 1-14 0H5c-1 0-2-1-2-2z';
export function carIcon() {
  const s = document.createElementNS(NS, 'svg');
  s.setAttribute('viewBox', '0 0 64 48'); s.setAttribute('fill', 'currentColor'); s.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(NS, 'path'); p.setAttribute('d', CAR_PATH); s.append(p);
  return s;
}

export const money = (n) => (n == null ? '' : new Intl.NumberFormat('ru-RU').format(n).replace(/ /g, ' ') + ' ₸');
const GEAR = { auto: 'Автомат', manual: 'Механика' };
const FUEL = { petrol: 'Бензин', gas: 'Газ', hybrid: 'Гибрид', diesel: 'Дизель', electric: 'Электро' };
export const gearLabel = (v) => GEAR[v] || null;
export const fuelLabel = (v) => FUEL[v] || null;
const APPS = { yandex_go: 'Yandex Go', indrive: 'inDrive', other: 'Другие приложения' };
export const appLabel = (v) => APPS[v] || v;

/** Главная цена: сутки → неделя → месяц (что указано владельцем). */
export function mainPrice(l) {
  if (l.price_day != null) return { value: l.price_day, unit: 'в сутки' };
  if (l.price_week != null) return { value: l.price_week, unit: 'в неделю' };
  if (l.price_month != null) return { value: l.price_month, unit: 'в месяц' };
  return null;
}

/** Условия аренды как короткие метки. Только то, что реально указано в объявлении. */
export function conditionBadges(l) {
  const out = [];
  if (l.no_downpayment) out.push({ t: 'Без первого взноса', y: true });
  if (l.buyout) out.push({ t: 'С выкупом', y: true });
  if (l.delivery) out.push({ t: 'Доставка', y: false });
  if (l.mileage_limit_km == null) out.push({ t: 'Без лимита пробега', y: false });
  else out.push({ t: `Лимит пробега ${new Intl.NumberFormat('ru-RU').format(l.mileage_limit_km)} км`, y: false });
  for (const a of l.taxi_apps || []) out.push({ t: appLabel(a), y: false });
  return out;
}

export function photoImg(id, alt, eager = false) {
  const img = h('img', { src: photoUrl(id), alt, decoding: 'async', loading: eager ? 'eager' : 'lazy' });
  img.addEventListener('error', () => img.replaceWith(placeholder('Фото недоступно')), { once: true });
  return img;
}
export function placeholder(text = 'Фото не добавлено') {
  return h('div', { class: 'ph' }, carIcon(), h('span', {}, text));
}

export function carCard(l) {
  const title = l.title || `${l.make} ${l.model} ${l.year}`;
  const p = mainPrice(l);
  const photos = Array.isArray(l.photo_ids) ? l.photo_ids : [];
  const extra = [];
  if (l.price_day != null && l.price_week != null) extra.push(`${money(l.price_week)} / неделя`);
  if (l.price_day != null && l.price_month != null) extra.push(`${money(l.price_month)} / месяц`);
  const badges = conditionBadges(l);
  const acc = badges.filter((b) => b.y), rest = badges.filter((b) => !b.y);
  const ic = (n) => h('i', { class: 'ico ico-' + n, 'aria-hidden': 'true' });
  return watchCard(Number(l.id), h('a', { class: 'card', href: `/car/?id=${Number(l.id)}`, 'aria-label': title },
    h('div', { class: 'card-img' }, photos.length ? photoImg(photos[0], title) : placeholder(),
      acc.length ? h('div', { class: 'tags' }, acc.map((b) => h('span', { class: 'tag' }, b.t))) : null),
    h('div', { class: 'card-body' },
      h('h3', {}, title),
      h('div', { class: 'price-row' },
        p ? h('div', { class: 'price' }, h('b', {}, money(p.value)), h('small', {}, p.unit)) : null,
        extra.length ? h('div', { class: 'alt' }, extra.join(' · ')) : null),
      h('div', { class: 'spec' },
        h('span', {}, ic('pin'), l.city),
        gearLabel(l.gearbox) ? h('span', {}, ic('gear'), gearLabel(l.gearbox)) : null,
        fuelLabel(l.fuel) ? h('span', {}, ic('fuel'), fuelLabel(l.fuel)) : null),
      h('div', { class: 'pills' },
        rest.map((b) => h('span', { class: 'pill' }, b.t)),
        l.deposit > 0 ? h('span', { class: 'pill' }, 'Залог ' + money(l.deposit)) : null))));
}

export const skeletons = (n) => Array.from({ length: n }, () => h('div', { class: 'skel', 'aria-hidden': 'true' }));

export function emptyState({ title, text, actions = [] }) {
  return h('div', { class: 'state', role: 'status' }, h('h3', {}, title), h('p', {}, text), h('div', { class: 'acts' }, actions));
}
export const botButton = (label = 'Разместить авто в Telegram', cls = 'btn btn-y') =>
  h('a', { class: cls, href: '/account/?place=1', 'data-bot-href': BOT_URL, target: '_blank', rel: 'noopener' }, label);   // внутренний href до проверки; auth.js ставит прямой адрес только когда это безопасно
export function errorState(err, retry) {
  return emptyState({
    title: 'Не удалось загрузить данные',
    text: err && err.message ? err.message + '. Проверьте соединение и попробуйте ещё раз.' : 'Попробуйте ещё раз.',
    actions: [h('button', { class: 'btn btn-dark', type: 'button', onclick: retry }, 'Повторить')],
  });
}

// ───── уведомления: одна очередь на страницу ─────
// До 3 видимых; одинаковые (вид + текст) объединяются счётчиком; ошибки не вытесняются обычными сообщениями и живут дольше;
// контейнер сам уходит туда, где не закрывает поля и кнопки (низ → верх), а при открытом окне показывается внутри окна.
const T = { items: [], queue: [], box: null, raf: 0 };
const T_MAX = 3, T_MS = { error: 6500, info: 2800 };
const interactive = 'button, a[href], input, select, textarea, [role=button]';
function toastBox() {
  if (!T.box) {
    T.box = h('div', { id: 'toasts', 'aria-live': 'polite', 'aria-atomic': 'false' });
    new MutationObserver(() => placeToasts()).observe(document.body, { childList: true });          // окно открылось/закрылось
    addEventListener('scroll', schedulePlace, { passive: true }); addEventListener('resize', schedulePlace);
  }
  return T.box;
}
const schedulePlace = () => { if (T.items.length && !T.raf) T.raf = requestAnimationFrame(() => { T.raf = 0; placeToasts(); }); };
const overlapCount = (box) => {
  const b = box.getBoundingClientRect(); let n = 0;
  for (const e of document.querySelectorAll(interactive)) {
    if (box.contains(e)) continue;
    const r = e.getBoundingClientRect();
    if (r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight && r.left < b.right && r.right > b.left && r.top < b.bottom && r.bottom > b.top) n++;
  }
  return n;
};
function placeToasts() {
  const box = T.box; if (!box) return;
  const modal = document.querySelector('.modal-ov .modal');
  if (!T.items.length) { box.remove(); return; }
  if (modal) {                                                  // внутри окна: в потоке, после кнопок — перекрытие невозможно
    if (box.parentNode !== modal) modal.append(box);
    box.className = 'in-modal'; box.removeAttribute('data-pos'); return;
  }
  if (box.parentNode !== document.body) document.body.append(box);
  box.className = '';
  const mbar = document.querySelector('.mbar'); const lift = mbar && mbar.getBoundingClientRect().height > 0 && getComputedStyle(mbar).display !== 'none' ? mbar.getBoundingClientRect().height + 12 : 0;
  box.style.setProperty('--toast-lift', lift + 'px');
  box.dataset.pos = 'bottom'; const nb = overlapCount(box);
  if (nb === 0) return;
  box.dataset.pos = 'top'; const nt = overlapCount(box);
  if (nt >= nb) box.dataset.pos = 'bottom';
}
function toastShow(t) {
  t.node = h('div', { class: 'toast toast-' + t.kind, role: t.kind === 'error' ? 'alert' : 'status' }, h('span', { class: 'toast-t' }, t.text), h('span', { class: 'toast-n', hidden: true }));
  toastBox().append(t.node); T.items.push(t); toastArm(t); placeToasts();
}
function toastArm(t) { clearTimeout(t.timer); t.timer = setTimeout(() => toastDrop(t), T_MS[t.kind] || T_MS.info); }
function toastDrop(t) {
  clearTimeout(t.timer); t.node.remove(); T.items = T.items.filter((x) => x !== t);
  while (T.items.length < T_MAX && T.queue.length) toastShow(T.queue.shift());
  placeToasts();
}
/** Выход или смена аккаунта: все уведомления прежней сессии и их таймеры убираются сразу, очередь тоже. */
export function clearToasts() {
  for (const t of [...T.items, ...T.queue]) { clearTimeout(t.timer); if (t.node) t.node.remove(); }
  T.items = []; T.queue = []; if (T.raf) { cancelAnimationFrame(T.raf); T.raf = 0; }
  if (T.box) T.box.remove();
}
/** kind: 'info' (по умолчанию) | 'error'. Одинаковые сообщения не плодятся: растёт счётчик и обновляется таймер. */
export function toast(text, kind = 'info') {
  text = String(text ?? '').trim(); if (!text) return;
  kind = kind === 'error' ? 'error' : 'info';
  const same = (t) => t.kind === kind && t.text === text;
  const shown = T.items.find(same);
  if (shown) { shown.count += 1; const n = shown.node.querySelector('.toast-n'); n.hidden = false; n.textContent = '×' + shown.count; toastArm(shown); return; }
  const waiting = T.queue.find(same); if (waiting) { waiting.count += 1; return; }
  const t = { kind, text, count: 1, node: null, timer: 0 };
  if (T.items.length >= T_MAX) {
    const victim = T.items.find((x) => x.kind !== 'error');       // обычное сообщение уступает место, ошибка — никогда
    if (victim) toastDrop(victim);
    if (T.items.length >= T_MAX) { T.queue.push(t); return; }      // все три — ошибки: новая ждёт очереди, но не теряется
  }
  toastShow(t);
}

/** Мобильное меню и год в подвале — общие для всех страниц. */
import { initAnalytics } from './analytics.js?v=ddd39c0064';
export function initChrome() {
  initAnalytics();
  const b = document.getElementById('burger'), m = document.getElementById('mnav');
  if (b && m) b.addEventListener('click', () => {
    const open = m.hidden; m.hidden = !open; b.setAttribute('aria-expanded', String(open));
  });
  const y = document.getElementById('year'); if (y) y.textContent = new Date().getFullYear();
}

/** Опции селекта: первый пункт — «любой». */
export function fillSelect(sel, items, anyText) {
  sel.replaceChildren(h('option', { value: '' }, anyText), ...items.map((i) => h('option', { value: i.value }, i.label)));
}
