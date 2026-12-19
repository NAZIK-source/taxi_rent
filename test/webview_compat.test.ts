import './env.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { pool } from '../src/db.js';
import { config } from '../src/config.js';
import { buildServer } from '../src/api/server.js';
import { PHOTO_MAX_INPUT_BYTES } from '../src/services/photoProcess.js';

const app = buildServer();
const ORIGIN = new URL(config.siteUrl).origin;
after(async () => { await app.close(); await pool.end(); });

test('W1: каждый JS сайта с X-Requested-With шлёт и X-TaxiRent-Client (WebView подменяет первый)', () => {
  const dir = 'site/assets/js';
  const withXrw = readdirSync(dir).filter((f) => f.endsWith('.js') && /X-Requested-With/.test(readFileSync(`${dir}/${f}`, 'utf8')));
  assert.ok(withXrw.length >= 5);
  for (const f of withXrw) assert.match(readFileSync(`${dir}/${f}`, 'utf8'), /'X-TaxiRent-Client': 'web'/, f);
});

test('W2: запросы приложения (XRW = имя пакета) проходят CSRF на загрузке фото, регистрации и жалобах; без клиентского заголовка — 403', async () => {
  const wv = { origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'x-requested-with': 'kz.taxirent.app', 'content-type': 'application/json' };
  for (const [method, url] of [['POST', '/api/web/me/staged-photos?draft=x'], ['POST', '/api/web/reports'], ['POST', '/api/web/me/blocks'], ['POST', '/api/web/me/delete-account'], ['POST', '/api/web/auth/email/start']] as const) {
    const photo = url.includes('staged-photos');
    const h = (x: Record<string, string>) => photo ? { ...x, 'content-type': 'image/jpeg' } : x;
    const bad = await app.inject({ method, url, headers: h(wv), payload: photo ? 'x' : '{}' });
    assert.equal(bad.statusCode, 403, `${url}: без X-TaxiRent-Client`);
    const ok = await app.inject({ method, url, headers: h({ ...wv, 'x-taxirent-client': 'web' }), payload: photo ? 'x' : '{}' });
    assert.notEqual(ok.statusCode, 403, `${url}: с X-TaxiRent-Client CSRF пройден (дальше — 401/422)`);
    const evil = await app.inject({ method, url, headers: h({ ...wv, origin: 'https://evil.example', 'x-taxirent-client': 'web' }), payload: photo ? 'x' : '{}' });
    assert.equal(evil.statusCode, 403, `${url}: чужой Origin`);
  }
});

test('W3: пример nginx для загрузки фото пропускает максимальное фото (10 МБ + заголовки) и это единственное, что нужно включить', () => {
  const t = readFileSync('deploy/work/nginx/staged-photos.location.example', 'utf8');
  const m = /client_max_body_size\s+(\d+)m;/.exec(t);
  assert.ok(m && Number(m[1]) * 1024 * 1024 >= PHOTO_MAX_INPUT_BYTES + 1024, 'лимит nginx меньше лимита приложения');
  assert.match(t, /location = \/api\/web\/me\/staged-photos/);
});
