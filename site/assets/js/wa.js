// Админ-переписка WhatsApp. Всё из сообщений выводится только через textContent. Отправка — отдельным подтверждением, без автоповторов.
const BASE = '/api/web/admin/whatsapp';
const HDR = { 'X-Requested-With': 'taxirent-web', 'X-TaxiRent-Client': 'web', Accept: 'application/json' };
const STATUS = { received: 'получено', draft: 'черновик, не отправлен', sending: 'отправляется — исход пока неизвестен', sent: 'отправлено', delivered: 'доставлено',
  read: 'прочитано', failed: 'не отправлено', unknown: 'исход неизвестен — проверьте WhatsApp', cancelled: 'отменён' };
const RESULT = { sent: 'Отправлено.', disabled: 'Отправка выключена на сервере.', not_draft: 'Черновик уже обработан.', unresolved: 'Сначала отметьте исход предыдущей отправки в этом чате.',
  window_closed: 'Прошло больше 24 часов после сообщения клиента: свободный ответ запрещён.', rejected: 'WhatsApp отклонил сообщение.', unknown: 'Исход неизвестен. Повторно не отправляйте, проверьте WhatsApp.' };
const $ = (id) => document.getElementById(id);
let chat = null, busy = false;

const post = (body) => ({ method: 'POST', headers: { ...HDR, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
async function api(path, opts = { headers: HDR }, retried = false) {
  const res = await fetch(BASE + path, opts);
  if (res.status === 401 && !retried) {                                   // 401 = запрос не выполнялся, повтор безопасен
    const r = await fetch('/api/web/auth/refresh', { method: 'POST', headers: HDR });
    if (r.ok) return api(path, opts, true);
  }
  let data = null;
  try { data = await res.json(); } catch { /* пустой ответ */ }
  return { status: res.status, ok: res.ok, data };
}

const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
const button = (text, fn, cls = 'btn btn-line btn-sm') => { const b = el('button', cls, text); b.type = 'button'; b.addEventListener('click', fn); return b; };
const time = (v) => new Date(v).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const note = (t) => { $('note').textContent = t; };
const denied = (r) => r.status === 401 ? 'Войдите в личный кабинет (/account/) под администратором и вернитесь.' : r.status === 403 ? 'Нет прав администратора.' : r.status === 404 ? 'Не найдено.' : 'Ошибка сервера.';

/** Одно действие за раз; при обрыве связи ничего не повторяется, только перечитывается чат. */
async function run(fn) {
  if (busy) return;
  busy = true; document.body.setAttribute('aria-busy', 'true');
  try { await fn(); } catch { note('Нет связи. Ничего не отправляйте повторно, пока не проверите статус.'); }
  finally { busy = false; document.body.removeAttribute('aria-busy'); }
}

async function load() {
  $('back').hidden = !chat;
  if (!chat) {
    $('reply').hidden = true; $('title').textContent = 'WhatsApp';
    const r = await api('/chats');
    if (!r.ok) { $('list').replaceChildren(); return note(denied(r)); }
    $('list').replaceChildren(...r.data.items.map((c) => {
      const b = button('', () => { chat = c.contact; $('text').value = ''; note(''); run(load); }, 'wa-chat');
      b.append(el('strong', '', '+' + c.phone), el('div', '', c.last.text || '[' + c.last.kind + ']'), el('span', 'wa-meta', time(c.last.createdAt) + ' · ' + STATUS[c.last.status]));
      return b;
    }));
    if (!r.data.items.length) note('Сообщений пока нет.');
    return;
  }
  const r = await api('/chats/' + chat);
  if (!r.ok) { $('list').replaceChildren(); $('reply').hidden = true; return note(denied(r)); }
  $('title').textContent = '+' + r.data.phone;
  $('reply').hidden = !r.data.canReply;
  if (!r.data.canReply) note(RESULT.window_closed); else if (!r.data.sendEnabled) note(RESULT.disabled + ' Черновики создавать можно.');
  $('list').replaceChildren(...r.data.messages.map((m) => bubble(m, r.data)));
}

function bubble(m, data) {
  const box = el('div', 'wa-msg' + (m.direction === 'out' ? ' wa-out' : ''));
  box.append(el('div', '', m.text || '[' + m.kind + ']'), el('span', 'wa-meta', time(m.sentAt || m.createdAt) + ' · ' + STATUS[m.status]));
  const acts = el('div', 'wa-acts');
  const act = (path, body, done) => run(async () => { const r = await api(path, post(body)); note(done(r)); await load(); });
  if (m.status === 'draft') {
    const ask = button('Отправить…', () => {
      const yes = button('Да, отправить клиенту', () => { yes.disabled = true; act(`/drafts/${m.id}/send`, { confirm: true }, (r) => RESULT[r.data && r.data.result] || denied(r)); }, 'btn btn-y btn-sm');
      acts.replaceChildren(yes, button('Не отправлять', () => run(load)));
    });
    ask.disabled = !data.canReply || !data.sendEnabled;
    acts.append(ask, button('Удалить черновик', () => act(`/drafts/${m.id}/cancel`, {}, (r) => r.ok ? '' : denied(r))));
  }
  if (m.status === 'unknown' || m.status === 'sending') {
    const mark = (delivered) => () => act(`/messages/${m.id}/resolve`, { delivered }, (r) => r.ok ? '' : 'Подождите минуту и обновите.');
    acts.append(button('Проверил: дошло', mark(true)), button('Проверил: не дошло', mark(false)));
  }
  if (acts.childNodes.length) box.append(acts);
  return box;
}

$('back').addEventListener('click', () => { chat = null; note(''); run(load); });
$('reload').addEventListener('click', () => { note(''); run(load); });
$('reply').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('text').value.trim();
  if (!text) return;
  run(async () => {
    const r = await api(`/chats/${chat}/drafts`, post({ text }));
    if (!r.ok) return note(denied(r));
    $('text').value = ''; note('Черновик создан. Проверьте и подтвердите отправку.'); await load();
  });
});
run(load);
