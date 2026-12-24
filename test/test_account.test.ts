import './env.js';
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { resetDb, car } from './helpers.js';
import { pool, q } from '../src/db.js';
import { config } from '../src/config.js';
import { createSpecialListing } from '../src/services/specialListings.js';
import { searchSpecial, getSpecial } from '../src/services/specialCatalog.js';
import { createCarListing, getContactLink, getListing, getPhoto, searchListings, SearchParams, upsertTelegramUser, listByOwner, toPublic } from '../src/services/listings.js';
import { approveListing } from '../src/services/moderation.js';
import { recordEvents } from '../src/services/listingEvents.js';
import { buildSitemap } from '../src/services/seo.js';
import { buildServer } from '../src/api/server.js';

const app = buildServer({ api: new Proxy({}, { get: () => async () => ({ message_id: 1 }) }) } as any);
const crane = () => ({ category: 'truck-crane' as const, make: 'XCMG', model: 'QY25K', year: 2020, citySlug: 'almaty', priceHour: 15000, priceShift: 100000, contactPhone: '+77010000001', specs: { capacityT: 25 } } as any);
const visitor = (userId: number | null = null) => ({ ip: '10.0.0.7', userAgent: 'Mozilla/5.0 Test', userId });
let real = 0, tester = 0, admin = 0;
before(resetDb);
beforeEach(async () => {
  await resetDb();
  real = (await upsertTelegramUser({ id: 2001, name: 'Реальный' })).id;
  tester = (await upsertTelegramUser({ id: 2002, name: 'Проверяющий' })).id;
  admin = (await upsertTelegramUser({ id: 2003, name: 'Админ' })).id;
  await q('UPDATE users SET is_test=true WHERE id=$1', [tester]);
  config.specialPublic = true;
});
after(async () => { config.specialPublic = false; await app.close(); await pool.end(); });

test('T1: флаг переносится на объявления владельца и снимается вместе с ним; по умолчанию false', async () => {
  assert.equal((await q('SELECT is_test FROM users WHERE id=$1', [real]))[0].is_test, false);
  const t = await createCarListing(tester, car()); const r = await createCarListing(real, car());
  assert.equal((await q('SELECT is_test FROM listings WHERE id=$1', [t]))[0].is_test, true);
  assert.equal((await q('SELECT is_test FROM listings WHERE id=$1', [r]))[0].is_test, false);
  await q('UPDATE users SET is_test=false WHERE id=$1', [tester]);
  assert.equal((await q('SELECT is_test FROM listings WHERE id=$1', [t]))[0].is_test, false);
  await q('UPDATE users SET is_test=true WHERE id=$1', [tester]);
  assert.equal((await q('SELECT is_test FROM listings WHERE id=$1', [t]))[0].is_test, true);
});

test('T2: объявления тестового аккаунта проходят одобрение, но не видны публично, не в sitemap, не в канале; обычные — видны', async () => {
  const tt = await createCarListing(tester, car()); const rt = await createCarListing(real, car());
  const ts = (await createSpecialListing(tester, crane(), { photoFileIds: ['f1'] })).id; const rs = (await createSpecialListing(real, crane(), { photoFileIds: ['f2'] })).id;
  await q(`UPDATE listings SET contact_phone='+77010000001' WHERE id = ANY($1)`, [[tt, rt, ts, rs]]);
  for (const id of [tt, rt, ts, rs]) assert.equal(await approveListing(id, admin), true, 'одобрение работает как обычно');
  assert.equal((await q('SELECT status FROM listings WHERE id=$1', [tt]))[0].status, 'active');
  const ids = async () => (await searchListings(SearchParams.parse({}), null)).items.map((x: any) => Number(x.id));
  assert.deepEqual(await ids(), [rt]);
  assert.deepEqual((await searchSpecial({}, null)).items.map((x: any) => Number(x.id)), [rs]);
  assert.equal(await getSpecial(ts, null), null); assert.ok(await getSpecial(rs, null));
  const map = await buildSitemap(); assert.ok(map.includes(`?id=${rt}<`) && map.includes(`?id=${rs}<`)); assert.doesNotMatch(map, new RegExp(`\\?id=(${tt}|${ts})<`));
  const jobs = (await q('SELECT listing_id FROM channel_jobs')).map((x: any) => Number(x.listing_id)).sort();
  assert.deepEqual(jobs, [rt, rs].sort(), 'в очереди канала только обычные объявления');
  // HTTP и контакты
  for (const id of [tt, ts]) {
    assert.equal((await app.inject({ method: 'GET', url: `/api/listings/${id}` })).statusCode, 404);
    assert.equal((await app.inject({ method: 'GET', url: `/car/?id=${id}` })).statusCode, 404);
    assert.equal(await getContactLink(id, { kind: 'whatsapp' }, real, visitor(real)), null);
    const go = await app.inject({ method: 'GET', url: `/api/go/${id}/whatsapp`, headers: { 'user-agent': 'Mozilla/5.0 Test' } });
    assert.doesNotMatch(String(go.headers.location ?? ''), /wa\.me/);
  }
  assert.equal((await app.inject({ method: 'GET', url: `/api/listings/${rt}` })).statusCode, 200, 'положительный контроль');
  const ph = Number((await q('SELECT id FROM photos WHERE listing_id=$1', [ts]))[0].id); assert.equal(await getPhoto(ph), null); assert.ok(await getPhoto(ph, true));
  const pub = toPublic(await getListing(rt)); assert.equal('is_test' in pub, false, 'флаг не уходит в публичный ответ');
  // владелец своё объявление в кабинете видит
  assert.deepEqual((await listByOwner(tester)).map((x: any) => Number(x.id)).sort(), [tt]);
});

test('T3: действия тестового аккаунта и события по его объявлениям в статистику не пишутся; остальные — пишутся', async () => {
  const rt = await createCarListing(real, car()); await approveListing(rt, admin);
  await q(`UPDATE listings SET contact_phone='+77010000001' WHERE id=$1`, [rt]);
  assert.equal(await recordEvents('view', [rt], visitor(tester)), 0);
  assert.ok((await getContactLink(rt, { kind: 'whatsapp' }, tester, visitor(tester)))?.url.startsWith('https://wa.me/'), 'сам сценарий работает');
  assert.equal(Number((await q('SELECT count(*)::int n FROM listing_events'))[0].n), 0);
  assert.equal(Number((await q('SELECT count(*)::int n FROM contact_events'))[0].n), 0);
  assert.equal(await recordEvents('view', [rt], visitor(real === tester ? null : null)), 1, 'обычный посетитель считается');
  assert.ok(await getContactLink(rt, { kind: 'whatsapp' }, admin, { ...visitor(admin), ip: '10.0.0.9' }));
  assert.equal(Number((await q('SELECT count(*)::int n FROM contact_events'))[0].n), 1);
});

test('T4: права не меняются — тестовый аккаунт без ролей admin/moderator', async () => {
  assert.equal((await q(`SELECT count(*)::int n FROM user_roles WHERE user_id=$1 AND role IN ('admin','moderator')`, [tester]))[0].n, 0);
});
