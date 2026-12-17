import './env.js';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pool, q } from '../src/db.js';
import { buildServer, PUBLIC_PHOTO_CACHE, PRIVATE_PHOTO_CACHE } from '../src/api/server.js';
import { createCarListing, upsertTelegramUser } from '../src/services/listings.js';
import { approveListing, blockListing } from '../src/services/moderation.js';
import { car, makeAdmin, resetDb } from './helpers.js';

// Заглушка бота: getFile + подменённый fetch к Telegram. Реальная сеть не используется.
const fakeBot: any = { api: { getFile: async () => ({ file_path: 'photos/p.jpg' }) } };
const realFetch = globalThis.fetch;
const app = buildServer(fakeBot);
let admin: any, activeId: number, pendingId: number, pubPhoto: number, pendPhoto: number;

before(async () => {
  globalThis.fetch = (async () => new Response(Buffer.from([0xff, 0xd8, 0xff]), { headers: { 'content-type': 'image/jpeg', 'content-length': '3' } })) as any;
  await resetDb();
  admin = await makeAdmin();
  const owner = await upsertTelegramUser({ id: 930001, username: 'own' });
  activeId = await createCarListing(owner.id, car({ contactPhone: '+77010000001' }));
  await approveListing(activeId, admin.user.id);
  pendingId = await createCarListing(owner.id, car({ model: 'pend' }));
  pubPhoto = (await q('INSERT INTO photos (listing_id, tg_file_id, position) VALUES ($1,$2,0) RETURNING id', [activeId, 'A'])).at(0)!.id;
  pendPhoto = (await q('INSERT INTO photos (listing_id, tg_file_id, position) VALUES ($1,$2,0) RETURNING id', [pendingId, 'B'])).at(0)!.id;
});
after(async () => { globalThis.fetch = realFetch; await app.close(); await pool.end(); });

test('публичное фото: 200 и Cache-Control = 300 секунд (не сутки)', async () => {
  assert.equal(PUBLIC_PHOTO_CACHE, 'public, max-age=300');
  const r = await app.inject({ url: `/api/photos/${pubPhoto}` });
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers['cache-control'], 'public, max-age=300');
  assert.match(String(r.headers['content-type']), /^image\/jpeg/);
});

test('закрытое фото (админ-путь) отдаётся только с токеном и всегда private, no-store', async () => {
  assert.equal(PRIVATE_PHOTO_CACHE, 'private, no-store');
  assert.equal((await app.inject({ url: `/api/admin/photos/${pendPhoto}` })).statusCode, 401);
  const r = await app.inject({ url: `/api/admin/photos/${pendPhoto}`, headers: admin.headers });
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers['cache-control'], 'private, no-store');
  const r2 = await app.inject({ url: `/api/admin/photos/${pubPhoto}`, headers: admin.headers });
  assert.equal(r2.headers['cache-control'], 'private, no-store', 'даже опубликованное фото на админ-пути не кэшируется');
});

test('неопубликованное фото публично недоступно: 404 и без публичного Cache-Control', async () => {
  const r = await app.inject({ url: `/api/photos/${pendPhoto}` });
  assert.equal(r.statusCode, 404);
  assert.ok(!String(r.headers['cache-control'] ?? '').includes('public'));
});

test('после блокировки объявления публичное фото сразу отдаёт 404 (в кэше nginx/браузера остаётся не дольше 300 с)', async () => {
  assert.equal((await app.inject({ url: `/api/photos/${pubPhoto}` })).statusCode, 200);
  assert.equal(await blockListing(activeId, admin.user.id, 'тест'), true);
  const r = await app.inject({ url: `/api/photos/${pubPhoto}` });
  assert.equal(r.statusCode, 404);
  assert.ok(!String(r.headers['cache-control'] ?? '').includes('public'), '404 не должен кэшироваться как публичный');
});

test('конфиг nginx: кэш только у /api/photos/<id>, 5 минут, без stale и без игнорирования заголовков приложения', () => {
  const c = readFileSync(new URL('../deploy/work/nginx/taxirent.kz.conf', import.meta.url), 'utf8').replace(/#.*$/gm, '');
  const block = /location ~ \^\/api\/photos\/\(\?<photo_id>\[0-9\]\+\)\$ \{([\s\S]*?)\n    \}/.exec(c);
  assert.ok(block, 'нет location для публичных фото');
  const b = block![1];
  assert.match(b, /proxy_cache_valid 200 5m;/);
  assert.doesNotMatch(b, /proxy_cache_use_stale/, 'устаревшее фото после истечения срока отдаваться не должно');
  assert.doesNotMatch(b, /proxy_ignore_headers/, 'private/no-store/Set-Cookie от приложения должны запрещать кэш');
  assert.doesNotMatch(b, /proxy_hide_header/);
  assert.equal((c.match(/proxy_cache\s+taxirent_photos;/g) ?? []).length, 1, 'кэш включён ровно в одном месте');
  assert.doesNotMatch(c.replace(block![0], ''), /proxy_cache\b/, 'остальные location (в т.ч. /api/admin/) не кэшируются');
});
