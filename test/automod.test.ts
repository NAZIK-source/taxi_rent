import './env.js';
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { pool, q } from '../src/db.js';
import { config } from '../src/config.js';
import { addPhoto, createCarListing, upsertTelegramUser } from '../src/services/listings.js';
import { approveListing } from '../src/services/moderation.js';
import {
  automodActorId, clearExtraModerators, evaluate, loadSubject, overrideAutoDecision, OverrideError, recheckListing, registerModerator, routeToModeration,
} from '../src/services/automod.js';
import { car, fakeApi, makeAdmin, resetDb } from './helpers.js';

let owner: any, other: any, admin: any;
const mode = (m: 'off' | 'shadow' | 'on') => { (config as any).automodMode = m; };
let dseq = 0;
const good = (o: object = {}) => car({ priceWeek: 150000, priceMonth: 500000, contactPhone: '+77001112233', description: `Чистая машина, без ДТП, ОСАГО, обслуживание вовремя. Вариант ${++dseq}.`, ...o });
const mk = async (o: object = {}, who = owner, photo = true) => {
  const id = await createCarListing(who.id, good(o) as any);
  if (photo) await addPhoto(id, 'tg-' + id);
  return id;
};
let seq = 920000;
const fresh = () => upsertTelegramUser({ id: ++seq, username: 'am' + seq, name: 'U' + seq });
const verdict = async (id: number) => evaluate((await loadSubject(id))!);
const status = async (id: number) => (await q<any>('SELECT status::text s, moderated_by FROM listings WHERE id=$1', [id]))[0];
const jobs = async (id: number) => Number((await q<any>(`SELECT count(*)::int n FROM channel_jobs WHERE listing_id=$1`, [id]).catch(() => [{ n: -1 }]))[0].n);

before(async () => {
  await resetDb();
  owner = await upsertTelegramUser({ id: 910001, username: 'am_owner', name: 'Owner' });
  other = await upsertTelegramUser({ id: 910002, username: 'am_other', name: 'Other' });
  admin = await makeAdmin(910009);
});
beforeEach(() => { mode('off'); clearExtraModerators(); });
after(async () => { mode('off'); await pool.end(); });

test('правила: корректное объявление — approve', async () => {
  const v = await verdict(await mk());
  assert.equal(v.decision, 'approve', JSON.stringify(v.reasons));
});

test('правила: reject — нет фото, нет цены, телефон в описании; дубль, спам и запрещённое содержание — на проверку админу', async () => {
  assert.ok((await verdict(await mk({}, owner, false))).reasons.some((r) => r.code === 'no_photos'));
  for (const [i, t] of ['Звоните +7 775 181 05 95 по любым вопросам', 'Пишите на 8 (775) 181-05-95', 'WhatsApp 87751810595', 'номер 7751810595 в любое время'].entries())
    assert.ok((await verdict(await mk({ year: 2022 - i, description: t + ' ' + i }, await fresh()))).reasons.some((r) => r.code === 'phone_in_text'), t);
  const same = { year: 2020, description: 'Одинаковый текст для проверки дубликата своих объявлений.' };
  const a = await mk(same); const b = await mk(same);
  const vb = await verdict(b);
  assert.equal(vb.decision, 'review', 'дубль автопарка — ручная проверка, не отказ'); assert.ok(vb.reasons.some((r) => r.code === 'possible_duplicate' && r.message.includes('#' + a)));
  for (const t of ['Продам гашиш вместе с машиной, пиши быстро.', 'Цена как у нас, бляд, дёшево для всех', 'Водитель не должен употреблять наркотики, у нас строгие правила.'])
    assert.equal((await verdict(await mk({ year: 2019, description: t }, await fresh()))).decision, 'review', t);
});

test('убраны ограничения: фото любого размера, цены, год, залог, регистр, эмодзи, количество объявлений — одобряется; номера и числа в тексте', async () => {
  const u = await fresh();
  const odd = await mk({ year: 1995, priceDay: 500, priceWeek: undefined, priceMonth: undefined, deposit: 9_000_000, mileageLimitKm: 10, description: 'ОЧЕНЬ ХОРОШАЯ МАШИНА СРОЧНО!!!!! 😀😀😀😀😀😀😀😀😀😀😀😀 пробег 150 000 км, цена 13 000 в сутки, залог 30 000' }, u);
  await q('UPDATE photos SET width=100, height=80 WHERE listing_id=$1', [odd]);
  const v = await verdict(odd); assert.equal(v.decision, 'approve', JSON.stringify(v.reasons));
  for (let i = 0; i < 11; i++) await mk({ year: 2000 + i }, u);
  assert.equal((await verdict(odd)).decision, 'approve', 'много объявлений за сутки — не повод');
});

test('правила: review — ссылки, предоплата, неизвестная модель, чужой текст', async () => {
  const codes = async (o: object, who = owner) => (await verdict(await mk(o, who))).reasons.map((r) => r.code);
  assert.ok((await codes({ year: 2017, description: 'Пишите в t.me/somebody за подробностями, ответим быстро' })).includes('link_in_text'));
  assert.ok((await codes({ year: 2016, description: 'Нужна предоплата на карту, потом ключи, машина отличная.' })).includes('prepayment_scam'));
  assert.ok((await codes({ year: 2015, model: 'zzzxqq' })).some((c) => c === 'unknown_model' || c === 'unknown_make'));
  const text = 'Уникальный длинный текст объявления, который точно не повторяется где-то ещё в базе.';
  await mk({ year: 2014, description: text });
  assert.ok((await codes({ year: 2013, description: text }, other)).includes('text_copy'));
});

test('off: бот ничего не решает — объявление остаётся pending, админам уходит уведомление', async () => {
  const id = await mk({ year: 2011 }); const { api, calls } = fakeApi();
  assert.equal(await routeToModeration(api, id), null);
  assert.equal((await status(id)).s, 'pending');
  assert.ok(calls.some((c) => c.method.startsWith('send')));
  assert.equal((await q('SELECT 1 FROM listing_automod WHERE listing_id=$1', [id])).length, 0);
});

test('shadow: решение записывается, действий нет', async () => {
  mode('shadow');
  const id = await mk({ year: 2010 }, await fresh()); const { api } = fakeApi();
  const vv = await verdict(id); assert.equal(vv.decision, 'approve', JSON.stringify(vv.reasons)); assert.equal(await routeToModeration(api, id), 'approve');
  assert.equal((await status(id)).s, 'pending');
  const r = (await q<any>('SELECT decision, mode, applied FROM listing_automod WHERE listing_id=$1', [id]))[0];
  assert.deepEqual([r.decision, r.mode, r.applied], ['approve', 'shadow', false]);
});

test('on: approve публикует один раз; повтор вызова не создаёт вторую публикацию', async () => {
  mode('on');
  const id = await mk({ year: 2009 }, await fresh()); const { api } = fakeApi();
  await routeToModeration(api, id);
  const st = await status(id);
  assert.equal(st.s, 'active'); assert.equal(Number(st.moderated_by), await automodActorId());
  const j1 = await jobs(id);
  await routeToModeration(api, id);                       // уже не pending: ничего не происходит
  assert.equal(await jobs(id), j1);
  assert.equal(await approveListing(id, admin.user.id), false);
});

test('on: reject и review не применяются — pending у администратора с причинами', async () => {
  mode('on');
  const bad = await mk({ year: 2008, description: 'Цена как у нас, звоните 8 775 181 05 95 срочно' }); const { api, calls } = fakeApi();
  await routeToModeration(api, bad);
  const r = (await q<any>(`SELECT status::text s, reject_reason FROM listings WHERE id=$1`, [bad]))[0];
  assert.equal(r.s, 'pending', 'бот сам не отклоняет'); assert.equal(r.reject_reason, null);
  assert.ok(calls.some((c) => JSON.stringify(c.args).includes('mod_ok:' + bad) && JSON.stringify(c.args).includes('номер телефона')), 'админу ушла причина и кнопки');
  assert.ok(!calls.some((c) => JSON.stringify(c.args).includes('am:ok:')), 'кнопок отмены отказа нет — отказов бота нет');
  assert.equal((await q<any>('SELECT decision, applied FROM listing_automod WHERE listing_id=$1', [bad]))[0].applied, false);
  const doubt = await mk({ year: 2007, description: 'Пишите в whatsapp wa.me/somebody для связи' });
  calls.length = 0;
  assert.equal(await routeToModeration(api, doubt), 'review');
  assert.equal((await status(doubt)).s, 'pending');
  assert.ok(calls.some((c) => JSON.stringify(c.args).includes('mod_ok:' + doubt)), 'админам ушли кнопки');
});

test('on: черновик (draft) бот не трогает', async () => {
  mode('on');
  const id = await mk({ year: 2006 });
  await q(`UPDATE listings SET status='draft' WHERE id=$1`, [id]);
  assert.equal(await routeToModeration(fakeApi().api, id), null);
  assert.equal((await status(id)).s, 'draft');
});

test('отмена решения администратором: одобрение бота → блокировка; отменять нечего у не применённых', async () => {
  mode('on'); const { api } = fakeApi();
  const bad = await mk({ year: 2005, description: 'Аренда, звоните +7 775 181 05 95 сейчас' }, await fresh());
  await routeToModeration(api, bad); assert.equal((await status(bad)).s, 'pending');
  await assert.rejects(overrideAutoDecision(bad, admin.user.id, 'approve', api), OverrideError);
  assert.equal((await q<any>('SELECT status::text s FROM listings WHERE id=$1', [bad]))[0].s, 'pending');
  const ok = await mk({ year: 2004 }, await fresh());
  await routeToModeration(api, ok); assert.equal((await status(ok)).s, 'active');
  assert.equal((await overrideAutoDecision(ok, admin.user.id, 'revoke', api)).status, 'blocked');
  assert.equal((await status(ok)).s, 'blocked');
  assert.ok((await q('SELECT 1 FROM listing_automod WHERE overridden_by IS NOT NULL')).length >= 1);
});

test('ИИ-модератор: причины понижаются до review, сбой не одобряет и не отклоняет', async () => {
  const id = await mk({ year: 2003 });
  registerModerator({ name: 'ai', version: '1', evaluate: () => [{ code: 'x', severity: 'reject', message: 'ИИ сомневается' }] });
  const v = await verdict(id);
  assert.equal(v.decision, 'review'); assert.equal(v.moderator, 'rules+ai');
  clearExtraModerators();
  registerModerator({ name: 'ai', version: '1', evaluate: () => { throw new Error('down'); } });
  assert.equal((await verdict(id)).decision, 'review');
});

test('админ-API: журнал и отмена одобрения; без токена — 401', async () => {
  const { buildServer } = await import('../src/api/server.js');
  const app = buildServer();
  try {
    mode('on');
    const id = await mk({ year: 2002, description: 'Аренда, звоните +7 775 181 05 95 сейчас' }, await fresh());
    await routeToModeration(fakeApi().api, id);
    assert.equal((await app.inject({ url: '/api/admin/automod' })).statusCode, 401);
    const list = (await app.inject({ url: '/api/admin/automod?decision=reject', headers: admin.headers })).json();
    assert.ok(list.items.some((i: any) => i.listing_id === id && i.decision === 'reject'));
    assert.equal(list.items.find((i: any) => i.listing_id === id).applied, false, 'бот не отклоняет');
    assert.equal((await app.inject({ method: 'POST', url: `/api/admin/listings/${id}/automod-override`, headers: admin.headers, payload: { action: 'approve' } })).statusCode, 404, 'отменять нечего');
    const good = await mk({ year: 1997 }, await fresh()); await routeToModeration(fakeApi().api, good);
    const rv = await app.inject({ method: 'POST', url: `/api/admin/listings/${good}/automod-override`, headers: admin.headers, payload: { action: 'revoke' } });
    assert.equal(rv.statusCode, 200); assert.equal(rv.json().status, 'blocked');
  } finally { await app.close(); }
});

test('веб-админка модерации: только admin+CSRF; очередь с причинами бота; ручное одобрение/отклонение; отмена решения', async () => {
  const { buildServer } = await import('../src/api/server.js');
  const { createSession } = await import('../src/services/sessions.js');
  const app = buildServer();
  try {
    const session = await createSession(admin.user.id, { method: 'telegram_bot' });
    const csrf = { origin: 'https://taxirent.test', 'x-taxirent-client': 'web' };
    const h = { cookie: `tr_at=${session.accessToken}`, ...csrf };
    const web = (method: string, url: string, payload?: any, headers: any = h) => app.inject({ method: method as any, url, headers, payload });
    const plain = await upsertTelegramUser({ id: 930001, username: 'plainw', name: 'Plain' });
    const ps = await createSession(plain.id, { method: 'telegram_bot' });
    assert.equal((await web('GET', '/api/web/admin/moderation', undefined, {})).statusCode, 401);
    assert.equal((await web('GET', '/api/web/admin/moderation', undefined, { cookie: `tr_at=${ps.accessToken}` })).statusCode, 403, 'не админ');
    mode('shadow');
    const id = await mk({ year: 2001 }, await fresh());
    await routeToModeration(fakeApi().api, id);
    const d = (await web('GET', '/api/web/admin/moderation')).json();
    const row = d.pending.find((p: any) => p.id === id || Number(p.id) === id);
    assert.equal(d.mode, 'shadow'); assert.equal(row.auto.decision, 'approve');
    assert.equal((await web('POST', `/api/web/admin/moderation/${id}/approve`, {}, { cookie: h.cookie })).statusCode, 403, 'без CSRF нельзя');
    assert.equal((await web('POST', `/api/web/admin/moderation/${id}/approve`, {})).statusCode, 200);
    assert.equal((await status(id)).s, 'active');
    assert.equal((await web('POST', `/api/web/admin/moderation/${id}/approve`, {})).statusCode, 404, 'повтор');
    const id2 = await mk({ year: 2000 }, await fresh());
    assert.equal((await web('POST', `/api/web/admin/moderation/${id2}/reject`, { reason: 'Плохие фото, загрузите новые' })).statusCode, 200);
    assert.equal((await status(id2)).s, 'rejected');
    mode('on');
    const bad = await mk({ year: 1999, description: 'Аренда, звоните +7 775 181 05 95 сейчас' }, await fresh());
    const { api, calls } = fakeApi();
    await routeToModeration(api, bad);
    assert.ok(calls.some((c) => JSON.stringify(c.args).includes('mod_ok:' + bad)), 'админам ушли причины и кнопки ручного решения');
    assert.equal((await status(bad)).s, 'pending');
    const q2 = (await web('GET', '/api/web/admin/moderation')).json();
    assert.equal(q2.pending.find((p: any) => Number(p.id) === bad).auto.decision, 'reject', 'в очереди видно, что бот рекомендует отклонить');
    assert.equal((await web('POST', `/api/web/admin/moderation/${bad}/automod-override`, { action: 'approve' })).statusCode, 404);
    assert.equal((await web('POST', `/api/web/admin/moderation/${bad}/reject`, { reason: 'Уберите номер из описания' })).statusCode, 200, 'окончательное решение — за админом');
  } finally { await app.close(); mode('off'); }
});

test('перепроверка: пишет пробную запись, объявление не меняет', async () => {
  mode('on'); const { api } = fakeApi();
  const id = await mk({ year: 2022 }, await fresh());
  await routeToModeration(api, id);
  assert.equal((await status(id)).s, 'active');
  const n0 = (await q<any>('SELECT count(*)::int n FROM listing_automod WHERE listing_id=$1', [id]))[0].n;
  assert.ok(await recheckListing(id));
  const r = (await q<any>('SELECT mode, applied FROM listing_automod WHERE listing_id=$1 ORDER BY id DESC LIMIT 1', [id]))[0];
  assert.deepEqual([r.mode, r.applied], ['shadow', false]);
  assert.equal((await q<any>('SELECT count(*)::int n FROM listing_automod WHERE listing_id=$1', [id]))[0].n, n0 + 1);
  assert.equal((await status(id)).s, 'active');
  assert.equal(await recheckListing(999999), null);
});
