import { ApiError, getContact, getListing, photoUrl, recordView } from './api.js?v=b41041b152';
import { reportBlock } from './report.js?v=c8c47ff12e';
import { createContactAction, contactNavUrl } from './contact.js?v=0dce5541bd';
import { track } from './analytics.js?v=76ac44716a';
import { levelBadge } from './level.js?v=d1d2074a10';
import { botButton, conditionBadges, emptyState, fuelLabel, gearLabel, h, initChrome, mainPrice, money, photoImg, placeholder, toast } from './ui.js?v=02cf691aea';

initChrome();
const view = document.getElementById('view');
const idRaw = new URLSearchParams(location.search).get('id');
const id = /^[1-9][0-9]{0,9}$/.test(idRaw || '') ? Number(idRaw) : null;

/** Мета для поисковиков: canonical, og:url, описание, JSON-LD (Product+Offer). Не активное объявление (сдано/приостановлено) — noindex. */
function seo(l, title) {
  const url = `${location.origin}/car/?id=${Number(l.id)}`;
  const put = (sel, make, attr, val) => { let n = document.head.querySelector(sel); if (!n) { n = document.createElement(make); document.head.append(n); } n.setAttribute(attr[0], attr[1]); n.setAttribute(attr[2], val); return n; };
  put('link[rel="canonical"]', 'link', ['rel', 'canonical', 'href'], url);
  const desc = (l.description || `${title}: аренда для работы в такси, ${l.city}.`).replace(/\s+/g, ' ').trim().slice(0, 200);
  put('meta[name="description"]', 'meta', ['name', 'description', 'content'], desc);
  put('meta[property="og:url"]', 'meta', ['property', 'og:url', 'content'], url);
  put('meta[property="og:title"]', 'meta', ['property', 'og:title', 'content'], document.title);
  put('meta[property="og:description"]', 'meta', ['property', 'og:description', 'content'], desc);
  const pid = Array.isArray(l.photo_ids) && l.photo_ids[0];
  if (pid) put('meta[property="og:image"]', 'meta', ['property', 'og:image', 'content'], location.origin + photoUrl(pid));
  if (l.status !== 'active') put('meta[name="robots"]', 'meta', ['name', 'robots', 'content'], 'noindex, follow');
  const price = l.price_day || l.price_week || l.price_month;
  const ld = { '@context': 'https://schema.org', '@type': 'Product', name: title, description: desc, url, ...(pid ? { image: location.origin + photoUrl(pid) } : {}), ...(l.make ? { brand: { '@type': 'Brand', name: l.make } } : {}),
    ...(price ? { offers: { '@type': 'Offer', url, priceCurrency: 'KZT', price: String(price), availability: l.status === 'active' ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock' } } : {}) };
  if (document.head.querySelector('script[type="application/ld+json"]')) return;     // уже выдан сервером
  const s = document.createElement('script'); s.type = 'application/ld+json'; s.textContent = JSON.stringify(ld); document.head.append(s);
}

const notFound = (text) => { const m = document.createElement('meta'); m.name = 'robots'; m.content = 'noindex'; document.head.append(m); return notFound2(text); };
const notFound2 = (text) => view.replaceChildren(emptyState({
  title: 'Объявление не найдено', text,
  actions: [h('a', { class: 'btn btn-y', href: '/cars/' }, 'Открыть каталог')],
}));

async function init() {
  if (!id) return notFound('Ссылка некорректна. Выберите автомобиль в каталоге.');
  let l;
  try { l = await getListing(id); }
  catch (e) {
    if (e instanceof ApiError && e.status === 404) return notFound('Оно могло быть снято с публикации или ещё не опубликовано.');
    return view.replaceChildren(emptyState({ title: 'Не удалось загрузить объявление', text: (e.message || 'Ошибка') + '. Попробуйте ещё раз.', actions: [h('button', { class: 'btn btn-dark', type: 'button', onclick: () => location.reload() }, 'Обновить')] }));
  }
  render(l);
  if (l.status === 'active') { recordView(id); track('view_item', { item_id: l.id, item_name: l.title }, String(l.id)); }
}

function gallery(l, title) {
  const photos = Array.isArray(l.photo_ids) ? l.photo_ids : [];
  if (!photos.length) return h('div', { class: 'gal' }, h('div', { class: 'gal-main' }, placeholder()));
  const track = h('div', { class: 'gal-track', tabindex: '0', 'aria-label': 'Фотографии автомобиля' },
    photos.map((pid, i) => h('div', {}, photoImg(pid, `${title} — фото ${i + 1}`, i === 0))));
  const count = h('div', { class: 'gal-count' }, `1 / ${photos.length}`);
  const go = (i) => { const n = Math.max(0, Math.min(photos.length - 1, i)); track.scrollTo({ left: n * track.clientWidth, behavior: 'smooth' }); };
  const cur = () => Math.round(track.scrollLeft / Math.max(1, track.clientWidth));
  const thumbs = photos.length > 1 ? h('div', { class: 'thumbs' }, photos.map((pid, i) => {
    const b = h('button', { type: 'button', 'aria-label': `Фото ${i + 1}`, 'aria-current': i === 0 ? 'true' : 'false', onclick: () => go(i) });
    const im = h('img', { src: photoUrl(pid), alt: '', loading: 'lazy', decoding: 'async' }); im.addEventListener('error', () => im.remove(), { once: true });
    b.append(im); return b;
  })) : null;
  track.addEventListener('scroll', () => {
    const i = cur(); count.textContent = `${i + 1} / ${photos.length}`;
    thumbs && [...thumbs.children].forEach((b, k) => b.setAttribute('aria-current', String(k === i)));
  }, { passive: true });
  track.addEventListener('keydown', (e) => { if (e.key === 'ArrowRight') go(cur() + 1); if (e.key === 'ArrowLeft') go(cur() - 1); });
  const main = h('div', { class: 'gal-main' }, track,
    photos.length > 1 ? h('button', { class: 'gal-nav l', type: 'button', 'aria-label': 'Предыдущее фото', onclick: () => go(cur() - 1) }, '‹') : null,
    photos.length > 1 ? h('button', { class: 'gal-nav r', type: 'button', 'aria-label': 'Следующее фото', onclick: () => go(cur() + 1) }, '›') : null,
    photos.length > 1 ? count : null);
  return h('div', { class: 'gal' }, main, thumbs);
}

function contactButtons(l, cls) {
  if (l.status !== 'active') return [];
  const defs = [
    ['call', 'Позвонить', 'btn btn-y', l.contacts.call],
    ['whatsapp', 'WhatsApp', 'btn btn-wa', l.contacts.whatsapp],
    ['telegram', 'Telegram', 'btn btn-tg', l.contacts.telegram],
  ];
  return defs.filter((d) => d[3]).map(([kind, label, c]) => h('button', { class: `${c} ${cls}`, type: 'button', 'data-kind': kind, onclick: () => { track('contact_click', { method: kind, item_id: id }); contact(kind); } }, label));
}

// Одно нажатие = один запрос контакта и одна навигация в этой вкладке (без window.open: он при noopener возвращает null
// даже после успешного открытия и давал вторую навигацию). Пока идёт обращение, все кнопки связи отключены.
const LABEL = { call: 'Позвонить', whatsapp: 'WhatsApp', telegram: 'Telegram' };
const cbtns = () => [...document.querySelectorAll('.cbtn')];
const contact = createContactAction({
  fetchContact: (kind) => getContact(id, kind),
  navigate: (url) => location.assign(contactNavUrl(url)),
  onStart: (kind) => {
    document.querySelectorAll('.cerr').forEach((n) => n.remove());
    cbtns().forEach((b) => { b.disabled = true; if (b.dataset.kind === kind) b.textContent = 'Открываем…'; });
  },
  onEnd: () => cbtns().forEach((b) => { b.disabled = false; b.textContent = LABEL[b.dataset.kind] || b.textContent; }),
  onNavigated: () => closeSheet(),
  onError: (msg) => {
    const box = document.querySelector('.sheet-list') || document.getElementById('contacts');
    box && box.append(h('p', { class: 'err cerr', role: 'alert' }, msg));
    toast(msg);
  },
});
// Возврат кнопкой «Назад» из восстановленной страницы (bfcache): кнопки снова доступны.
window.addEventListener('pageshow', (e) => { if (e.persisted) contact.reset(); });

function render(l) {
  const title = l.title || `${l.make} ${l.model} ${l.year}`;
  document.title = `${title} — аренда для такси, ${l.city} | TaxiRent`;
  try { seo(l, title); } catch { /* мета не должна ломать страницу */ }
  document.getElementById('crumb').textContent = title;
  const p = mainPrice(l);
  const price = (label, v, main) => v != null ? h('div', { class: 'pr' + (main ? ' main' : '') }, h('span', {}, label), h('b', {}, money(v))) : null;
  const cb = contactButtons(l, 'cbtn');
  const active = l.status === 'active';

  const specs = [['Марка', l.make], ['Модель', l.model], ['Год', l.year], ['Коробка', gearLabel(l.gearbox)], ['Топливо', fuelLabel(l.fuel)], ['Класс', l.car_class], ['Город', l.city]]
    .filter((s) => s[1]);

  const aside = h('aside', { class: 'aside' }, h('div', { class: 'panel' },
    !active ? h('div', { class: 'banner' }, l.status === 'rented' ? 'Автомобиль сейчас сдан' : 'Объявление приостановлено владельцем') : null,
    h('div', { class: 'prices' }, price('В сутки', l.price_day, true), price('В неделю', l.price_week, !l.price_day && !!l.price_week), price('В месяц', l.price_month, !l.price_day && !l.price_week)),
    h('div', { class: 'pills' }, l.deposit > 0 ? h('span', { class: 'pill y' }, 'Залог ' + money(l.deposit)) : h('span', { class: 'pill' }, 'Залог не указан')),
    cb.length ? h('div', { class: 'contacts', id: 'contacts' }, cb, h('p', { class: 'note' }, 'Контакты откроются после нажатия. Скажите, что нашли объявление на TaxiRent.')) : null,
    active && !cb.length ? h('p', { class: 'note' }, 'Владелец не указал способ связи.') : null,
    h('button', { class: 'btn btn-line btn-sm', type: 'button', onclick: share }, 'Поделиться'), reportBlock(l.id)));

  const head = h('div', { class: 'c-head' },
    h('div', { style: 'margin-bottom:14px' }, h('h1', {}, title), h('div', { class: 'loc', style: 'margin-top:8px' }, h('span', {}, '📍 ' + l.city), h('span', { class: 'idline' }, 'ID: ' + Number(l.id)), l.owner_name ? h('span', {}, 'Арендодатель: ' + l.owner_name) : null, levelBadge(l.owner_level))),
    gallery(l, title));
  const info = h('div', { class: 'info c-info' },
    h('section', {}, h('h2', {}, 'Условия аренды'), h('div', { class: 'pills' }, conditionBadges(l).map((b) => h('span', { class: 'pill' + (b.y ? ' y' : '') }, b.t)))),
    l.fleet_terms ? h('section', {}, h('h2', {}, 'Условия парка'), h('p', { class: 'txt' }, l.fleet_terms)) : null,
    h('section', {}, h('h2', {}, 'Характеристики'), h('dl', { class: 'specs' }, specs.map(([k, v]) => h('div', {}, h('dt', {}, k), h('dd', {}, String(v)))))),
    l.description ? h('section', {}, h('h2', {}, 'Описание'), h('p', { class: 'txt' }, l.description)) : null,
    h('section', {}, h('p', { class: 'note' }, 'TaxiRent публикует объявления арендодателей. Условия, документы и оплата согласуются напрямую с владельцем.')));
  aside.classList.add('c-aside');
  view.replaceChildren(h('div', { class: 'car' }, head, aside, info));

  if (cb.length) document.body.append(h('div', { class: 'mbar', id: 'mbar' },
    h('button', { class: 'btn btn-y', type: 'button', onclick: () => openSheet(l) }, 'Связаться с владельцем')));
  void p;
}

let sheetEl = null, sheetPrevFocus = null;
function closeSheet() {
  if (!sheetEl) return;
  sheetEl.remove(); sheetEl = null; document.removeEventListener('keydown', sheetKey);
  if (sheetPrevFocus && sheetPrevFocus.focus) sheetPrevFocus.focus();
}
function sheetKey(e) { if (e.key === 'Escape') closeSheet(); }
function openSheet(l) {
  if (sheetEl) return;
  sheetPrevFocus = document.activeElement;
  const list = h('div', { class: 'sheet-list' }, contactButtons(l, 'cbtn'));
  sheetEl = h('div', { class: 'sheet-bg', onclick: (e) => { if (e.target === sheetEl) closeSheet(); } },
    h('div', { class: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Связаться с владельцем' },
      h('h3', {}, 'Связаться с владельцем'),
      h('p', { class: 'note' }, 'Выберите удобный способ. Скажите, что нашли объявление на TaxiRent.'),
      list,
      h('button', { class: 'btn btn-line sheet-x', type: 'button', onclick: closeSheet }, 'Закрыть')));
  document.body.append(sheetEl);
  document.addEventListener('keydown', sheetKey);
  const first = list.querySelector('button'); first && first.focus();
}

async function share() {
  const data = { title: document.title, url: location.href };
  try {
    if (navigator.share) await navigator.share(data);
    else { await navigator.clipboard.writeText(location.href); toast('Ссылка скопирована'); }
  } catch { /* пользователь закрыл окно «Поделиться» */ }
}

init();
