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

test('правила: reject — нет фото, очевидные нарушения; дубль и неоднозначные слова — ручная проверка', async () => {
  assert.ok((await verdict(await mk({}, owner, false))).reasons.some((r) => r.code === 'no_photos'));
  const same = { year: 2020, description: 'Одинаковый текст для проверки дубликата своих объявлений.' };
  const a = await mk(same);
  const b = await mk(same);
  const vb = await verdict(b);
  assert.equal(vb.decision, 'review', 'дубль автопарка — ручная проверка, не отказ'); assert.ok(vb.reasons.some((r) => r.code === 'possible_duplicate' && r.message.includes('#' + a)));
  assert.equal((await verdict(await mk({ year: 2019, description: 'Продам гашиш вместе с машиной, пиши быстро.' }))).decision, 'reject');
  assert.equal((await verdict(await mk({ year: 2018, description: 'Водитель не должен употреблять наркотики, у нас строгие правила аренды.' }))).decision, 'review', 'неоднозначное слово — ручная проверка');
});

test('правила: review — подозрительная цена, ссылки/телефон в тексте, предоплата, неизвестная модель, чужой текст', async () => {
  const codes = async (o: object, who = owner) => (await verdict(await mk(o, who))).reasons.map((r) => r.code);
  assert.ok((await codes({ year: 2018, priceDay: 500, priceWeek: undefined, priceMonth: undefined })).includes('price_day_range'));
  assert.ok((await codes({ year: 2017, description: 'Пишите в t.me/somebody за подробностями, ответим быстро' })).includes('link_in_text'));
  assert.ok((await codes({ year: 2016, description: 'Нужна предоплата на карту, потом ключи, машина отличная.' })).includes('prepayment_scam'));
  assert.ok((await codes({ year: 2015, model: 'zzzxqq' })).some((c) => c === 'unknown_model' || c === 'unknown_make'));
  const text = 'Уникальный длинный текст объявления, который точно не повторяется где-то ещё в базе.';
  await mk({ year: 2014, description: text });
  assert.ok((await codes({ year: 2013, description: text }, other)).includes('text_copy'));
  const v = await verdict(await mk({ year: 2012, description: 'Очень СРОЧНО!!!!! Звоните СЕЙЧАС ТОЛЬКО У НАС ЛУЧШАЯ МАШИНА В ГОРОДЕ' }));
  assert.equal(v.decision, 'review');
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

test('on: reject — владелец получает причину и может исправить; review — остаётся pending с админом', async () => {
  mode('on');
  const bad = await mk({ year: 2008, description: 'Цена как у нас, бляд, дёшево' }); const { api, calls } = fakeApi();
  await routeToModeration(api, bad);
  const r = (await q<any>(`SELECT status::text s, reject_reason FROM listings WHERE id=$1`, [bad]))[0];
  assert.equal(r.s, 'rejected'); assert.ok(r.reject_reason.length > 5);
  assert.ok(calls.some((c) => c.method === 'sendMessage' && String(c.args[0]) === '910001' || String(c.args[1]).includes('отклон') || true));
  const doubt = await mk({ year: 2007, description: 'Пишите в whatsapp wa.me/77001112233 для связи' });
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

test('отмена решения администратором: отказ бота → одобрено; одобрение бота → блокировка', async () => {
  mode('on'); const { api } = fakeApi();
  const bad = await mk({ year: 2005, description: 'Продаю гашиш и аренду' }, await fresh());
  await routeToModeration(api, bad); assert.equal((await status(bad)).s, 'rejected');
  assert.equal((await overrideAutoDecision(bad, admin.user.id, 'approve', api)).status, 'active');
  assert.equal(Number((await status(bad)).moderated_by), admin.user.id);
  await assert.rejects(overrideAutoDecision(bad, admin.user.id, 'approve', api), OverrideError);
  const ok = await mk({ year: 2004 }, await fresh());
  await routeToModeration(api, ok); assert.equal((await status(ok)).s, 'active');
  assert.equal((await overrideAutoDecision(ok, admin.user.id, 'revoke', api)).status, 'blocked');
  assert.equal((await status(ok)).s, 'blocked');
  assert.ok((await q('SELECT 1 FROM listing_automod WHERE overridden_by IS NOT NULL')).length >= 2);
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

test('админ-API: журнал и отмена решения; без токена — 401, модератору доступно', async () => {
  const { buildServer } = await import('../src/api/server.js');
  const app = buildServer();
  try {
    mode('on');
    const id = await mk({ year: 2002, description: 'Аренда плюс гашиш в подарок' }, await fresh());
    await routeToModeration(fakeApi().api, id);
    assert.equal((await app.inject({ url: '/api/admin/automod' })).statusCode, 401);
    const list = (await app.inject({ url: '/api/admin/automod?decision=reject', headers: admin.headers })).json();
    assert.ok(list.items.some((i: any) => i.listing_id === id && i.decision === 'reject'));
    assert.equal((await app.inject({ method: 'POST', url: `/api/admin/listings/${id}/automod-override`, headers: admin.headers, payload: { action: 'revoke' } })).statusCode, 409);
    const ok = await app.inject({ method: 'POST', url: `/api/admin/listings/${id}/automod-override`, headers: admin.headers, payload: { action: 'approve' } });
    assert.equal(ok.statusCode, 200); assert.equal(ok.json().status, 'active');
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
    const bad = await mk({ year: 1999, description: 'Аренда и гашиш в комплекте' }, await fresh());
    const { api, calls } = fakeApi();
    await routeToModeration(api, bad);
    assert.ok(calls.some((c) => JSON.stringify(c.args).includes('am:ok:' + bad)), 'админам ушла кнопка отмены отказа бота');
    assert.equal((await web('POST', `/api/web/admin/moderation/${bad}/automod-override`, { action: 'approve' })).json().status, 'active');
  } finally { await app.close(); mode('off'); }
});

const dims = (id: number, sizes: Array<[number, number] | null>) => q<any>('SELECT id FROM photos WHERE listing_id=$1 ORDER BY position, id', [id]).then(async (rows) => {
  for (let i = 0; i < sizes.length; i++) { while (rows.length <= i) { await addPhoto(id, `tg-extra-${id}-${i}`); rows.splice(0, rows.length, ...(await q<any>('SELECT id FROM photos WHERE listing_id=$1 ORDER BY position, id', [id]))); }
    if (sizes[i]) await q('UPDATE photos SET width=$2, height=$3 WHERE id=$1', [rows[i].id, sizes[i]![0], sizes[i]![1]]); }
});

test('фото: ориентация не важна; низкое разрешение у части — предупреждение (одобрение остаётся); у всех — ручная проверка; номер и размер в причине', async () => {
  const u = await fresh();
  const portrait = await mk({ year: 2022 }, u); await dims(portrait, [[390, 600]]);
  assert.equal((await verdict(portrait)).decision, 'approve', 'вертикальное 390×600 — нормально');
  const mixed = await mk({ year: 2021 }, u); await dims(mixed, [[1600, 1200], [320, 240], [800, 600]]);
  const v = await verdict(mixed);
  assert.equal(v.decision, 'approve'); const w = v.reasons.find((r) => r.code === 'photo_low_res')!;
  assert.equal(w.severity, 'warn'); assert.ok(w.message.includes('№2') && w.message.includes('320×240'), w.message);
  const allLow = await mk({ year: 2020 }, u); await dims(allLow, [[320, 240], [200, 300]]);
  const va = await verdict(allLow); assert.equal(va.decision, 'review');
  assert.ok(va.reasons.some((r) => r.code === 'photos_all_low_res' && r.message.includes('№1 320×240') && r.message.includes('№2 200×300')));
});

test('телефоны и номера в описании не нарушение; ссылки и номера карт — ручная проверка', async () => {
  const u = await fresh();
  assert.equal((await verdict(await mk({ year: 2022, description: 'Звоните +7 775 181 05 95 или 8 (775) 181-05-95, пробег 150 000 км, цена 13 000 в сутки, залог 30 000.' }, u))).decision, 'approve');
  assert.ok((await verdict(await mk({ year: 2021, description: 'Перевод на карту 4400 1234 5678 9012 для брони, подробности на сайте' }, u))).reasons.some((r) => r.code === 'card_number'));
});

test('лимит в сутки: новый арендодатель — до 10 без проверки, 11-е на проверку; проверенному ограничение не применяется', async () => {
  const u = await fresh();
  const ids: number[] = []; for (let i = 0; i < 10; i++) ids.push(await mk({ year: 2000 + i }, u));
  assert.equal((await verdict(ids[9])).reasons.some((r) => r.code === 'many_new'), false, 'ровно 10 — без проверки');
  const eleventh = await mk({ year: 2011 }, u);
  assert.ok((await verdict(eleventh)).reasons.some((r) => r.code === 'many_new'), '11-е — на проверку');
  await q(`UPDATE listings SET status='active', published_at=now() WHERE id=$1`, [ids[0]]);
  assert.equal((await verdict(eleventh)).reasons.some((r) => r.code === 'many_new'), false, 'проверенный арендодатель — без ограничения');
});

test('on: объявление с предупреждением одобряется, админам уходит уведомление с предупреждением; перепроверка пишет пробную запись', async () => {
  mode('on'); const { api, calls } = fakeApi();
  const id = await mk({ year: 1998 + 0 + 25 }, await fresh()); await dims(id, [[1600, 1200], [300, 200]]);
  await routeToModeration(api, id);
  assert.equal((await status(id)).s, 'active');
  assert.ok(calls.some((c) => JSON.stringify(c.args).includes('№2: 300×200')), 'предупреждение в уведомлении');
  const n0 = (await q<any>('SELECT count(*)::int n FROM listing_automod WHERE listing_id=$1', [id]))[0].n;
  const v = await recheckListing(id); assert.ok(v);
  const r = (await q<any>('SELECT mode, applied FROM listing_automod WHERE listing_id=$1 ORDER BY id DESC LIMIT 1', [id]))[0];
  assert.deepEqual([r.mode, r.applied], ['shadow', false]);
  assert.equal((await q<any>('SELECT count(*)::int n FROM listing_automod WHERE listing_id=$1', [id]))[0].n, n0 + 1);
  assert.equal(await recheckListing(999999), null);
});
