// Страница /admin/moderation/: очередь, ручное одобрение/отклонение, решения бота и их отмена. Всё выводится через textContent.
const HDR = { 'X-Requested-With': 'taxirent-web', 'X-TaxiRent-Client': 'web', Accept: 'application/json' };
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
const $ = (id) => document.getElementById(id);
const note = (t) => { $('note').textContent = t || ''; };
const DEC = { approve: 'одобрено', review: 'на ручную проверку', reject: 'рекомендует отклонить' };

async function api(path, method = 'GET', body) {
  const opt = { method, headers: { ...HDR }, credentials: 'same-origin' };
  if (body !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
  let r = await fetch('/api/web/admin/' + path, opt);
  if (r.status === 401) { const rr = await fetch('/api/web/auth/refresh', { method: 'POST', headers: HDR }); if (rr.ok) r = await fetch('/api/web/admin/' + path, opt); }
  let j = {}; try { j = await r.json(); } catch { /* пусто */ }
  if (!r.ok) throw new Error(j.message || j.error || 'Ошибка ' + r.status);
  return j;
}
const act = async (label, fn) => { note(label + '…'); try { await fn(); note('Готово'); await load(); } catch (e) { note(e.message); } };
const reasons = (rs) => { const ul = el('ul', 'md-why'); for (const r of rs || []) ul.append(el('li', '', (r.severity === 'warn' ? '⚠ ' : '') + r.message)); return ul; };

function btn(text, cls, fn) { const b = el('button', 'btn btn-sm ' + cls, text); b.type = 'button'; b.addEventListener('click', fn); return b; }

function pendingCard(p) {
  const c = el('div', 'md-card');
  c.append(el('strong', '', `#${p.id} ${p.title || ''}${p.section === 'special' ? ` · Спецтехника: ${p.category}` : ''}`));
  const price = [p.price_hour && `${p.price_hour} ₸/час`, p.price_shift && `${p.price_shift} ₸/смена`, p.price_day && `${p.price_day} ₸/сут`, p.price_week && `${p.price_week} ₸/нед`, p.price_trip && `${p.price_trip} ₸/рейс`].filter(Boolean).join(' · ');
  c.append(el('span', 'md-meta', `${price}${p.deposit ? ` · залог ${p.deposit} ₸` : ''}${p.contact_phone ? ` · ${p.contact_phone}` : ''} · фото: ${p.photos}`));
  if (p.auto) { const t = el('div'); t.append(el('span', 'md-tag', 'Бот: ' + (DEC[p.auto.decision] || p.auto.decision))); c.append(t); if (p.auto.reasons.length) c.append(reasons(p.auto.reasons)); }
  const ph = el('div', 'md-ph');
  for (const pid of (p.photo_ids || []).slice(0, 8)) { const i = el('img'); i.loading = 'lazy'; i.alt = ''; i.src = `/api/web/admin/moderation/photos/${pid}`; ph.append(i); }
  if (ph.children.length) c.append(ph);
  const a = el('div', 'md-acts');
  a.append(btn('✅ Одобрить', 'btn-y', () => act('Одобряю', () => api(`moderation/${p.id}/approve`, 'POST', {}))));
  a.append(btn('🤖 Перепроверить', 'btn-line', async () => {
    note('Проверяю…');
    try { const r = await api(`moderation/${p.id}/check`, 'POST', {}); note(`#${p.id}: бот — ${DEC[r.decision] || r.decision}. ` + (r.reasons.map((x) => x.message).join('; ') || 'замечаний нет')); await load(); } catch (e) { note(e.message); }
  }));
  a.append(btn('❌ Отклонить', 'btn-line', () => {
    const why = prompt('Причина отклонения (её получит владелец):');
    if (why && why.trim().length >= 3) act('Отклоняю', () => api(`moderation/${p.id}/reject`, 'POST', { reason: why.trim() }));
  }));
  c.append(a);
  return c;
}

function recentCard(r) {
  const c = el('div', 'md-card');
  c.append(el('strong', '', `#${r.listing_id} ${r.title || ''}`));
  const when = new Date(r.created_at).toLocaleString('ru-RU');
  c.append(el('span', 'md-meta', `${when} · ${r.mode === 'shadow' ? 'пробный режим (ничего не применено)' : r.applied ? 'применено' : 'передано человеку'} · сейчас: ${r.status}`));
  const t = el('div'); t.append(el('span', 'md-tag', 'Бот: ' + (DEC[r.decision] || r.decision)));
  if (r.overridden_at) t.append(el('span', 'md-tag', 'отменено администратором'));
  c.append(t);
  if (r.reasons.length) c.append(reasons(r.reasons));
  if (r.mode === 'on' && r.applied && !r.overridden_at) {
    const a = el('div', 'md-acts');
    if (r.decision === 'reject' && r.status === 'rejected') a.append(btn('✅ Отменить отказ и одобрить', 'btn-y', () => act('Отменяю отказ', () => api(`moderation/${r.listing_id}/automod-override`, 'POST', { action: 'approve' }))));
    if (r.decision === 'approve' && ['active', 'paused', 'rented'].includes(r.status)) a.append(btn('🚫 Отменить одобрение (заблокировать)', 'btn-line', () => {
      if (confirm('Заблокировать объявление, одобренное ботом?')) act('Блокирую', () => api(`moderation/${r.listing_id}/automod-override`, 'POST', { action: 'revoke' }));
    }));
    if (a.children.length) c.append(a);
  }
  return c;
}

async function load() {
  const d = await api('moderation');
  $('mode').textContent = 'Режим автомодерации: ' + ({ off: 'выключен (всё решает администратор)', shadow: 'пробный (бот только записывает решения)', on: 'включён' }[d.mode] || d.mode);
  $('pending').replaceChildren(...(d.pending.length ? d.pending.map(pendingCard) : [el('p', 'md-meta', 'Очередь пуста')]));
  $('recent').replaceChildren(...(d.recent.length ? d.recent.map(recentCard) : [el('p', 'md-meta', 'Решений пока нет')]));
}
load().catch((e) => note(e.message));
