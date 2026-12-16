import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { migrate } from '../src/migrate.js';
import { pool, q } from '../src/db.js';
import { buildServer } from '../src/api/server.js';
import {
  addPhoto, archiveListing, createCarListing, normalizeName, setStatus, updatePrice, upsertTelegramUser,
} from '../src/services/listings.js';

const app = buildServer();
let owner: any, other: any;
const ids: number[] = [];

before(async () => {
  await migrate();
  owner = await upsertTelegramUser({ id: 900001, username: 't_owner', name: 'Owner' });
  other = await upsertTelegramUser({ id: 900002, username: 't_other', name: 'Other' });
});

after(async () => {
  const uid = [owner.id, other.id];
  await q('DELETE FROM listings WHERE owner_id = ANY($1)', [uid]); // FK на владельца намеренно без CASCADE
  await q('DELETE FROM users WHERE id = ANY($1)', [uid]);
  await pool.end();
});

test('normalizeName', () => {
  assert.equal(normalizeName('  toyota   CAMRY '), 'Toyota Camry');
  assert.equal(normalizeName('land-rover'), 'Land-Rover');
});

test('upsertTelegramUser идемпотентен', async () => {
  const again = await upsertTelegramUser({ id: 900001, username: 't_owner' });
  assert.equal(again.id, owner.id);
});

test('создание объявления и фильтры каталога', async () => {
  ids.push(await createCarListing(owner.id, { make: 'toyota', model: 'camry', year: 2021, priceDay: 25000, deposit: 50000, gearbox: 'auto', contactPhone: '+77001112233' }));
  ids.push(await createCarListing(owner.id, { make: 'hyundai', model: 'solaris', year: 2019, priceDay: 12000, deposit: 0, gearbox: 'manual' }));
  ids.push(await createCarListing(owner.id, { make: 'kia', model: 'k5', year: 2022, priceDay: 30000, deposit: 80000, gearbox: 'auto' }));

  const mine = (qs: string) => app.inject({ url: `/api/listings?city=almaty&${qs}` }).then((r) => r.json());
  const all = await mine('limit=50');
  assert.ok(ids.every((id) => all.items.some((i: any) => i.id === id)));

  const cheap = await mine('priceMax=15000');
  assert.ok(cheap.items.every((i: any) => i.price_day <= 15000));
  assert.ok(cheap.items.some((i: any) => i.model === 'Solaris'));
  assert.ok(!cheap.items.some((i: any) => i.id === ids[0]));

  const auto = await mine('gearbox=auto&make=toyota');
  assert.ok(auto.items.some((i: any) => i.id === ids[0]));
  assert.ok(auto.items.every((i: any) => i.make === 'Toyota' && i.gearbox === 'auto'));

  const sorted = await mine('sort=price_asc&limit=50');
  const prices = sorted.items.map((i: any) => i.price_day);
  assert.deepEqual(prices, [...prices].sort((a, b) => a - b));
});

test('карточка: счётчик просмотров, owner_id скрыт, 404 для несуществующей', async () => {
  const r1 = await app.inject({ url: `/api/listings/${ids[0]}` });
  assert.equal(r1.statusCode, 200);
  assert.equal(r1.json().owner_id, undefined);
  const r2 = await app.inject({ url: `/api/listings/${ids[0]}` });
  assert.equal(r2.json().views, r1.json().views + 1);
  assert.equal((await app.inject({ url: '/api/listings/99999999' })).statusCode, 404);
  assert.equal((await app.inject({ url: '/api/listings/abc' })).statusCode, 400);
});

test('чужой владелец не может менять объявление', async () => {
  assert.equal(await updatePrice(ids[0], other.id, 1000), false);
  assert.equal(await setStatus(ids[0], other.id, 'paused'), false);
  assert.equal(await archiveListing(ids[0], other.id), false);
});

test('смена цены пишет историю; статус «занята» скрывает из каталога', async () => {
  assert.equal(await updatePrice(ids[1], owner.id, 13000), true);
  const hist = await q('SELECT price_day FROM price_history WHERE listing_id=$1 ORDER BY id', [ids[1]]);
  assert.deepEqual(hist.map((h) => h.price_day), [12000, 13000]);

  assert.equal(await setStatus(ids[1], owner.id, 'rented'), true);
  const r = await app.inject({ url: '/api/listings?limit=50' }).then((x) => x.json());
  assert.ok(!r.items.some((i: any) => i.id === ids[1]));
});

test('удаление = архив, из каталога и карточки пропадает', async () => {
  assert.equal(await archiveListing(ids[2], owner.id), true);
  assert.equal((await app.inject({ url: `/api/listings/${ids[2]}` })).statusCode, 404);
  const row = (await q('SELECT status FROM listings WHERE id=$1', [ids[2]]))[0];
  assert.equal(row.status, 'archived');
});

test('валидация: плохая цена и неверные параметры', async () => {
  await assert.rejects(createCarListing(owner.id, { make: 'a', model: 'b', year: 2020, priceDay: -5 }));
  await assert.rejects(createCarListing(owner.id, { make: 'a', model: 'b', year: 2020, priceDay: 1000, citySlug: 'nowhere' }));
  assert.equal((await app.inject({ url: '/api/listings?gearbox=cvt' })).statusCode, 400);
});

test('фото привязывается и отдаётся в карточке', async () => {
  await addPhoto(ids[0], 'FILE_ID_TEST');
  const l = (await app.inject({ url: `/api/listings/${ids[0]}` })).json();
  assert.equal(l.photo_ids.length, 1);
});

test('/api/meta возвращает города и марки', async () => {
  const m = (await app.inject({ url: '/api/meta' })).json();
  assert.ok(m.cities.some((c: any) => c.slug === 'almaty'));
  assert.ok(m.makes.some((x: any) => x.make === 'Toyota'));
});
