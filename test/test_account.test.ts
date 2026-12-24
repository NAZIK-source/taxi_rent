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
import { confirmChallengeByBot } from '../src/services/telegramLogin.js';
import { getOwnPhoto, getOwnListing, listOwnerPage, ownerCounts } from '../src/services/listings.js';
import { listOwnSpecial } from '../src/services/specialListings.js';

const app = buildServer({ api: new Proxy({}, { get: () => async () => ({ message_id: 1 }) }) } as any);
const crane = () => ({ category: 'truck-crane' as const, make: 'XCMG', model: 'QY25K', year: 2020, citySlug: 'almaty', priceHour: 15000, priceShift: 100000, contactPhone: '+77010000001', specs: { capacityT: 25 } } as any);
config.botToken = '123456:FAKE_TOKEN_FOR_TESTS'; config.botUsername = 'taxirent_test_bot';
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

/** Вход на сайте (Telegram-подтверждение, как в кабинете) и запросы с cookie. */
async function webLogin(tg: number) {
  const jar = new Map<string, string>();
  const call = async (method: string, url: string, payload?: any) => {
    const headers: Record<string, string> = { origin: 'https://taxirent.test', 'x-requested-with': 'taxirent-web', 'sec-fetch-site': 'same-origin' };
    const ck = [...jar.entries()].filter(([k]) => !(k === 'tr_rt' || k.startsWith('tr_pc_')) || url.startsWith('/api/web/auth')).map(([k, v]) => `${k}=${v}`).join('; '); if (ck) headers.cookie = ck;
    const r = await app.inject({ method: method as any, url, headers, payload: method === 'GET' ? undefined : (payload ?? {}), remoteAddress: '10.88.0.1' });
    for (const c of ([] as string[]).concat(r.headers['set-cookie'] ?? [])) { const [kv] = c.split(';'); const i = kv.indexOf('='); const k = kv.slice(0, i), v = kv.slice(i + 1); if (v === '') jar.delete(k); else jar.set(k, v); }
    return r;
  };
  const b = (await call('POST', '/api/web/auth/challenge')).json();
  assert.equal((await confirmChallengeByBot(b.challenge_id, tg, b.match_number)).result, 'confirmed');
  assert.equal((await call('POST', `/api/web/auth/challenge/${b.challenge_id}/poll`)).json().status, 'ok');
  return call;
}

test('T5: владелец с is_test видит свои объявления и фото в любом статусе (кабинет, форма, фото); посторонний — нет', async () => {
  const tg = 2002;                                                   // tester из beforeEach (is_test = true), вход через Telegram-подтверждение
  const call = await webLogin(tg);
  const car1 = await createCarListing(tester, car()); const sp = (await createSpecialListing(tester, crane(), { photoFileIds: ['f1'] })).id;
  await q(`INSERT INTO photos (listing_id, tg_file_id, position) VALUES ($1,'f9',0)`, [car1]);
  const carPhoto = Number((await q('SELECT id FROM photos WHERE listing_id=$1', [car1]))[0].id); const spPhoto = Number((await q('SELECT id FROM photos WHERE listing_id=$1', [sp]))[0].id);
  // pending
  assert.equal((await getOwnListing(car1, tester))?.status, 'pending');
  assert.ok(await getOwnPhoto(carPhoto, tester)); assert.ok(await getOwnPhoto(spPhoto, tester));
  assert.equal(await getOwnPhoto(carPhoto, real), null, 'чужой владелец фото не получает');
  const list = (await call('GET', '/api/web/me/listings')).json(); assert.deepEqual(list.items.map((x: any) => Number(x.id)), [car1]);
  assert.equal((await call('GET', `/api/web/me/listings/${car1}/edit`)).statusCode, 200);
  assert.deepEqual((await call('GET', '/api/web/me/special')).json().items.map((x: any) => Number(x.id)), [sp]);
  assert.equal((await call('GET', `/api/web/me/special/${sp}`)).statusCode, 200);
  assert.notEqual((await call('GET', `/api/web/me/photos/${carPhoto}`)).statusCode, 404, 'свои фото отдаются (до одобрения)');
  // после одобрения (публично не видно, у владельца — доступно)
  await approveListing(car1, admin); await approveListing(sp, admin);
  assert.equal((await getOwnListing(car1, tester))?.status, 'active');
  assert.deepEqual((await listOwnerPage(tester, 10, 0, 'all')).items.map((x: any) => Number(x.id)), [car1]);
  assert.equal((await ownerCounts(tester)).active, 1);
  assert.equal((await listOwnSpecial(tester)).length, 1);
  assert.notEqual((await call('GET', `/api/web/me/photos/${carPhoto}`)).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: `/api/photos/${carPhoto}` })).statusCode, 404, 'публичная выдача фото закрыта');
  // чужой не видит чужое
  const other = await webLogin(2001);
  assert.equal((await other('GET', `/api/web/me/photos/${carPhoto}`)).statusCode, 404);
  assert.equal((await other('GET', `/api/web/me/listings/${car1}/edit`)).statusCode, 404);
  assert.equal((await other('GET', `/api/web/me/special/${sp}`)).statusCode, 404);
});

test('T6 (регрессия): у опубликованного объявления тестового аккаунта в кабинете фото идёт по защищённому адресу владельца, а не по публичному', async () => {
  const call = await webLogin(2002);                                   // tester (is_test)
  const t = await createCarListing(tester, car()); await q(`INSERT INTO photos (listing_id, tg_file_id, position) VALUES ($1,'f9',0)`, [t]);
  const r = await createCarListing(real, car()); await q(`INSERT INTO photos (listing_id, tg_file_id, position) VALUES ($1,'f8',0)`, [r]);
  await approveListing(t, admin); await approveListing(r, admin);
  const tp = Number((await q('SELECT id FROM photos WHERE listing_id=$1', [t]))[0].id); const rp = Number((await q('SELECT id FROM photos WHERE listing_id=$1', [r]))[0].id);
  const item = (await call('GET', '/api/web/me/listings')).json().items.find((x: any) => Number(x.id) === t);
  assert.equal(item.status, 'active'); assert.equal(item.photo_url, `/api/web/me/photos/${tp}`, 'не публичный /api/photos/…, который для тестового аккаунта закрыт');
  assert.equal(item.public_url, null); assert.equal(item.channel_url, null);
  assert.notEqual((await call('GET', item.photo_url)).statusCode, 404, 'владелец получает своё фото');
  assert.equal((await app.inject({ method: 'GET', url: `/api/photos/${tp}` })).statusCode, 404, 'публично — закрыто');
  assert.equal((await app.inject({ method: 'GET', url: `/api/photos/${tp}/thumb` })).statusCode, 404);
  const other = await webLogin(2001);
  assert.equal((await other('GET', `/api/web/me/photos/${tp}`)).statusCode, 404, 'посторонний не получает');
  assert.equal((await app.inject({ method: 'GET', url: `/api/web/me/photos/${tp}` })).statusCode, 401, 'без входа — нет');
  // положительный контроль: у обычного пользователя опубликованное фото по-прежнему публичное
  const myOther = (await other('GET', '/api/web/me/listings')).json().items.find((x: any) => Number(x.id) === r);
  assert.equal(myOther.photo_url, `/api/photos/${rp}`); assert.equal(myOther.public_url, `/car/?id=${r}`);
});

test('T7: кнопки «Открыть на сайте» (такси) и «Открыть» (спецтехника) не ведут тестового владельца на страницу 404', async () => {
  const call = await webLogin(2002);
  const t = await createCarListing(tester, car()); const sp = (await createSpecialListing(tester, crane(), { photoFileIds: ['f1'] })).id;
  await approveListing(t, admin); await approveListing(sp, admin);
  assert.equal((await call('GET', '/api/web/me/listings')).json().items.find((x: any) => Number(x.id) === t).public_url, null, 'кнопка такси скрыта');
  const own = (await call('GET', '/api/web/me/special')).json().items.find((x: any) => Number(x.id) === sp);
  assert.equal(own.is_test, true, 'кабинет спецтехники знает, что объявление тестовое');
  const js = (await import('node:fs')).readFileSync(new URL('../site/assets/js/cabinet-special.js', import.meta.url), 'utf8');
  assert.match(js, /l\.status === 'active' && !l\.is_test \? h\('a'[^\n]*\/special\/\?id=/, 'кнопка «Открыть» скрыта для is_test');
  assert.equal((await app.inject({ method: 'GET', url: `/car/?id=${t}` })).statusCode, 404, 'публичная страница закрыта — поэтому кнопки быть не должно');
  // обычный владелец: кнопка по-прежнему есть
  const r = await createCarListing(real, car()); await approveListing(r, admin);
  assert.equal((await (await webLogin(2001))('GET', '/api/web/me/listings')).json().items.find((x: any) => Number(x.id) === r).public_url, `/car/?id=${r}`);
});
