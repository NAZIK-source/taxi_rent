// Жалоба на объявление или арендодателя (нужен вход). Текст из ответов вставляется через textContent (h()).
import { auth, checkSession, openLogin, refreshOnce } from './auth.js?v=c72838e119';
import { h } from './ui.js?v=2f17479f86';

const HDR = { 'X-Requested-With': 'taxirent-web', Accept: 'application/json', 'Content-Type': 'application/json' };
const REASONS = [['fraud', 'Мошенничество или обман'], ['wrong_info', 'Неверные данные или чужие фото'], ['illegal', 'Запрещённое содержимое'], ['spam', 'Спам'], ['other', 'Другое']];

async function post(body) {
  const go = async () => {
    try {
      const res = await fetch('/api/web/reports', { method: 'POST', headers: HDR, credentials: 'same-origin', cache: 'no-store', body: JSON.stringify(body) });
      let data = null; try { data = await res.json(); } catch { /* пусто */ }
      return { status: res.status, data };
    } catch { return { status: 0, data: null }; }
  };
  let r = await go();
  if (r.status === 401 && await refreshOnce()) r = await go();
  if (r.status === 401) checkSession(true);
  return r;
}

export function reportBlock(listingId) {
  const box = h('div', { class: 'rep' });
  const btn = h('button', { class: 'btn btn-line btn-sm', type: 'button', onclick: open }, 'Пожаловаться');
  box.append(btn);
  function open() {
    if (auth.status !== 'auth') return openLogin();
    const target = h('select', { class: 'sel', 'aria-label': 'На что жалоба' }, h('option', { value: 'listing' }, 'На объявление'), h('option', { value: 'owner' }, 'На арендодателя'));
    const reason = h('select', { class: 'sel', 'aria-label': 'Причина' }, REASONS.map(([v, t]) => h('option', { value: v }, t)));
    const text = h('textarea', { class: 'inp', rows: '3', maxlength: '500', placeholder: 'Что не так? (обязательно для «Другое»)', 'aria-label': 'Описание' });
    const msg = h('p', { class: 'modal-err', role: 'alert', hidden: true });
    const send = h('button', { class: 'btn btn-dark btn-sm', type: 'button' }, 'Отправить жалобу');
    const cancel = h('button', { class: 'btn btn-line btn-sm', type: 'button', onclick: () => box.replaceChildren(btn) }, 'Отмена');
    send.addEventListener('click', async () => {
      if (send.disabled) return;
      send.disabled = true; msg.hidden = true;
      const r = await post({ listing_id: Number(listingId), owner: target.value === 'owner', reason: reason.value, details: text.value });
      if (r.status === 200 || r.status === 201) return box.replaceChildren(h('p', { class: 'note', role: 'status' }, r.status === 201 ? 'Спасибо, жалоба отправлена модератору.' : 'Ваша жалоба уже принята и рассматривается.'));
      send.disabled = false; msg.hidden = false;
      msg.textContent = r.status === 0 ? 'Нет связи с сервером. Повторите позже.' : r.status === 401 ? 'Войдите, чтобы отправить жалобу.' : (r.data && r.data.message) || 'Не удалось отправить жалобу.';
    });
    box.replaceChildren(h('div', { class: 'rep-form' }, target, reason, text, msg, h('div', { class: 'cab-macts' }, send, cancel)));
    reason.focus();
  }
  return box;
}
