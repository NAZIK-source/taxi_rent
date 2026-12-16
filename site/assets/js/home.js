import { getListings, getMeta } from './api.js';
import { HERO_IMAGE } from './config.js';
import { botButton, carCard, emptyState, errorState, fillSelect, h, initChrome, skeletons } from './ui.js';

initChrome();

// ── поиск: города и марки берём из API; если API недоступен, форма всё равно ведёт в каталог ──
(async () => {
  try {
    const meta = await getMeta();
    fillSelect(document.getElementById('s-city'), meta.cities.map((c) => ({ value: c.slug, label: c.name })), 'Любой город');
    fillSelect(document.getElementById('s-make'), meta.makes.map((m) => ({ value: m.make, label: `${m.make} (${m.n})` })), 'Любая марка');
  } catch { /* селекты остаются с вариантом «любой» */ }
})();

document.getElementById('search').addEventListener('submit', (e) => {
  // Пустые поля не попадают в URL каталога.
  e.preventDefault();
  const f = new FormData(e.currentTarget), u = new URLSearchParams();
  for (const [k, v] of f.entries()) if (String(v).trim() !== '') u.set(k, String(v).trim());
  location.href = '/cars/' + (u.toString() ? '?' + u : '');
});

// ── свежие объявления ──
const grid = document.getElementById('fresh-grid');
async function loadFresh() {
  grid.replaceChildren(...skeletons(3));
  try {
    const { total, items } = await getListings({ sort: 'new', limit: 6 });
    if (!items.length) {
      grid.classList.remove('g3'); grid.replaceChildren(emptyState({
        title: 'Объявлений пока нет',
        text: 'Каталог наполняется. Если вы сдаёте автомобиль, разместите первое объявление через Telegram-бота.',
        actions: [botButton('Разместить авто'), h('a', { class: 'btn btn-line', href: '/cars/' }, 'Открыть каталог')],
      }));
      document.getElementById('fresh-sub').textContent = 'Здесь появятся новые предложения арендодателей';
      return;
    }
    grid.classList.add('g3');
    grid.replaceChildren(...items.map(carCard));
    document.getElementById('fresh-sub').textContent = `Всего в каталоге: ${total}`;
  } catch (err) {
    grid.classList.remove('g3'); grid.replaceChildren(errorState(err, loadFresh));
  }
}
loadFresh();

// Hero-фото: показывается, только если в config.js задан HERO_IMAGE (asset с подтверждёнными правами).
(() => {
  const box = document.getElementById('hero-photo');
  if (!box || !HERO_IMAGE) return;
  const img = new Image();
  img.alt = 'Седан для работы в такси';
  img.decoding = 'async';
  img.onload = () => { box.append(img); box.hidden = false; box.parentElement.classList.add('has-photo'); };
  img.src = HERO_IMAGE;
})();
