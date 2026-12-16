import './env.js';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { migrate } from '../src/migrate.js';
import { pool, q } from '../src/db.js';
import { buildServer } from '../src/api/server.js';
import {
  addFavorite, addPhoto, archiveListing, createCarListing, listFavorites, normalizeName, removeFavorite,
  setStatus, slugify, updatePrice, upsertTelegramUser,
} from '../src/services/listings.js';
import { approveListing, rejectListing } from '../src/services/moderation.js';
import { contactKeyboard, listingCaption } from '../src/services/channel.js';
import { createBot } from '../src/bot/bot.js';

const app = buildServer();
const ADMIN = { authorization: 'Bearer test-admin-token' };
let owner: any, other: any;
const ids: number[] = [];

const car = (o: object = {}) => ({ make: 'toyota', model: 'camry', year: 2021, priceDay: 25000, deposit: 50000, ...o });
const catalog = (qs = '') => app.inject({ url: `/api/listings?limit=50&${qs}` }).then((r) => r.json());

before(async () => {
  await migrate();
  owner = await upsertTelegramUser({ id: 900001, username: 't_owner', name: 'Owner Test' });
  other = await upsertTelegramUser({ id: 900002, username: 't_other', name: 'Other' });
});

after(async () => {
  const uid = [owner.id, other.id];
  await q('DELETE FROM visits WHERE id IN (SELECT visit_id FROM contact_events WHERE listing_id = ANY($1))', [ids]).catch(() => {});
  await q("DELETE FROM audit_log WHERE entity='listing' AND entity_id = ANY($1)", [ids]);
  await q('DELETE FROM listings WHERE owner_id = ANY($1)', [uid]); // FK на владельца намеренно без CASCADE
  await q('DELETE FROM users WHERE id = ANY($1)', [uid]);
  await pool.end();
});

test('normalizeName и slugify (в т.ч. кириллица)', () => {
  assert.equal(normalizeName('  toyota   CAMRY '), 'Toyota Camry');
  assert.equal(slugify('Тойота Камри'), 'toyota-kamri');
  assert.equal(slugify('Land Cruiser'), 'land-cruiser');
});

test('upsertTelegramUser идемпотентен', async () => {
  assert.equal((await upsertTelegramUser({ id: 900001, username: 't_owner' })).id, owner.id);
});

test('новое объявление уходит на модерацию и не видно публично', async () => {
  const id = await createCarListing(owner.id, car({
    priceWeek: 150000, taxiApps: ['yandex_go', 'indrive'], noDownpayment: true, buyout: true, fuel: 'gas', gearbox: 'auto',
  }));
  ids.push(id);
  const row = (await q('SELECT status, slug, taxi_apps FROM listings WHERE id=$1', [id]))[0];
  assert.equal(row.status, 'pending');
  assert.equal(row.slug, 'toyota-camry-2021');
  assert.deepEqual(row.taxi_apps, ['yandex_go', 'indrive']);
  assert.ok(!(await catalog()).items.some((i: any) => i.id === id));
  assert.equal((await app.inject({ url: `/api/listings/${id}` })).statusCode, 404);
});

test('админ-API: без токена 401, с неверным 401, очередь содержит объявление', async () => {
  assert.equal((await app.inject({ url: '/api/admin/pending' })).statusCode, 401);
  assert.equal((await app.inject({ url: '/api/admin/pending', headers: { authorization: 'Bearer wrong-token-xx' } })).statusCode, 401);
  const r = await app.inject({ url: '/api/admin/pending', headers: ADMIN });
  assert.equal(r.statusCode, 200);
  assert.ok(r.json().items.some((i: any) => i.id === ids[0]));
});

test('одобрение: объявление появляется в каталоге; повторное одобрение — 404; в аудите есть запись', async () => {
  const r = await app.inject({ method: 'POST', url: `/api/admin/listings/${ids[0]}/approve`, headers: ADMIN });
  assert.equal(r.statusCode, 200);
  assert.ok((await catalog()).items.some((i: any) => i.id === ids[0]));
  assert.equal((await app.inject({ method: 'POST', url: `/api/admin/listings/${ids[0]}/approve`, headers: ADMIN })).statusCode, 404);
  const log = await q(`SELECT 1 FROM audit_log WHERE action='approve' AND entity_id=$1`, [ids[0]]);
  assert.equal(log.length, 1);
});

test('отклонение требует причину; отклонённое не публикуется и хранит причину', async () => {
  const id = await createCarListing(owner.id, car({ make: 'kia', model: 'k5', year: 2022, priceDay: 30000 }));
  ids.push(id);
  const bad = await app.inject({ method: 'POST', url: `/api/admin/listings/${id}/reject`, headers: ADMIN, payload: {} });
  assert.equal(bad.statusCode, 400);
  const ok = await app.inject({ method: 'POST', url: `/api/admin/listings/${id}/reject`, headers: ADMIN, payload: { reason: 'Нет фото' } });
  assert.equal(ok.statusCode, 200);
  const row = (await q('SELECT status, reject_reason FROM listings WHERE id=$1', [id]))[0];
  assert.deepEqual(row, { status: 'rejected', reject_reason: 'Нет фото' });
  assert.ok(!(await catalog()).items.some((i: any) => i.id === id));
  assert.equal(await setStatus(id, owner.id, 'active'), false); // владелец не может обойти модерацию
});

test('фильтры такси: приложение, без взноса, выкуп, газ, неделя', async () => {
  const cheap = await createCarListing(owner.id, car({ make: 'hyundai', model: 'solaris', year: 2019, priceDay: 12000, deposit: 0, gearbox: 'manual', fuel: 'petrol' }));
  ids.push(cheap);
  await approveListing(cheap, null);

  const idr = await catalog('taxiApp=indrive');
  assert.ok(idr.items.some((i: any) => i.id === ids[0]) && !idr.items.some((i: any) => i.id === cheap));
  const nodp = await catalog('noDownpayment=true&buyout=true&fuel=gas');
  assert.ok(nodp.items.length >= 1 && nodp.items.every((i: any) => i.no_downpayment && i.buyout && i.fuel === 'gas'));
  const week = await catalog('priceWeekMax=160000');
  assert.ok(week.items.some((i: any) => i.id === ids[0]));
  assert.ok(!(await catalog('priceWeekMax=100000')).items.some((i: any) => i.id === ids[0]));
  const cheapOnly = await catalog('priceMax=15000&city=almaty');
  assert.ok(cheapOnly.items.some((i: any) => i.id === cheap) && cheapOnly.items.every((i: any) => i.price_day <= 15000));
  const sorted = (await catalog('sort=price_asc')).items.map((i: any) => i.price_day).filter(Boolean);
  assert.deepEqual(sorted, [...sorted].sort((a: number, b: number) => a - b));
});

test('карточка: счётчик просмотров, внутренние поля скрыты, 404/400', async () => {
  const r1 = (await app.inject({ url: `/api/listings/${ids[0]}` })).json();
  assert.equal(r1.owner_id, undefined);
  assert.equal(r1.reject_reason, undefined);
  assert.equal(r1.owner_name, 'Owner');
  const r2 = (await app.inject({ url: `/api/listings/${ids[0]}` })).json();
  assert.equal(r2.views, r1.views + 1);
  assert.equal((await app.inject({ url: '/api/listings/99999999' })).statusCode, 404);
  assert.equal((await app.inject({ url: '/api/listings/abc' })).statusCode, 400);
});

test('чужой владелец не может менять объявление', async () => {
  assert.equal(await updatePrice(ids[0], other.id, 1000), false);
  assert.equal(await setStatus(ids[0], other.id, 'paused'), false);
  assert.equal(await archiveListing(ids[0], other.id), false);
});

test('смена цены пишет историю; «занята» скрывает из каталога', async () => {
  const id = ids[2]; // hyundai
  assert.equal(await updatePrice(id, owner.id, 13000), true);
  const hist = await q('SELECT price_day FROM price_history WHERE listing_id=$1 ORDER BY id', [id]);
  assert.deepEqual(hist.map((h) => h.price_day), [12000, 13000]);
  assert.equal(await setStatus(id, owner.id, 'rented'), true);
  assert.ok(!(await catalog()).items.some((i: any) => i.id === id));
  assert.equal((await app.inject({ url: `/api/listings/${id}` })).statusCode, 200); // карточка остаётся доступной
});

test('удаление = архив; блокировка админом снимает с публикации', async () => {
  const id = await createCarListing(owner.id, car({ make: 'skoda', model: 'rapid', year: 2020 }));
  ids.push(id);
  await approveListing(id, null);
  assert.equal((await app.inject({ method: 'POST', url: `/api/admin/listings/${id}/block`, headers: ADMIN, payload: { reason: 'Мошенничество' } })).statusCode, 200);
  assert.equal((await app.inject({ url: `/api/listings/${id}` })).statusCode, 404);
  const id2 = ids[0];
  const arch = await createCarListing(owner.id, car({ make: 'lada', model: 'vesta' }));
  ids.push(arch);
  await approveListing(arch, null);
  assert.equal(await archiveListing(arch, owner.id), true);
  assert.equal((await q('SELECT status FROM listings WHERE id=$1', [arch]))[0].status, 'archived');
  assert.ok(id2);
});

test('избранное: добавление, список, удаление; нельзя добавить не опубликованное', async () => {
  assert.equal(await addFavorite(other.id, ids[0]), true);
  assert.equal(await addFavorite(other.id, ids[0]), true); // идемпотентно
  assert.equal((await listFavorites(other.id)).length, 1);
  const pending = await createCarListing(owner.id, car({ make: 'bmw', model: 'x5' }));
  ids.push(pending);
  assert.equal(await addFavorite(other.id, pending), false);
  await removeFavorite(other.id, ids[0]);
  assert.equal((await listFavorites(other.id)).length, 0);
});

test('UTM-визит и обращение попадают в статистику источников', async () => {
  const v = await app.inject({ method: 'POST', url: '/api/visits', payload: { utm_source: 'test_google', utm_medium: 'cpc', utm_campaign: 'taxi_almaty' } });
  assert.equal(v.statusCode, 201);
  const visitId = v.json().id;
  const c = await app.inject({ method: 'POST', url: '/api/events/contact', payload: { listingId: ids[0], kind: 'whatsapp', visitId } });
  assert.equal(c.statusCode, 201);
  assert.equal((await app.inject({ method: 'POST', url: '/api/events/contact', payload: { listingId: 99999999, kind: 'call' } })).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: '/api/events/contact', payload: { listingId: ids[0], kind: 'sms' } })).statusCode, 400);

  const stats = (await app.inject({ url: '/api/admin/stats', headers: ADMIN })).json();
  const src = stats.bySource.find((s: any) => s.source === 'test_google');
  assert.deepEqual(src, { source: 'test_google', visits: 1, contacts: 1 });
  assert.ok(stats.activeListings >= 1 && stats.users >= 2 && stats.contacts >= 1);
  assert.ok(stats.topMakes.some((m: any) => m.make === 'Toyota'));
  await q(`DELETE FROM contact_events WHERE visit_id=$1`, [visitId]);
  await q(`DELETE FROM visits WHERE id=$1`, [visitId]);
});

test('валидация: нет цены, плохой год, неизвестный город, неверные фильтры', async () => {
  await assert.rejects(createCarListing(owner.id, { make: 'a', model: 'b', year: 2020 }));
  await assert.rejects(createCarListing(owner.id, car({ priceDay: -5 })));
  await assert.rejects(createCarListing(owner.id, car({ year: 1950 })));
  await assert.rejects(createCarListing(owner.id, car({ citySlug: 'nowhere' })));
  assert.equal((await app.inject({ url: '/api/listings?gearbox=cvt' })).statusCode, 400);
  assert.equal((await app.inject({ url: '/api/listings?taxiApp=uber2' })).statusCode, 400);
});

test('отклонение уже опубликованного невозможно (только из pending)', async () => {
  assert.equal(await rejectListing(ids[0], null, 'поздно'), false);
});

test('фото и /api/meta', async () => {
  await addPhoto(ids[0], 'FILE_ID_TEST');
  assert.equal((await app.inject({ url: `/api/listings/${ids[0]}` })).json().photo_ids.length, 1);
  const m = (await app.inject({ url: '/api/meta' })).json();
  assert.ok(m.cities.some((c: any) => c.slug === 'almaty'));
  assert.deepEqual(m.taxiApps.map((a: any) => a.id), ['yandex_go', 'indrive', 'other']);
});

test('пост в канале: единый формат и кнопки связи', async () => {
  const l = (await app.inject({ url: `/api/listings/${ids[0]}` })).json();
  const cap = listingCaption(l);
  for (const part of ['Toyota Camry, 2021', 'Алматы', '25 000 ₸/сутки', '150 000 ₸/неделя', 'Без первоначального взноса', 'Возможен выкуп', 'Yandex Go, inDrive', 'Газ', `#${l.id}`]) {
    assert.ok(cap.includes(part), `нет «${part}» в:\n${cap}`);
  }
  const buttons = contactKeyboard({ ...l, contact_phone: '+7 700 111 22 33', contact_telegram: '@t_owner' }).inline_keyboard.flat();
  const urls = buttons.map((b: any) => b.url);
  assert.ok(urls.includes('https://t.me/t_owner'));
  assert.ok(urls.includes('https://wa.me/77001112233'));
  assert.ok(urls.some((u: string) => u.endsWith(`/almaty/toyota-camry-2021/${l.id}`)));
});

test('бот собирается без сети и без ошибок регистрации обработчиков', () => {
  assert.doesNotThrow(() => createBot('123456:TEST_TOKEN_NOT_REAL'));
});
