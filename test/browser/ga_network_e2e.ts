// Проверка РЕАЛЬНОГО gtag.js (нужен выход к googletagmanager.com): страница отдаётся под https://taxirent.kz из локального сервера, hit'ы на google-analytics.com перехватываются и в боевой GA НЕ уходят.
// Проверяет: до согласия запросов нет; после — один page_view на загрузку, адрес без query/токенов/телефонов, referrer пуст, реклама отказана, отзыв согласия. НЕ входит в npm test. Запуск как у остальных браузерных проверок.
// Браузерная проверка аналитики GA4: согласие, отказ, события, отсутствие персональных данных, дедупликация. Скрипт Google подменён локальной заглушкой. Только тестовая БД (*_test).
// Запуск:  PLAYWRIGHT_CORE=/путь/к/playwright-core CHROME=/usr/bin/google-chrome NODE_ENV=test npx tsx test/browser/ga_e2e.ts
import '/home/claude/renthub/test/env.js';

import http from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pool, q } from '/home/claude/renthub/test/../src/db.js';
import { buildServer } from '/home/claude/renthub/test/../src/api/server.js';
import { createCarListing, upsertTelegramUser } from '/home/claude/renthub/test/../src/services/listings.js';
import { approveListing } from '/home/claude/renthub/test/../src/services/moderation.js';
import { car, makeAdmin, resetDb } from '/home/claude/renthub/test/helpers.js';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const SITE = path.resolve(new URL('/home/claude/renthub/test/../site', import.meta.url).pathname);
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
  const rented0 = null; const rented = await mk({ model: 'rented', contactPhone: '+77019990011' }); await q(`UPDATE listings SET status='rented' WHERE id=$1`, [rented]);
  const pend = await mk({ model: 'pending', contactPhone: '+77019990011' }, false);
  const api = buildServer(); await api.listen({ port: 0, host: '127.0.0.1' });
  const apiPort = (api.server.address() as any).port;
  const web = http.createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    if (u.pathname.startsWith('/api/') || u.pathname === '/sitemap.xml') {
      const pr = http.request({ host: '127.0.0.1', port: apiPort, path: req.url, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${apiPort}` } }, (r) => { res.writeHead(r.statusCode!, r.headers); r.pipe(res); });
      pr.on('error', () => { res.writeHead(502); res.end('{}'); }); req.pipe(pr); return;
    }
    if (false) { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end('window.__gaStub=1;'); }
    let f = path.join(SITE, u.pathname); if (!f.startsWith(SITE)) { res.writeHead(403); return res.end(); }
    if (existsSync(f) && statSync(f).isDirectory()) f = path.join(f, 'index.html');
    if (!existsSync(f)) { res.writeHead(404); return res.end('nf'); }
    const ext = path.extname(f); res.writeHead(200, { 'content-type': ext === '.js' ? 'text/javascript' : ext === '.css' ? 'text/css' : ext === '.html' ? 'text/html; charset=utf-8' : 'application/octet-stream' });
    res.end(readFileSync(f));
  });
  await new Promise<void>((r) => web.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(web.address() as any).port}`;


  const proxyEnv = process.env.HTTPS_PROXY || process.env.https_proxy;
  const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox'], ...(proxyEnv ? { proxy: { server: proxyEnv } } : {}) });
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await ctx.newPage();
  await page.addInitScript("Object.defineProperty(Navigator.prototype,'webdriver',{get:function(){return false}})");
  const ext: { phase: string; url: string }[] = []; let phase = 'A';
  const collects: { phase: string; q: URLSearchParams; seq: number }[] = []; let seq = 0;
  await page.route('**/*', async (r: any) => {
    const u = new URL(r.request().url());
    if (u.hostname === 'taxirent.kz') {
      const lp = u.pathname + u.search; const b = await new Promise<{ s: number; h: any; b: Buffer }>((res) => http.get(base + lp, (x) => { const c: Buffer[] = []; x.on('data', (d) => c.push(d)); x.on('end', () => res({ s: x.statusCode!, h: x.headers, b: Buffer.concat(c) })); }));
      return r.fulfill({ status: b.s, headers: { 'content-type': String(b.h['content-type'] || 'text/plain') }, body: b.b });
    }
    ext.push({ phase, url: u.origin + u.pathname });
    if (/\/collect$/.test(u.pathname) || /google-analytics\.com|analytics\.google\.com|doubleclick/.test(u.hostname)) {
      const post = r.request().postData() || ''; const lines = post.split('\n').filter(Boolean);
      if (!lines.length) collects.push({ phase, q: u.searchParams, seq: seq++ }); else for (const ln of lines) { const m = new URLSearchParams(u.searchParams); for (const [k, v] of new URLSearchParams(ln)) m.set(k, v); collects.push({ phase, q: m, seq: seq++ }); }
      return r.fulfill({ status: 204, body: '' });
    }
    if (u.hostname === 'www.googletagmanager.com') return r.continue();
    return r.abort();
  });
  const L = (...a: any[]) => console.log(...a);
  const cookies = async () => (await ctx.cookies()).map((c: any) => c.name).filter((n: string) => /^_ga/.test(n));
  const evs = (ph: string) => collects.filter((c) => c.phase === ph).map((c) => c.q.get('en'));
  const show = (ph: string) => { for (const c of collects.filter((x) => x.phase === ph)) L('    ', ph, c.q.get('en'), 'dl=' + c.q.get('dl'), 'dt=' + (c.q.get('dt') || '').slice(0, 28), 'ep=' + [...c.q.entries()].filter(([k]) => /^ep/.test(k)).map(([k, v]) => k + ':' + v).join(';'), '_et=' + c.q.get('_et'), '_s=' + c.q.get('_s')); };
  // A
  await page.goto('https://taxirent.kz/'); await sleep(2500);
  ok('A: баннер виден', await page.isVisible('#cc-banner'));
  await page.goto('https://taxirent.kz/cars/'); await sleep(1500);
  ok('A: до согласия нет запросов к Google и cookie', ext.length === 0 && (await cookies()).length === 0, JSON.stringify(ext));
  // B
  phase = 'B'; await page.goto('https://taxirent.kz/'); await sleep(800);
  await page.click('#cc-banner button:has-text("Принять")'); await sleep(4000);
  ok('B: gtag.js загружен, ровно один page_view', ext.some((e) => e.phase === 'B' && /googletagmanager/.test(e.url)) && evs('B').filter((e) => e === 'page_view').length === 1, evs('B').join(','));
  // C1: каталог с «грязным» адресом
  phase = 'C1'; await page.goto('https://taxirent.kz/cars/?q=camry&city=almaty&token=SECRET123&email=a@b.kz&phone=87001234567&utm_source=x'); await sleep(3500); show('C1');
  ok('C1: каталог — ровно один page_view', evs('C1').filter((e) => e === 'page_view').length === 1, evs('C1').join(','));
  // C2: карточка
  phase = 'C2'; await page.goto(`https://taxirent.kz/car/?id=${act}&utm_source=x&phone=87001234567&token=SECRET123`); await sleep(3500);
  await page.route('https://wa.me/**', (r: any) => r.fulfill({ status: 200, body: 'x' }));
  const wa = page.locator('a:has-text("WhatsApp"), button:has-text("WhatsApp")').first(); if (await wa.count()) { await wa.click().catch(() => {}); await sleep(2500); } show('C2');
  ok('C2: карточка — ровно один page_view', evs('C2').filter((e) => e === 'page_view').length === 1, evs('C2').join(','));
  ok('C2: view_item один раз, contact_click один раз', evs('C2').filter((e) => e === 'view_item').length === 1 && evs('C2').filter((e) => e === 'contact_click').length === 1, evs('C2').join(','));
  const all = collects.filter((c) => c.phase.startsWith('C') || c.phase === 'B');
  const dump = all.map((c) => c.q.toString()).join('\n');
  ok('нет token/email/телефонов/utm в запросах', !/SECRET123|a%40b|a@b\.kz|87001234567|7019990011|utm_source/i.test(dump), '');
  ok('dl без query (кроме ?id=)', all.every((c) => { const d = c.q.get('dl') || ''; return !d.includes('?') || /\/car\/\?id=\d+$/.test(d); }), all.map((c) => c.q.get('dl')).join(' | '));
  ok('referrer пуст', all.every((c) => !c.q.get('dr')), '');
  ok('реклама отказана (gcs=G101)', all.every((c) => c.q.get('gcs') === 'G101'), [...new Set(all.map((c) => c.q.get('gcs')))].join(','));
  const hosts = [...new Set(ext.map((e) => new URL(e.url).hostname))]; L('   внешние хосты:', hosts.join(', '));
  ok('нет рекламных хостов', !hosts.some((h) => /doubleclick|googleadservices|googlesyndication|facebook|yandex/.test(h)), hosts.join(','));
  // D
  phase = 'D0'; await page.goto('https://taxirent.kz/privacy/'); await sleep(2500);
  const rev = page.locator('#analytics-settings button:has-text("Отклонить"), #analytics-settings button:has-text("Отозвать"), #analytics-settings button:has-text("Отключить")').first();
  phase = 'D'; if (await rev.count()) await rev.click(); await sleep(1500);
  await page.goto('https://taxirent.kz/cars/'); await sleep(2500); await page.goto(`https://taxirent.kz/car/?id=${act}`); await sleep(2500);
  ok('D: после отзыва запросов к Google нет, cookie удалены', ext.filter((e) => e.phase === 'D').length === 0 && (await cookies()).length === 0, JSON.stringify(ext.filter((e) => e.phase === 'D')) + (await cookies()).join(','));
  L(`\nИтого: ok=${pass} fail=${fail}`);
  await browser.close(); await api.close(); web.close(); await pool.end(); process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
