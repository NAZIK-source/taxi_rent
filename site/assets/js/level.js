// Уровень арендодателя: значок (отдельно от имени и инициалов) + пояснение по нажатию (работает на телефоне, без hover) и панель кабинета.
// Все данные приходят с сервера (src/services/levels.ts); здесь только отображение.
import { h } from './ui.js?v=02cf691aea';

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

/** Панель уровня в кабинете: по умолчанию компактно (текущий уровень, одна строка о следующем, «Подробнее об уровнях»);
 *  полный список из пяти уровней и условия — только при раскрытии. opts.open / opts.onToggle держит состояние снаружи (перерисовки его не сбрасывают). */
export function levelPanel(lv, opts = {}) {
  if (!lv) return null;
  const cur = lv.current;
  const open = !!opts.open;
  const id = 'lvl-det-' + (++seq);
  const det = h('div', { class: 'lvl-det', id },
    lv.first_published_at ? h('p', { class: 'lvl-since' }, 'Первая одобренная публикация: ' + new Date(lv.first_published_at).toLocaleDateString('ru-RU')) : null,
    lv.empty_hint ? h('p', { class: 'lvl-text' }, lv.empty_hint) : null,
    lv.next && !lv.empty_hint ? h('div', { class: 'lvl-next' }, h('b', {}, 'Следующий уровень: ' + lv.next.title), h('ul', {}, (lv.need || []).map((t) => h('li', {}, t)))) : null,
    h('ol', { class: 'lvl-list' }, lv.levels.map((L) => h('li', { class: 'lvl-item lvl-st-' + L.state, ...(L.state === 'current' ? { 'aria-current': 'true' } : {}) },
      h('span', { class: 'lvl-dot lvl-' + L.level, 'aria-hidden': 'true' }, String(L.level)),
      h('span', { class: 'lvl-it' }, h('b', {}, L.title + (L.state === 'unavailable' ? ' — пока недоступен' : L.state === 'current' ? ' — ваш уровень' : '')), h('span', {}, L.criteria))))),
    h('p', { class: 'lvl-cap' }, lv.caption || CAPTION));
  det.toggleAttribute('hidden', !open);
  const more = h('button', { class: 'lvl-more', type: 'button', 'aria-expanded': String(open), 'aria-controls': id }, open ? 'Свернуть' : (cur ? 'Подробнее об уровнях' : 'Как получить уровень'));
  more.addEventListener('click', () => {
    const now = det.hasAttribute('hidden');
    det.toggleAttribute('hidden', !now); more.setAttribute('aria-expanded', String(now));
    more.textContent = now ? 'Свернуть' : (cur ? 'Подробнее об уровнях' : 'Как получить уровень');
    if (opts.onToggle) opts.onToggle(now);
  });
  const main = h('div', { class: 'lvl-row' },
    cur ? h('span', { class: 'lvl-lab' }, 'Уровень') : null,
    cur ? levelBadge({ level: cur.level, title: cur.title, criteria: cur.criteria, caption: lv.caption }) : h('b', { class: 'lvl-none' }, 'Пока нет публикаций'),
    lv.note ? h('span', { class: 'lvl-note' }, lv.note) : null,
    cur ? null : more);
  return h('section', { class: 'cab-level' + (cur ? '' : ' lvl-empty'), 'aria-label': 'Уровень арендодателя' },
    main, cur ? h('p', { class: 'lvl-short' }, lv.short + ' ', more) : null, det);
}
