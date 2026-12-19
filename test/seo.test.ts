import './env.js';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pool, q } from '../src/db.js';
import { config } from '../src/config.js';
import { buildServer } from '../src/api/server.js';
import { upsertTelegramUser, createCarListing } from '../src/services/listings.js';
import { car, resetDb } from './helpers.js';

const app = buildServer();
const ids: Record<string, number> = {};
before(async () => {
  await resetDb();
  const owner = await upsertTelegramUser({ id: 9_900_001, first_name: 'S' } as any);
  for (const st of ['active', 'active2', 'pending', 'rented', 'paused', 'rejected', 'blocked']) {
    ids[st] = await createCarListing(owner.id, car({ model: st, contactPhone: '+77010000001' }));
    await q(`UPDATE listings SET status=$2 WHERE id=$1`, [ids[st], st === 'active2' ? 'active' : st]);
  }
});
after(async () => { await app.close(); await pool.end(); });

test('S1: sitemap.xml — страницы + только активные объявления, нужный Content-Type, без исключённых id', async () => {
  const old = config.seoExcludeListingIds; (config as any).seoExcludeListingIds = [ids.active2];
  try {
    const r = await app.inject({ method: 'GET', url: '/sitemap.xml' });
    assert.equal(r.statusCode, 200); assert.match(String(r.headers['content-type']), /application\/xml/);
    const b = r.body; const base = new URL(config.siteUrl).origin;
    assert.ok(b.includes(`<loc>${base}/</loc>`) && b.includes(`<loc>${base}/cars/</loc>`) && b.includes(`<loc>${base}/privacy/</loc>`));
    assert.ok(b.includes(`${base}/car/?id=${ids.active}</loc>`), 'активное есть');
    for (const k of ['active2', 'pending', 'rented', 'paused', 'rejected', 'blocked']) assert.ok(!b.includes(`id=${ids[k]}<`), `${k} не должно быть`);
    assert.ok(!/\/account\/|\/place\/|\/api\//.test(b), 'служебные страницы не в sitemap');
    assert.ok(/<lastmod>\d{4}-\d\d-\d\dT/.test(b));
  } finally { (config as any).seoExcludeListingIds = old; }
});

test('S2: публичные страницы — canonical, og:url, без noindex; личные (account, place) — noindex', () => {
  for (const [f, path] of [['index', '/'], ['cars/index', '/cars/'], ['privacy/index', '/privacy/'], ['terms/index', '/terms/'], ['delete-account/index', '/delete-account/']] as const) {
    const h = readFileSync(`site/${f}.html`, 'utf8');
    assert.ok(h.includes(`<link rel="canonical" href="https://taxirent.kz${path}">`), `${f}: canonical`);
    assert.ok(h.includes(`property="og:url" content="https://taxirent.kz${path}"`), `${f}: og:url`);
    assert.ok(!/name="robots"[^>]*noindex/i.test(h), `${f}: нет noindex`);
    assert.match(h, /<title>[^<]{5,}<\/title>/); assert.match(h, /name="description" content="[^"]{20,}/);
  }
  for (const f of ['account/index', 'place/index']) assert.match(readFileSync(`site/${f}.html`, 'utf8'), /name="robots" content="noindex, nofollow"/);
  assert.ok(readFileSync('site/index.html', 'utf8').includes('"@type":"Organization"'));
});

test('S3: карточка объявления выставляет canonical/JSON-LD без innerHTML, не активное и 404 — noindex; indexing.sh on открывает sitemap и robots', () => {
  const js = readFileSync('site/assets/js/car.js', 'utf8');
  assert.match(js, /application\/ld\+json/); assert.ok(!/innerHTML|insertAdjacentHTML|eval\(/.test(js));
  assert.match(js, /status !== 'active'[^;]*noindex/); assert.match(js, /m\.content = 'noindex'/);
  const sh = readFileSync('deploy/work/indexing.sh', 'utf8');
  assert.match(sh, /Sitemap: https:\/\/taxirent\.kz\/sitemap\.xml/); assert.match(sh, /location = \/sitemap\.xml/); assert.match(sh, /Disallow: \/api\//);
});
