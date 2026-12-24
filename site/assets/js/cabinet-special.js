// Блок «Спецтехника» в кабинете: свои объявления, статусы, подтверждение черновика, архив.
import { refreshOnce } from './auth.js?v=616ff0052b';
import { h, money, placeholder, toast } from './ui.js?v=4933c79bf1';

const HDR = { 'X-Requested-With': 'taxirent-web', 'X-TaxiRent-Client': 'web', Accept: 'application/json' };
const STATUS = { draft: 'Черновик', pending: 'На модерации', active: 'Свободна', rented: 'Занята', paused: 'На паузе', rejected: 'Отклонено', blocked: 'Заблокировано' };
const UNIT = { hour: 'за час', shift: 'за смену', day: 'за сутки', trip: 'за рейс' };
const NEXT = { active: [['rented', 'Занята'], ['paused', 'Пауза']], rented: [['active', 'Свободна']], paused: [['active', 'Возобновить']] };

async function call(method, path, body) {
  const go = async () => {
    try {
      const r = await fetch(path, { method, credentials: 'same-origin', cache: 'no-store', headers: body ? { ...HDR, 'Content-Type': 'application/json' } : HDR, body: body ? JSON.stringify(body) : undefined });
      let data = null; try { data = await r.json(); } catch { /* пусто */ }
      return { status: r.status, data };
    } catch { return { status: 0, data: null }; }
  };
  let r = await go();
  if (r.status === 401 && await refreshOnce()) r = await go();
  return r;
}

export async function mountSpecial(box) {
  const r = await call('GET', '/api/web/me/special');
  if (r.status !== 200) return;
  const items = r.data.items || [];
  box.hidden = !items.length;
  if (!items.length) return box.replaceChildren();
  const act = async (l, path, body) => {
    const x = await call('POST', `/api/web/me/listings/${l.id}/${path}`, body);
    if (x.status !== 200) toast((x.data && x.data.message) || 'Не удалось выполнить действие', 'error');
    mountSpecial(box);
  };
  // подтверждение прямо в карточке: второй клик выполняет действие
  const confirmRow = (slot, text, yes, fn) => slot.replaceChildren(h('p', { class: 'cab-note' }, text),
    h('button', { class: 'btn btn-y btn-sm', type: 'button', onclick: (e) => { e.currentTarget.disabled = true; fn(); } }, yes),
    h('button', { class: 'btn btn-line btn-sm', type: 'button', onclick: () => mountSpecial(box) }, 'Отмена'));
  const btn = (label, cls, fn) => h('button', { class: 'btn btn-sm ' + cls, type: 'button', onclick: fn }, label);
  box.replaceChildren(h('h2', {}, 'Спецтехника'), h('div', { class: 'cab-list' }, items.map((l) => {
    const media = h('div', { class: 'cab-img' }, l.photo_ids.length ? h('img', { src: `/api/web/me/photos/${l.photo_ids[0]}`, alt: '', loading: 'lazy' }) : placeholder('Нет фото'));
    const slot = h('div', { class: 'cab-acts' });
    const title = `${l.make} ${l.model} ${l.year}`;
    if (l.status !== 'blocked') slot.append(
      ...(NEXT[l.status] || []).map(([to, label]) => btn(label, 'btn-line', () => act(l, 'status', { status: to, from: l.status }))),
      h('a', { class: 'btn btn-sm btn-y', href: '/special/place/?edit=' + l.id }, 'Редактировать'),
      l.status === 'draft' ? btn('Подтвердить и отправить на модерацию', 'btn-y', () => confirmRow(slot, 'Проверьте фото, цены и условия. Отправляя, вы принимаете правила сервиса.', 'Принимаю и отправляю', () => act(l, 'submit', { version: l.version, accept_terms: true }))) : '',
      l.status === 'active' && !l.is_test ? h('a', { class: 'btn btn-sm btn-line', href: '/special/?id=' + l.id }, 'Открыть') : '',   // объявления тестового аккаунта публично не показываются
      btn('В архив', 'btn-ghost-bad', () => confirmRow(slot, 'Объявление исчезнет из раздела. Восстановить нельзя.', 'В архив', () => act(l, 'archive', { version: l.version }))));
    return h('article', { class: 'cab-card' },
      h('div', { class: 'cab-top' }, media, h('div', { class: 'cab-info' },
        h('h3', {}, title), h('div', { class: 'acc-meta' }, `${l.category_name} · ID ${l.id}`),
        Object.keys(UNIT).filter((u) => l['price_' + u] != null).map((u) => h('div', { class: 'price' }, h('b', {}, money(l['price_' + u])), h('small', {}, UNIT[u]))),
        h('div', { class: 'cab-line' }, h('span', { class: 'st st-' + l.status }, STATUS[l.status] || l.status), h('span', { class: 'cab-views' }, 'Просмотры: ' + l.views)))),
      l.reject_reason && l.status === 'rejected' ? h('p', { class: 'cab-reject' }, 'Причина отказа: ' + l.reject_reason) : null, slot);
  })));
}
