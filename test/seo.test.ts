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

test('S4: /car/?id=N — серверные title/description/canonical/OG/Twitter/JSON-LD; уникальны; 404 для несуществующих, снятых, скрытых; rented — 200 noindex', async () => {
  const get = (id: string) => app.inject({ method: 'GET', url: `/car/?id=${id}` });
  const a = await get(String(ids.active)); const b = await get(String(ids.active2));
  assert.equal(a.statusCode, 200); assert.match(String(a.headers['content-type']), /text\/html/);
  const base = new URL(config.siteUrl).origin;
  for (const r of [a, b]) { const c = String(r.headers['content-security-policy']); assert.match(c, /script-src 'self' https:\/\/www\.googletagmanager\.com(;|$)/); assert.match(c, /connect-src [^;]*https:\/\/\*\.google-analytics\.com/); assert.doesNotMatch(c, /unsafe-inline[^;]*;?.*script-src|script-src[^;]*unsafe-(inline|eval)|doubleclick/); assert.match(c, /object-src 'none'/); }
  assert.ok((await get('999999999')).headers['content-security-policy'], 'helmet остаётся включённым и на 404');
  assert.ok(a.body.includes(`<link rel="canonical" href="${base}/car/?id=${ids.active}">`)); assert.ok(a.body.includes(`property="og:url" content="${base}/car/?id=${ids.active}"`));
  for (const re of [/<title>[^<]+— аренда под такси[^<]*<\/title>/, /name="description" content="[^"]{20,}"/, /property="og:title"/, /property="og:image" content="[^"]+"/, /name="twitter:card" content="summary_large_image"/, /name="twitter:title"/, /og:site_name/]) assert.match(a.body, re);
  assert.equal((a.body.match(/<title>/g) || []).length, 1); assert.equal((a.body.match(/rel="canonical"/g) || []).length, 1); assert.equal((a.body.match(/property="og:title"/g) || []).length, 1);
  assert.ok(!/name="robots"/.test(a.body), 'активная карточка индексируема');
  const ld = JSON.parse(/<script type="application\/ld\+json">([^<]+)<\/script>/.exec(a.body)![1]); assert.equal(ld['@type'], 'Product'); assert.equal(ld.url, `${base}/car/?id=${ids.active}`);
  assert.notEqual(/<title>[^<]*<\/title>/.exec(a.body)![0], /<title>[^<]*<\/title>/.exec(b.body)![0].replace(/active2/, 'active'), 'title различается по объявлениям');
  assert.ok(a.body.includes('<div id="view">') && a.body.includes('/assets/js/car.js'), 'интерфейс прежний');
  for (const bad of ['999999', 'abc', '', '0', '-1', '1;DROP', String(ids.pending), String(ids.rejected), String(ids.blocked)]) {
    const r = await get(bad); assert.equal(r.statusCode, 404, `id=${bad}`); assert.match(r.body, /name="robots" content="noindex/); assert.ok(!/rel="canonical"/.test(r.body));
  }
  const rt = await get(String(ids.rented)); assert.equal(rt.statusCode, 200); assert.match(rt.body, /name="robots" content="noindex, follow"/); assert.match(rt.body, /schema.org\/OutOfStock/);
  const old = config.seoExcludeListingIds; (config as any).seoExcludeListingIds = [ids.active2];
  try {
    assert.equal((await get(String(ids.active2))).statusCode, 404, 'скрытое тестовое объявление — 404');
    assert.equal((await app.inject({ method: 'GET', url: `/api/listings/${ids.active2}` })).statusCode, 404);
    const list = (await app.inject({ method: 'GET', url: '/api/listings' })).json();
    assert.ok(!list.items.some((x: any) => x.id === ids.active2) && list.items.some((x: any) => x.id === ids.active), 'каталог без тестового, с реальным');
    assert.ok(!(await app.inject({ method: 'GET', url: '/sitemap.xml' })).body.includes(`id=${ids.active2}<`));
  } finally { (config as any).seoExcludeListingIds = old; }
  assert.equal((await get(String(ids.active2))).statusCode, 200, 'после снятия исключения — снова доступно');
});

test('S5: manifest, иконки, og:image, twitter и ссылки на manifest на публичных страницах; nginx проксирует /car/ с запасным статическим файлом; Dockerfile копирует шаблон', () => {
  const m = JSON.parse(readFileSync('site/manifest.webmanifest', 'utf8')); assert.equal(m.name, 'TaxiRent'); assert.ok(m.icons.length >= 2);
  for (const i of m.icons) assert.ok(readFileSync('site' + i.src).length > 1000, i.src);
  for (const f of ['index.html', 'cars/index.html', 'car/index.html', 'privacy/index.html', 'terms/index.html', 'delete-account/index.html']) {
    const h = readFileSync('site/' + f, 'utf8');
    for (const k of ['rel="manifest"', 'property="og:image"', 'og:site_name', 'name="twitter:card"', 'name="twitter:image"']) assert.ok(h.includes(k), `${f}: ${k}`);
    assert.ok(h.includes('href="/favicon.ico"') && h.includes('apple-touch-icon'), `${f}: favicon`);
  }
  for (const f of ['index.html', 'cars/index.html', 'privacy/index.html']) assert.ok(/og:image" content="https:\/\/taxirent\.kz\/assets\/img\/og-default\.jpg"/.test(readFileSync('site/' + f, 'utf8')));
  assert.ok(readFileSync('site/assets/img/og-default.jpg').length > 5000);
  { const n2 = readFileSync('deploy/work/nginx/taxirent.kz.conf', 'utf8');
    assert.match(n2, /location = \/car\/ \{[\s\S]*?proxy_intercept_errors on;[\s\S]*?error_page 502 503 504 = @car_down;/); assert.match(n2, /location = \/car\/index\.html \{ return 301 \/car\/\$is_args\$args; \}/);
    const csp = readFileSync('src/api/server.ts', 'utf8'); assert.match(csp, /CAR_PAGE_CSP/); assert.ok(!/doubleclick|googleadservices|unsafe-eval/.test(csp.slice(csp.indexOf('CAR_PAGE_CSP'), csp.indexOf('CAR_PAGE_CSP') + 1200))); }
  const ng = readFileSync('deploy/work/nginx/taxirent.kz.conf', 'utf8'); assert.match(ng, /location = \/car\/ \{[\s\S]*?proxy_pass http:\/\/127\.0\.0\.1:3200;[\s\S]*?error_page 502 503 504 = @car_down/); assert.match(ng, /location @car_down \{[\s\S]*?Retry-After "120"[\s\S]*?X-Robots-Tag "noindex"[\s\S]*?return 503 /); assert.doesNotMatch(ng, /car_static|rewrite \^ \/car\/index\.html/); assert.match(ng, /location = \/api\/web\/me\/staged-photos \{[\s\S]*?client_max_body_size 11m;[\s\S]*?\}\s*location \/api\/ \{[\s\S]*?client_max_body_size 64k;/); assert.match(ng, /location = \/manifest\.webmanifest \{[\s\S]*?application\/manifest\+json/);
  assert.match(readFileSync('Dockerfile', 'utf8'), /COPY site\/car\/index\.html \.\/site-templates\/car\.html/); assert.match(readFileSync('.dockerignore', 'utf8'), /!site\/car\/index\.html/);
  assert.ok(/ld\+json"\]'\)\) return/.test(readFileSync('site/assets/js/car.js', 'utf8')), 'клиент не дублирует JSON-LD');
});

test('S6: GA4 — ID, только после согласия, белый список событий, вызовы в нужных местах, без рекламы/Яндекса/innerHTML, политика обновлена', () => {
  const a = readFileSync('site/assets/js/analytics.js', 'utf8');
  assert.match(a, /G-CHHDME8CWG/); assert.doesNotMatch(a, /send_page_view: false|'event', 'page_view'/); assert.match(a, /gtag\('set', \{ page_location: safeLocation\(\), page_referrer: '', page_title: safeTitle\(\) \}\)/); assert.match(a, /allow_google_signals: false/); assert.match(a, /allow_ad_personalization_signals: false/); assert.match(a, /ad_storage: 'denied'/);
  // F1/F2 аудита: свободный текст не уходит; повторное согласие возобновляет сбор; другие вкладки синхронизируются
  assert.doesNotMatch(a, /item_name/); assert.doesNotMatch(readFileSync('site/assets/js/car.js', 'utf8'), /item_name/);
  assert.match(a, /const METHODS = \[/); assert.match(a, /function resume\(\)/); assert.match(a, /addEventListener\('storage'/); assert.match(a, /!active/);
  assert.match(readFileSync('site/assets/js/cars.js', 'utf8'), /confirmedSearch\(p\)/);
  assert.match(a, /consent\(\) !== 'granted'/); assert.match(a, /location\.hostname !== HOST \|\| navigator\.webdriver/); assert.match(a, /globalPrivacyControl/);
  assert.ok(!/innerHTML|insertAdjacentHTML|eval\(|yandex|mc\.yandex|doubleclick|googleadservices/i.test(a));
  for (const ev of ['page_view', 'login', 'sign_up', 'view_item', 'search', 'contact_click', 'listing_created', 'generate_lead']) assert.match(a, new RegExp(`\\b${ev}\\b`));
  const w = (f: string, re: RegExp) => assert.match(readFileSync('site/assets/js/' + f, 'utf8'), re, f);
  w('auth.js', /track\('login', \{ method: 'telegram' \}\)/); w('auth.js', /track\('login', \{ method: 'email' \}\)/); w('auth.js', /track\('sign_up'/);
  w('car.js', /track\('view_item'/); w('car.js', /track\('contact_click', \{ method: kind, item_id: id \}\)/); w('cars.js', /track\('search'/); w('place.js', /track\('listing_created'/); w('ui.js', /initAnalytics\(\)/);
  for (const f of ['index.html', 'cars/index.html', 'car/index.html', 'privacy/index.html']) assert.ok(!/googletagmanager|gtag\(|G-CHHDME8CWG/.test(readFileSync('site/' + f, 'utf8')), `${f}: счётчик подключается только из analytics.js после согласия`);
  const pr = readFileSync('site/privacy/index.html', 'utf8'); assert.match(pr, /id="analytics"/); assert.match(pr, /id="analytics-settings"/); assert.ok(!/Рекламных и аналитических сторонних cookie нет/.test(pr));
});
