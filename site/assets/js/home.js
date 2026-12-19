import { getListings, getMeta } from './api.js?v=b41041b152';
import { HERO_IMAGE, HERO_IMAGE_SM } from './config.js?v=2e2cbf29eb';
import { botButton, carCard, emptyState, errorState, fillSelect, h, initChrome, skeletons } from './ui.js?v=5f16326445';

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

// Hero-фото: блок есть в HTML и резервирует место через CSS (aspect-ratio), поэтому сдвига вёрстки нет.
// Если HERO_IMAGE не задан или файл не загрузился — блок убирается, макет остаётся в одну колонку.
(() => {
  const box = document.getElementById('hero-photo');
  if (!box) return;
  const drop = () => { box.parentElement.classList.add('no-photo'); box.remove(); };
  if (!HERO_IMAGE) return drop();
  const img = h('img', { src: HERO_IMAGE_SM || HERO_IMAGE, alt: 'Белая Toyota Camry на фоне гор и города', width: 1600, height: 900, decoding: 'async', fetchpriority: 'high' });
  if (HERO_IMAGE_SM) { img.srcset = `${HERO_IMAGE_SM} 900w, ${HERO_IMAGE} 1600w`; img.sizes = '(min-width: 880px) 52vw, 100vw'; }
  img.addEventListener('error', drop, { once: true });
  box.append(img);
})();
