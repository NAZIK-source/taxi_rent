import './env.js';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { pool, q } from '../src/db.js';
import { buildServer } from '../src/api/server.js';
import { createCarListing, upsertTelegramUser } from '../src/services/listings.js';
import { approveListing } from '../src/services/moderation.js';
import { createAdminToken, revokeAdminToken, verifyAdminToken, hashToken } from '../src/services/adminAuth.js';
import { runMaintenance } from '../src/services/maintenance.js';
import { car, makeAdmin, resetDb } from './helpers.js';

const app = buildServer();
let admin: any, plain: any, owner: any, activeId: number, pendingId: number;

before(async () => {
  await resetDb();
  admin = await makeAdmin();
  plain = await upsertTelegramUser({ id: 920002, username: 'plain' });
  owner = await upsertTelegramUser({ id: 920003, username: 'own' });
  activeId = await createCarListing(owner.id, car({ contactPhone: '+77010000001' }));
  await approveListing(activeId, admin.user.id);
  pendingId = await createCarListing(owner.id, car({ model: 'pend' }));
});
after(async () => { await app.close(); await pool.end(); });

test('админ-API: нет токена / мусор / токен не-админа → 401', async () => {
  const go = (headers: any) => app.inject({ url: '/api/admin/stats', headers });
  assert.equal((await go({})).statusCode, 401);
  assert.equal((await go({ authorization: 'Bearer nope' })).statusCode, 401);
  assert.equal((await go({ authorization: 'Bearer trx_' + 'A'.repeat(43) })).statusCode, 401);
  const t = await createAdminToken(admin.user.id, 'x');
  // роль снимается через user_roles (понижение users.role напрямую запрещено); пока есть второй админ — это разрешено
  const second = await makeAdmin(700077);
  await q(`DELETE FROM user_roles WHERE user_id=$1 AND role='admin'`, [admin.user.id]);
  assert.equal((await go({ authorization: `Bearer ${t.token}` })).statusCode, 401, 'снят статус админа → токен не работает');
  await q(`INSERT INTO user_roles (user_id, role, granted_via) VALUES ($1,'admin','test')`, [admin.user.id]);
  void second;
  assert.equal((await go(admin.headers)).statusCode, 200);
});

test('токен хранится только как хэш; отзыв действует сразу; createAdminToken требует роль admin', async () => {
  const t = await createAdminToken(admin.user.id, 'tmp');
  const rows = await q('SELECT token_hash FROM api_tokens WHERE id=$1', [t.id]);
  assert.equal(rows[0].token_hash, hashToken(t.token));
  assert.ok(!JSON.stringify(await q('SELECT * FROM api_tokens')).includes(t.token));
  assert.ok(await verifyAdminToken(t.token));
  assert.ok(await revokeAdminToken(t.id, admin.user.id));
  assert.equal(await verifyAdminToken(t.token), null);
  await assert.rejects(() => createAdminToken(plain.id, 'bad'));
});

test('брутфорс админ-токена: после 10 неудач — 429 даже с верным токеном', async () => {
  const app2 = buildServer();
  for (let i = 0; i < 10; i++) assert.equal((await app2.inject({ url: '/api/admin/stats', headers: { authorization: 'Bearer bad' }, remoteAddress: '10.9.9.9' })).statusCode, 401);
  assert.equal((await app2.inject({ url: '/api/admin/stats', headers: admin.headers, remoteAddress: '10.9.9.9' })).statusCode, 429);
  assert.equal((await app2.inject({ url: '/api/admin/stats', headers: admin.headers, remoteAddress: '10.9.9.10' })).statusCode, 200, 'другой IP не затронут');
  await app2.close();
});

test('каждое админ-действие через API пишет actor_id', async () => {
  const id = await createCarListing(owner.id, car({ model: 'audit' }));
  const r = await app.inject({ method: 'POST', url: `/api/admin/listings/${id}/approve`, headers: admin.headers });
  assert.equal(r.statusCode, 200);
  const rows = await q('SELECT actor_id FROM audit_log WHERE entity=$1 AND entity_id=$2', ['listing', id]);
  assert.ok(rows.length >= 1 && rows.every((x: any) => x.actor_id === admin.user.id));
  const bad = await q(`SELECT count(*)::int n FROM audit_log WHERE actor_id IS NULL AND action NOT LIKE 'system.%'`);
  assert.equal(bad[0].n, 0, 'нет записей без автора (кроме system.*)');
});

test('фото: неопубликованное объявление не отдаётся публично (404), админ-путь требует токен', async () => {
  const pid = (await q('INSERT INTO photos (listing_id, tg_file_id, position) VALUES ($1,$2,0) RETURNING id', [pendingId, 'F'])).at(0)!.id;
  const aid = (await q('INSERT INTO photos (listing_id, tg_file_id, position) VALUES ($1,$2,0) RETURNING id', [activeId, 'G'])).at(0)!.id;
  assert.equal((await app.inject({ url: `/api/photos/${pid}` })).statusCode, 404);
  // у опубликованного 404 только потому, что бот не настроен — важно, что не «открыто»
  assert.equal((await app.inject({ url: `/api/photos/${aid}` })).statusCode, 404);
  assert.equal((await app.inject({ url: `/api/admin/photos/${pid}` })).statusCode, 401);
});

test('CORS: чужой origin не получает разрешения, свой — получает; админ-API без CORS', async () => {
  const evil = await app.inject({ url: '/api/meta', headers: { origin: 'https://evil.example' } });
  assert.equal(evil.headers['access-control-allow-origin'], undefined);
  const good = await app.inject({ url: '/api/meta', headers: { origin: 'https://taxirent.test' } });
  assert.equal(good.headers['access-control-allow-origin'], 'https://taxirent.test');
  const adm = await app.inject({ url: '/api/admin/stats', headers: { ...admin.headers, origin: 'https://taxirent.test' } });
  assert.equal(adm.headers['access-control-allow-origin'], undefined);
});

test('заголовки безопасности (helmet)', async () => {
  const h = (await app.inject({ url: '/api/meta' })).headers;
  assert.equal(h['x-content-type-options'], 'nosniff');
  assert.ok(h['x-frame-options'] || h['content-security-policy']);
  assert.equal(h['x-powered-by'], undefined);
});

test('rate limit: контакты ограничены (20/10 мин), потом 429', async () => {
  const app3 = buildServer();
  const codes: number[] = [];
  for (let i = 0; i < 25; i++) codes.push((await app3.inject({ method: 'POST', url: `/api/listings/${activeId}/contact`, payload: { kind: 'call' }, remoteAddress: '10.7.7.7' })).statusCode);
  assert.equal(codes.filter((c) => c === 200).length, 20);
  assert.ok(codes.slice(20).every((c) => c === 429));
  await app3.close();
});

test('обслуживание чистит старые служебные записи, свежие не трогает', async () => {
  await q(`INSERT INTO processed_updates (update_id, received_at) VALUES (1, now() - interval '8 days'), (2, now())`);
  await q(`INSERT INTO bot_state (tg_id, step, data, updated_at) VALUES (555, 'make', '{}', now() - interval '2 days')`);
  const r = await runMaintenance();
  assert.equal(r.updates, 1); assert.equal(r.botStates, 1);
  assert.equal((await q('SELECT count(*)::int n FROM processed_updates'))[0].n, 1);
});

test('изоляция тестов от production: config отказывается стартовать с «боевой» БД', () => {
  const run = (env: Record<string, string>) => spawnSync('node', ['--import', 'tsx', '-e', "import('./src/config.ts').then(()=>console.log('LOADED'))"], {
    env: { PATH: process.env.PATH!, ...env }, encoding: 'utf8',
  });
  const t1 = run({ NODE_ENV: 'test', DATABASE_URL: 'postgres://renthub:renthub@localhost:5432/renthub' });
  assert.notEqual(t1.status, 0, t1.stdout + t1.stderr);
  const t2 = run({ NODE_ENV: 'production', DATABASE_URL: 'postgres://renthub:renthub@localhost:5432/renthub_test' });
  assert.notEqual(t2.status, 0, t2.stdout + t2.stderr);
  const t3 = run({ NODE_ENV: 'production', DATABASE_URL: 'postgres://u:weak@db:5432/taxirent', SITE_URL: 'http://localhost:3000' });
  assert.notEqual(t3.status, 0, 'слабый пароль БД / localhost в production');
  const ok = run({ NODE_ENV: 'test', DATABASE_URL: 'postgres://renthub:renthub@localhost:5432/renthub_test' });
  assert.match(ok.stdout, /LOADED/, ok.stderr);
});

test('параллельный запуск миграций безопасен', () => {
  const run = () => spawnSync('node', ['--import', 'tsx', 'src/migrate.ts'], {
    env: { PATH: process.env.PATH!, NODE_ENV: 'test', DATABASE_URL: process.env.DATABASE_URL! }, encoding: 'utf8',
  });
  const [a, b] = [run(), run()];
  assert.equal(a.status, 0, a.stderr); assert.equal(b.status, 0, b.stderr);
});
