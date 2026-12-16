import './env.js';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { pool, q } from '../src/db.js';
import { buildServer } from '../src/api/server.js';
import {
  addFavorite, addPhoto, archiveListing, createCarListing, createCarListingEx, listFavorites, normalizeName, removeFavorite,
  setStatus, slugify, updatePrice, upsertTelegramUser, UserBlockedError,
} from '../src/services/listings.js';
import { approveListing, blockListing, blockUser, rejectListing, unblockUser } from '../src/services/moderation.js';
import { car, makeAdmin, resetDb } from './helpers.js';

const app = buildServer();
let owner: any, other: any, admin: any;
const catalog = (qs = '') => app.inject({ url: `/api/listings?limit=50&${qs}` }).then((r) => r.json());
const approve = async (id: number) => assert.ok(await approveListing(id, admin.user.id));

before(async () => {
  await resetDb();
  owner = await upsertTelegramUser({ id: 900001, username: 't_owner', name: 'Owner Test' });
  other = await upsertTelegramUser({ id: 900002, username: 't_other', name: 'Other' });
  admin = await makeAdmin();
});
after(async () => { await app.close(); await pool.end(); });

test('normalizeName и slugify', () => {
  assert.equal(normalizeName('  toyota   CAMRY '), 'Toyota Camry');
  assert.equal(slugify('Тойота Камри'), 'toyota-kamri');
});

test('новое объявление: pending, не видно публично', async () => {
  const id = await createCarListing(owner.id, car({ priceWeek: 150000, taxiApps: ['yandex_go', 'indrive'], noDownpayment: true, buyout: true, fuel: 'gas', gearbox: 'auto' }));
  const row = (await q('SELECT status, slug, taxi_apps FROM listings WHERE id=$1', [id]))[0];
  assert.equal(row.status, 'pending');
  assert.equal(row.slug, 'toyota-camry-2021');
  assert.ok(!(await catalog()).items.some((i: any) => i.id === id));
  assert.equal((await app.inject({ url: `/api/listings/${id}` })).statusCode, 404);
});

test('одобрение: появляется в каталоге; повтор — false; в аудите ID админа; задача в очереди канала', async () => {
  const id = await createCarListing(owner.id, car({ model: 'corolla' }));
  await approve(id);
  assert.equal(await approveListing(id, admin.user.id), false);
  assert.ok((await catalog()).items.some((i: any) => i.id === id));
  const a = (await q('SELECT actor_id FROM audit_log WHERE entity=$1 AND entity_id=$2 AND action LIKE $3', ['listing', id, '%approve%']))[0];
  assert.equal(a.actor_id, admin.user.id);
  assert.equal((await q('SELECT count(*)::int n FROM channel_jobs WHERE listing_id=$1', [id]))[0].n, 1);
});

test('отклонение: причина обязательна; отклонённое не публикуется; одобренное отклонить нельзя', async () => {
  const id = await createCarListing(owner.id, car({ model: 'rav4' }));
  const bad = await app.inject({ method: 'POST', url: `/api/admin/listings/${id}/reject`, headers: admin.headers, payload: {} });
  assert.equal(bad.statusCode, 400);
  assert.ok(await rejectListing(id, admin.user.id, 'плохие фото'));
  assert.equal((await q('SELECT status, reject_reason FROM listings WHERE id=$1', [id]))[0].reject_reason, 'плохие фото');
  const ok = await createCarListing(owner.id, car({ model: 'k5' }));
  await approve(ok);
  assert.equal(await rejectListing(ok, admin.user.id, 'поздно'), false);
});

test('фильтры такси и точный поиск; LIKE-символы экранируются', async () => {
  const id = await createCarListing(owner.id, car({ make: 'hyundai', model: 'sonata', taxiApps: ['indrive'], noDownpayment: true, buyout: true, priceWeek: 140000 }));
  await approve(id);
  assert.ok((await catalog('taxiApp=indrive&noDownpayment=true&buyout=true')).items.some((i: any) => i.id === id));
  assert.ok(!(await catalog('make=%')).items.length, 'make=% не должен матчить всё');
  assert.ok(!(await catalog('model=%25')).items.length, 'model=% не должен матчить всё');
  assert.ok((await catalog('make=HYUNDAI')).items.some((i: any) => i.id === id), 'регистр не важен');
  assert.ok(!(await catalog('make=hyun')).items.some((i: any) => i.id === id), 'марка — точное совпадение');
});

test('карточка: GET не накручивает просмотры; боты не считаются; уникальный просмотр в сутки', async () => {
  const id = await createCarListing(owner.id, car({ model: 'accent' }));
  await approve(id);
  const views = async () => (await q('SELECT views FROM listings WHERE id=$1', [id]))[0].views;
  for (let i = 0; i < 5; i++) await app.inject({ url: `/api/listings/${id}` });
  assert.equal(await views(), 0);
  await app.inject({ method: 'POST', url: `/api/listings/${id}/view`, headers: { 'user-agent': 'Googlebot/2.1' } });
  assert.equal(await views(), 0);
  const ua = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/120' };
  for (let i = 0; i < 3; i++) await app.inject({ method: 'POST', url: `/api/listings/${id}/view`, headers: ua });
  assert.equal(await views(), 1);
  assert.equal((await app.inject({ url: '/api/listings/abc' })).statusCode, 400);
  assert.equal((await app.inject({ url: '/api/listings/999999' })).statusCode, 404);
});

test('публичный API не отдаёт телефон, username, owner_id; есть признаки contacts', async () => {
  const id = await createCarListing(owner.id, car({ model: 'elantra', contactPhone: '+77011234567', contactTelegram: 'drv_owner' }));
  await approve(id);
  const list = JSON.stringify(await catalog());
  const one = (await app.inject({ url: `/api/listings/${id}` })).json();
  for (const s of [list, JSON.stringify(one)]) {
    assert.ok(!s.includes('77011234567') && !s.includes('drv_owner'), 'контакты утекли');
    assert.ok(!/owner_id|contact_phone|contact_telegram|reject_reason/.test(s));
  }
  assert.deepEqual(one.contacts, { call: true, whatsapp: true, telegram: true });
});

test('выдача контакта: по запросу, пишет статистику, только active; старый путь работает', async () => {
  const id = await createCarListing(owner.id, car({ model: 'rio', contactPhone: '+77015550000', contactTelegram: 'rio_owner' }));
  const early = await app.inject({ method: 'POST', url: `/api/listings/${id}/contact`, payload: { kind: 'whatsapp' } });
  assert.equal(early.statusCode, 404, 'pending — контакт недоступен');
  await approve(id);
  const wa = (await app.inject({ method: 'POST', url: `/api/listings/${id}/contact`, payload: { kind: 'whatsapp' } })).json();
  assert.equal(wa.url, 'https://wa.me/77015550000');
  const tg = (await app.inject({ method: 'POST', url: `/api/listings/${id}/contact`, payload: { kind: 'telegram' } })).json();
  assert.equal(tg.url, 'https://t.me/rio_owner');
  const old = await app.inject({ method: 'POST', url: '/api/events/contact', payload: { listingId: id, kind: 'call' } });
  assert.equal(old.json().url, 'tel:+77015550000');
  assert.equal((await q('SELECT count(*)::int n FROM contact_events WHERE listing_id=$1', [id]))[0].n, 3);
});

test('чужой владелец не меняет объявление; цена пишет историю; «занята» скрывает', async () => {
  const id = await createCarListing(owner.id, car({ model: 'cerato' }));
  await approve(id);
  assert.equal(await updatePrice(id, other.id, 1), false);
  assert.ok(await updatePrice(id, owner.id, 30000));
  assert.ok((await q('SELECT count(*)::int n FROM price_history WHERE listing_id=$1', [id]))[0].n >= 2);
  assert.ok(await setStatus(id, owner.id, 'rented'));
  assert.ok(!(await catalog()).items.some((i: any) => i.id === id && i.status === 'active'));
});

test('удаление = архив; блокировка объявления админом снимает с публикации', async () => {
  const a = await createCarListing(owner.id, car({ model: 'lancer' }));
  await approve(a);
  assert.ok(await archiveListing(a, owner.id));
  assert.ok(!(await catalog()).items.some((i: any) => i.id === a));
  const b = await createCarListing(owner.id, car({ model: 'octavia' }));
  await approve(b);
  assert.ok(await blockListing(b, admin.user.id, 'жалобы'));
  assert.equal((await app.inject({ url: `/api/listings/${b}` })).statusCode, 404);
});

test('блокировка пользователя: запрет создавать, объявления скрыты, разблокировка возвращает на модерацию', async () => {
  const u = await upsertTelegramUser({ id: 900077, username: 'blk' });
  const id = await createCarListing(u.id, car({ model: 'solaris' }));
  await approve(id);
  assert.ok(await blockUser(u.id, admin.user.id, 'мошенничество'));
  assert.equal((await q('SELECT status FROM listings WHERE id=$1', [id]))[0].status, 'blocked');
  await assert.rejects(() => createCarListingEx(u.id, car()), UserBlockedError);
  assert.equal(await blockUser(admin.user.id, admin.user.id, 'себя нельзя'), false);
  assert.ok(await unblockUser(u.id, admin.user.id));
  assert.equal((await q('SELECT status FROM listings WHERE id=$1', [id]))[0].status, 'pending');
  assert.ok((await q('SELECT count(*)::int n FROM audit_log WHERE actor_id=$1 AND action LIKE $2', [admin.user.id, '%user%']))[0].n >= 2);
});

test('идемпотентность: тот же ключ → одно объявление, фото не дублируются', async () => {
  const opts = { idempotencyKey: 'k-1', photoFileIds: ['F1', 'F2'] };
  const rs = await Promise.all(Array.from({ length: 8 }, () => createCarListingEx(owner.id, car({ model: 'idem' }), opts)));
  assert.equal(new Set(rs.map((r) => r.id)).size, 1);
  assert.equal(rs.filter((r) => r.created).length, 1);
  assert.equal((await q('SELECT count(*)::int n FROM photos WHERE listing_id=$1', [rs[0].id]))[0].n, 2);
  const another = await createCarListingEx(owner.id, car({ model: 'idem' }), { idempotencyKey: 'k-2' });
  assert.notEqual(another.id, rs[0].id);
});

test('избранное: только опубликованные', async () => {
  const pend = await createCarListing(owner.id, car({ model: 'fav1' }));
  const act = await createCarListing(owner.id, car({ model: 'fav2' }));
  await approve(act);
  const vid = (await app.inject({ method: 'POST', url: '/api/visits', payload: {} })).json().id;
  assert.ok(vid);
  assert.equal(await addFavorite(other.id, pend), false);
  assert.ok(await addFavorite(other.id, act));
  assert.equal((await listFavorites(other.id)).length, 1);
  await removeFavorite(other.id, act);
  assert.equal((await listFavorites(other.id)).length, 0);
});

test('валидация', async () => {
  await assert.rejects(() => createCarListing(owner.id, car({ priceDay: undefined })));
  await assert.rejects(() => createCarListing(owner.id, car({ year: 1950 })));
  await assert.rejects(() => createCarListing(owner.id, car({ citySlug: 'nowhere' })));
  await assert.rejects(() => createCarListing(owner.id, car({ fleetTerms: 'x'.repeat(501) })));
  assert.equal((await app.inject({ url: '/api/listings?limit=abc' })).statusCode, 400);
});

test('/api/meta и /api/health', async () => {
  assert.ok((await app.inject({ url: '/api/meta' })).json().cities.length >= 1);
  assert.equal((await app.inject({ url: '/api/health' })).json().db, true);
  void addPhoto;
});
