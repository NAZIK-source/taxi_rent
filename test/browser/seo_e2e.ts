// Браузерная проверка SEO в настоящем Chrome: sitemap, canonical, JSON-LD, noindex, иконки, содержимое карточки после JS-рендеринга. Только тестовая БД (*_test).
// Запуск:  PLAYWRIGHT_CORE=/путь/к/playwright-core CHROME=/usr/bin/google-chrome NODE_ENV=test npx tsx test/browser/seo_e2e.ts
import '../env.js';

import http from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pool, q } from '../../src/db.js';
import { buildServer } from '../../src/api/server.js';
import { createCarListing, upsertTelegramUser } from '../../src/services/listings.js';
import { approveListing } from '../../src/services/moderation.js';
import { car, makeAdmin, resetDb } from '../helpers.js';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const SITE = path.resolve(new URL('../../site', import.meta.url).pathname);
let pass = 0, fail = 0;
const ok = (name: string, cond: boolean, extra = '') => { cond ? pass++ : fail++; console.log(`  [${cond ? 'ok' : 'FAIL'}] ${name}${cond ? '' : ' ' + extra}`); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  await resetDb();
  const admin = await makeAdmin();
  const owner = await upsertTelegramUser({ id: 960101, username: 'own_seo' });
  const mk = async (over: any, approve = true) => { const id = await createCarListing(owner.id, car({ ...over })); if (approve) await approveListing(id, admin.user.id); return id; };
  const act = await mk({ model: 'camry', description: 'Чистая Toyota Camry для такси, газ, свежее ТО.', contactPhone: '+77019990011' });
  await q(`INSERT INTO photos (listing_id, tg_file_id, position) VALUES ($1,'F',0)`, [act]);
  const rented = await mk({ model: 'rented', contactPhone: '+77019990011' }); await q(`UPDATE listings SET status='rented' WHERE id=$1`, [rented]);
  const pend = await mk({ model: 'pending', contactPhone: '+77019990011' }, false);
  const api = buildServer(); await api.listen({ port: 0, host: '127.0.0.1' });
  const apiPort = (api.server.address() as any).port;
  const web = http.createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    if (u.pathname.startsWith('/api/') || u.pathname === '/sitemap.xml') {
      const pr = http.request({ host: '127.0.0.1', port: apiPort, path: req.url, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${apiPort}` } }, (r) => { res.writeHead(r.statusCode!, r.headers); r.pipe(res); });
      pr.on('error', () => { res.writeHead(502); res.end('{}'); }); req.pipe(pr); return;
    }
    let f = path.join(SITE, u.pathname); if (!f.startsWith(SITE)) { res.writeHead(403); return res.end(); }
    if (existsSync(f) && statSync(f).isDirectory()) f = path.join(f, 'index.html');
    if (!existsSync(f)) { res.writeHead(404); return res.end('nf'); }
    const ext = path.extname(f); res.writeHead(200, { 'content-type': ext === '.js' ? 'text/javascript' : ext === '.css' ? 'text/css' : ext === '.html' ? 'text/html; charset=utf-8' : 'application/octet-stream' });
    res.end(readFileSync(f));
  });
  await new Promise<void>((r) => web.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(web.address() as any).port}`;

  const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox'] });
  const ctx = await browser.newContext(); const page = await ctx.newPage(); const errs: string[] = [];
  page.on('pageerror', (e: any) => errs.push(String(e)));
  const head = (sel: string, attr: string) => page.evaluate(([s, a]: string[]) => document.head.querySelector(s)?.getAttribute(a) ?? null, [sel, attr]);
  const ld = () => page.evaluate(() => [...document.head.querySelectorAll('script[type="application/ld+json"]')].map((n) => JSON.parse(n.textContent || 'null')));

  console.log('== sitemap.xml');
  const sm = await (await ctx.request.get(base + '/sitemap.xml')).text();
  ok('sitemap: XML, активное объявление и страницы', sm.startsWith('<?xml') && sm.includes(`/car/?id=${act}<`) && sm.includes('/cars/<'));
  ok('sitemap: сданное и непроверенное не попали', !sm.includes(`id=${rented}<`) && !sm.includes(`id=${pend}<`));

  console.log('== карточка (JS-рендеринг)');
  await page.goto(`${base}/car/?id=${act}`); await page.waitForSelector('h1');
  await sleep(300);
  const canon = await head('link[rel=canonical]', 'href');
  ok('canonical = адрес карточки', canon === `${base}/car/?id=${act}`, String(canon));
  ok('og:url, og:title, description заполнены', (await head('meta[property="og:url"]', 'content')) === canon && /camry/i.test(String(await head('meta[property="og:title"]', 'content'))) && /Camry/.test(String(await head('meta[name=description]', 'content'))));
  ok('og:image — фото объявления', /\/api\/photos\/\d+$/.test(String(await head('meta[property="og:image"]', 'content'))));
  const j = (await ld()).find((x: any) => x && x['@type'] === 'Product');
  ok('JSON-LD Product: name, offers (KZT, цена, InStock)', !!j && /camry/i.test(j.name) && j.offers.priceCurrency === 'KZT' && Number(j.offers.price) > 0 && /InStock/.test(j.offers.availability), JSON.stringify(j));
  ok('карточка индексируема (нет noindex)', (await head('meta[name=robots]', 'content')) === null);
  const txt = await page.evaluate(() => document.body.innerText);
  ok('после рендеринга в тексте есть марка, цена и описание', /toyota/i.test(txt) && /camry/i.test(txt) && /25\s?000/.test(txt) && txt.includes('свежее ТО'), txt.slice(0, 200));
  ok('h1 и title с названием', /camry/i.test(await page.textContent('h1')) && /camry/i.test(await page.title()));
  const rawHtml = await (await ctx.request.get(`${base}/car/?id=${act}`)).text();
  ok('(ограничение) без JS в сыром HTML нет данных объявления', !/Camry/.test(rawHtml));

  console.log('== не для индекса');
  await page.goto(`${base}/car/?id=${rented}`); await page.waitForSelector('h1'); await sleep(200);
  ok('сданное: noindex', /noindex/.test(String(await head('meta[name=robots]', 'content'))));
  await page.goto(`${base}/car/?id=999999`); await sleep(800);
  ok('несуществующее: noindex', /noindex/.test(String(await head('meta[name=robots]', 'content'))));
  for (const p of ['/account/', '/place/']) { await page.goto(base + p); ok(`${p}: noindex, nofollow`, (await head('meta[name=robots]', 'content')) === 'noindex, nofollow'); }

  console.log('== публичные страницы и иконки');
  for (const p of ['/', '/cars/', '/privacy/', '/terms/', '/delete-account/']) {
    await page.goto(base + p); await sleep(200);
    ok(`${p}: canonical`, (await head('link[rel=canonical]', 'href')) === `https://taxirent.kz${p}`);
    ok(`${p}: нет noindex`, (await head('meta[name=robots]', 'content')) === null);
  }
  await page.goto(base + '/'); const l0 = (await ld())[0];
  ok('главная: JSON-LD Organization и WebSite', !!l0 && JSON.stringify(l0).includes('Organization') && JSON.stringify(l0).includes('WebSite'));
  for (const p of ['/', '/cars/', '/car/', '/place/', '/account/', '/privacy/', '/terms/', '/delete-account/']) {
    await page.goto(base + p);
    const links = await page.evaluate(() => [...document.head.querySelectorAll('link[rel~=icon],link[rel=apple-touch-icon]')].map((n: any) => n.getAttribute('href')));
    ok(`${p}: иконки подключены (svg, ico, 48/96/192, apple)`, ['/favicon.svg', '/favicon.ico', '/favicon-48.png', '/favicon-96.png', '/favicon-192.png', '/apple-touch-icon.png'].every((x) => links.includes(x)), links.join());
  }
  for (const [f, type, size] of [['favicon.svg', /svg/, 0], ['favicon.ico', /icon|octet/, 0], ['favicon-48.png', /png/, 48], ['favicon-96.png', /png/, 96], ['favicon-192.png', /png/, 192], ['apple-touch-icon.png', /png/, 180]] as const) {
    const r = await ctx.request.get(`${base}/${f}`); ok(`/${f}: 200`, r.status() === 200 && (await r.body()).length > 100);
    if (size) { const b = await r.body(); ok(`/${f}: ${size}×${size}`, b.readUInt32BE(16) === size && b.readUInt32BE(20) === size); }
  }
  ok('без ошибок JS на страницах', errs.length === 0, errs.join('|'));

  await browser.close(); web.close(); await api.close(); await pool.end();
  console.log(`Итого: ok=${pass}, ошибок=${fail}`); process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
