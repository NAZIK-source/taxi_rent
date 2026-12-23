import './env.js';
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { resetDb, car } from './helpers.js';
import { pool, q } from '../src/db.js';
import { config } from '../src/config.js';
import { createSpecialListing, updateSpecialListing, listOwnSpecial, NewSpecialListing } from '../src/services/specialListings.js';
import { createCarListing, getContactLink, getListing, getMeta, getPhoto, searchListings, SearchParams, upsertTelegramUser, listByOwner, ownerCounts } from '../src/services/listings.js';
import { approveListing, listPending } from '../src/services/moderation.js';
import { evaluate, loadSubject } from '../src/services/automod.js';
import { notifyAdmins } from '../src/bot/moderationNotice.js';
import { makeAdmin } from './helpers.js';
import { recordEvents } from '../src/services/listingEvents.js';
import { buildServer } from '../src/api/server.js';

const app = buildServer({ api: new Proxy({}, { get: () => async () => ({ message_id: 1 }) }) } as any);

const crane = (o: object = {}) => ({ category: 'truck-crane' as const, make: 'XCMG', model: 'QY25K', year: 2020, citySlug: 'almaty', priceHour: 15000, priceShift: 100000, contactPhone: '+77010000001', specs: { capacityT: 25 }, ...o });
let owner = 0, admin = 0;
before(resetDb);
beforeEach(async () => {
  await resetDb();
  owner = (await upsertTelegramUser({ id: 1001, name: 'Владелец' })).id;
  admin = (await upsertTelegramUser({ id: 1002, name: 'Админ' })).id;
  config.specialPublic = false;
});
after(async () => { await app.close(); await pool.end(); });

test('характеристики и тарифы проверяются по категории', () => {
  assert.equal(NewSpecialListing.safeParse(crane()).success, true);
  assert.equal(NewSpecialListing.safeParse(crane({ priceHour: undefined, priceShift: undefined })).success, false);
  assert.equal(NewSpecialListing.safeParse(crane({ specs: { bucketM3: 1 } })).success, false);
  assert.equal(NewSpecialListing.safeParse(crane({ priceMonth: 1 })).success, false);
});

test('спецтехника не попадает в такси; контакты и статистика закрыты до открытия раздела', async () => {
  const taxi = await createCarListing(owner, car());
  const { id } = await createSpecialListing(owner, crane(), { photoFileIds: ['f1'] });
  assert.equal((await q('SELECT section FROM listings WHERE id=$1', [id]))[0].section, 'special');
  assert.equal((await q('SELECT section FROM listings WHERE id=$1', [taxi]))[0].section, 'taxi');
  assert.equal((await listPending()).find((p: any) => Number(p.id) === id)?.category, 'Автокраны');
  await approveListing(taxi, admin); await approveListing(id, admin);
  assert.deepEqual((await searchListings(SearchParams.parse({}))).items.map((x: any) => Number(x.id)), [taxi]);
  assert.equal(await getListing(id), null);
  assert.equal((await getMeta()).makes.length, 1);
  assert.deepEqual((await listByOwner(owner)).map((x: any) => Number(x.id)), [taxi]);
  assert.equal((await ownerCounts(owner)).all, 1);
  assert.equal((await listOwnSpecial(owner)).length, 1);
  const photo = Number((await q('SELECT id FROM photos WHERE listing_id=$1', [id]))[0].id);
  const visitor = { ip: '10.0.0.1', userAgent: 'Mozilla/5.0 Test' };
  assert.equal(await getPhoto(photo), null);
  await q(`UPDATE listings SET contact_telegram='crane_owner' WHERE id=$1`, [id]);
  await q(`UPDATE listings SET contact_phone='+77010000002' WHERE id=$1`, [taxi]);
  // закрыто: ни одна ссылка не выдаётся (сервис и HTTP), событий и обращений нет
  for (const kind of ['call', 'whatsapp', 'telegram'] as const) assert.equal(await getContactLink(id, { kind }, admin, visitor), null, `контакт ${kind} закрыт`);
  const post = (url: string, extra: object = {}) => app.inject({ method: 'POST', url, payload: { kind: 'whatsapp', ...extra }, headers: { 'user-agent': visitor.userAgent }, remoteAddress: '10.0.0.5' });
  const r1 = await post(`/api/listings/${id}/contact`); assert.equal(r1.statusCode, 404); assert.doesNotMatch(r1.body, /wa\.me|tel:|t\.me|7701000/);
  assert.equal((await post(`/api/events/contact`, { listingId: id })).statusCode, 404);
  const go = await app.inject({ method: 'GET', url: `/api/go/${id}/whatsapp`, headers: { 'user-agent': visitor.userAgent } });
  assert.equal(go.statusCode, 302); assert.doesNotMatch(String(go.headers.location), /wa\.me|t\.me/, 'кнопка канала не ведёт на контакт');
  assert.equal((await q('SELECT count(*)::int AS n FROM contact_events WHERE listing_id=$1', [id]))[0].n, 0);
  // фото закрыты и через сервис, и через HTTP (оригинал и миниатюра)
  assert.equal((await app.inject({ method: 'GET', url: `/api/photos/${photo}` })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: `/api/photos/${photo}/thumb` })).statusCode, 404);
  // sitemap: техники нет, такси есть (контроль, что карта вообще строится)
  const map = (await app.inject({ method: 'GET', url: '/sitemap.xml' })).body;
  assert.ok(map.includes(`?id=${taxi}<`), 'такси в sitemap'); assert.doesNotMatch(map, new RegExp(`\\?id=${id}<|/special/`));
  // положительный контроль: проверки выше не проходят «по ошибке»
  assert.equal((await getContactLink(taxi, { kind: 'whatsapp' }, admin, visitor))?.url.startsWith('https://wa.me/'), true);
  assert.equal(await recordEvents('view', [id], visitor), 0);
  config.specialPublic = true;
  assert.ok(await getPhoto(photo));
  assert.equal((await getContactLink(id, { kind: 'call' }, admin, visitor))?.url, 'tel:+77010000001');
  assert.equal((await getContactLink(id, { kind: 'telegram' }, admin, visitor))?.url, 'https://t.me/crane_owner');
  assert.ok((await app.inject({ method: 'GET', url: '/sitemap.xml' })).body.includes(`?id=${id}<`), 'открытый раздел — в sitemap');
  assert.equal(await recordEvents('view', [id], visitor), 1);
  assert.equal((await q('SELECT section FROM listing_events WHERE listing_id=$1', [id]))[0].section, 'special');
});

test('автомодерация: справочник авто не нужен, дубль и телефон в тексте ловятся; правка возвращает на проверку', async () => {
  const a = (await createSpecialListing(owner, crane(), { photoFileIds: ['f1'] })).id;
  assert.equal((await evaluate((await loadSubject(a))!)).decision, 'approve');
  const b = (await createSpecialListing(owner, crane(), { photoFileIds: ['f2'] })).id;
  assert.ok((await evaluate((await loadSubject(b))!)).reasons.some((r) => r.code === 'possible_duplicate'));
  await approveListing(a, admin);
  assert.equal(await updateSpecialListing(a, admin, crane()), false);
  assert.equal(await updateSpecialListing(a, owner, crane({ description: 'Звоните 87011234567' })), true);
  assert.equal((await q('SELECT status::text AS s FROM listings WHERE id=$1', [a]))[0].s, 'pending');
  assert.equal((await evaluate((await loadSubject(a))!)).decision, 'reject');
});

test('админ получает уведомление о спецтехнике с кнопками; в канал ничего не уходит', async () => {
  await makeAdmin();
  const { id } = await createSpecialListing(owner, crane(), { photoFileIds: ['f1'] });
  const sent: { m: string; args: any[] }[] = [];
  const api: any = new Proxy({}, { get: (_t, m: string) => async (...args: any[]) => { sent.push({ m, args }); return { message_id: 1 }; } });
  await notifyAdmins(api, id);
  assert.equal(sent.length, 1);
  assert.match(sent[0].args[2].caption, /Спецтехника: Автокраны[\s\S]*15000 ₸\/час/);
  assert.ok(sent[0].args[2].reply_markup);
});
