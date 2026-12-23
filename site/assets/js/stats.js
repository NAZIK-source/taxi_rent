import { srcQuery } from './api.js?v=77e3430444';
// Своя статистика каталога: показ = карточка видна наполовину не меньше секунды; click = переход в карточку. Без cookie и без идентификаторов.
const queue = new Set();
let timer;

function send(type, ids) {
  const body = JSON.stringify({ type, ids });
  // sendBeacon переживает уход со страницы
  if (!navigator.sendBeacon?.('/api/events/catalog' + srcQuery(), new Blob([body], { type: 'application/json' }))) {
    fetch('/api/events/catalog' + srcQuery(), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }).catch(() => {});
  }
}
function flush() {
  clearTimeout(timer); timer = undefined;
  const ids = [...queue]; queue.clear();
  for (let i = 0; i < ids.length; i += 50) send('impression', ids.slice(i, i + 50));
}

const pending = new WeakMap();
const observer = typeof IntersectionObserver === 'function' ? new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (e.intersectionRatio >= 0.5) {
      if (!pending.has(e.target)) pending.set(e.target, setTimeout(() => {
        observer.unobserve(e.target); queue.add(Number(e.target.dataset.listing)); timer ??= setTimeout(flush, 1000);
      }, 1000));
    } else { clearTimeout(pending.get(e.target)); pending.delete(e.target); }
  }
}, { threshold: 0.5 }) : null;

srcQuery();                                   // запомнить метку до первого события
if (typeof addEventListener === 'function') addEventListener('pagehide', flush);

export function watchCard(id, el) {
  el.dataset.listing = String(id);
  const click = () => send('click', [id]);
  el.addEventListener('click', click);
  el.addEventListener('auxclick', click);
  observer?.observe(el);
  return el;
}
