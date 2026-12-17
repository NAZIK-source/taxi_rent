// Уровень арендодателя: значок (отдельно от имени и инициалов) + пояснение по нажатию (работает на телефоне, без hover) и панель кабинета.
// Все данные приходят с сервера (src/services/levels.ts); здесь только отображение.
import { h } from './ui.js?v=3d3a821bbe';

const CAPTION = 'Уровень отражает стаж размещения. Отзывы водителей пока не учитываются.';
let seq = 0;

/** Значок уровня для публичной карточки: кнопка раскрывает короткое пояснение под значком. */
export function levelBadge(lv) {
  if (!lv || !lv.title) return null;
  const id = 'lvl-pop-' + (++seq);
  const pop = h('span', { class: 'lvl-pop', id, role: 'note', hidden: '' },
    h('b', {}, 'Уровень «' + lv.title + '»'),
    h('span', {}, 'Присвоен за стаж размещения: ' + lv.criteria + '.'),
    h('span', { class: 'lvl-cap' }, lv.caption || CAPTION));
  const btn = h('button', { class: 'lvl-badge lvl-' + lv.level, type: 'button', 'aria-expanded': 'false', 'aria-controls': id, 'aria-label': 'Уровень арендодателя: ' + lv.title + '. Нажмите, чтобы узнать, за что он присвоен' },
    h('span', { class: 'lvl-dot', 'aria-hidden': 'true' }, String(lv.level)), h('span', {}, lv.title));
  btn.addEventListener('click', () => { const open = pop.hasAttribute('hidden'); pop.toggleAttribute('hidden', !open); btn.setAttribute('aria-expanded', String(open)); });
  return h('span', { class: 'lvl-wrap' }, btn, pop);
}

/** Панель уровня в кабинете: текущий, следующий, что осталось, список всех уровней. */
export function levelPanel(lv) {
  if (!lv) return null;
  const cur = lv.current;
  const head = cur
    ? h('div', { class: 'lvl-head' }, levelBadge({ level: cur.level, title: cur.title, criteria: cur.criteria, caption: lv.caption }), lv.note ? h('span', { class: 'lvl-note' }, lv.note) : null)
    : h('div', { class: 'lvl-head' }, h('b', { class: 'lvl-none' }, 'Пока нет публикаций'));
  const since = lv.first_published_at ? h('p', { class: 'lvl-since' }, 'Первая одобренная публикация: ' + new Date(lv.first_published_at).toLocaleDateString('ru-RU')) : null;
  const intro = lv.empty_hint ? h('p', { class: 'lvl-text' }, lv.empty_hint) : null;
  const next = lv.next ? h('div', { class: 'lvl-next' },
    h('b', {}, 'Следующий уровень: ' + lv.next.title),
    h('ul', {}, (lv.need || []).map((t) => h('li', {}, t)))) : null;
  const list = h('ol', { class: 'lvl-list' }, lv.levels.map((L) => h('li', { class: 'lvl-item lvl-st-' + L.state, ...(L.state === 'current' ? { 'aria-current': 'true' } : {}) },
    h('span', { class: 'lvl-dot lvl-' + L.level, 'aria-hidden': 'true' }, String(L.level)),
    h('span', { class: 'lvl-it' }, h('b', {}, L.title + (L.state === 'unavailable' ? ' — пока недоступен' : L.state === 'current' ? ' — ваш уровень' : '')), h('span', {}, L.criteria)))));
  return h('section', { class: 'cab-level', 'aria-label': 'Уровень арендодателя' },
    h('h2', {}, 'Уровень арендодателя'), head, since, intro, next, list, h('p', { class: 'lvl-cap' }, lv.caption || CAPTION));
}
