// Браузерная проверка аналитики GA4: согласие, отказ, события, отсутствие персональных данных, дедупликация. Скрипт Google подменён локальной заглушкой. Только тестовая БД (*_test).
// Запуск:  PLAYWRIGHT_CORE=/путь/к/playwright-core CHROME=/usr/bin/google-chrome NODE_ENV=test npx tsx test/browser/ga_e2e.ts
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
    if (u.pathname === '/__ga-stub.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end('window.__gaStub=1;'); }
    let f = path.join(SITE, u.pathname); if (!f.startsWith(SITE)) { res.writeHead(403); return res.end(); }
    if (existsSync(f) && statSync(f).isDirectory()) f = path.join(f, 'index.html');
    if (!existsSync(f)) { res.writeHead(404); return res.end('nf'); }
    const ext = path.extname(f); res.writeHead(200, { 'content-type': ext === '.js' ? 'text/javascript' : ext === '.css' ? 'text/css' : ext === '.html' ? 'text/html; charset=utf-8' : 'application/octet-stream' });
    res.end(readFileSync(f));
  });
  await new Promise<void>((r) => web.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(web.address() as any).port}`;

  const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox'] });
  const mkPage = async (opts: { hook?: boolean; wd?: boolean } = {}) => {
    const ctx = await browser.newContext(); const page = await ctx.newPage(); const errs: string[] = [];
    page.on('pageerror', (e: any) => errs.push(String(e)));
    const reqs: string[] = []; page.on('request', (r: any) => reqs.push(r.url()));
    await page.route(/^https?:\/\/(?!127\.0\.0\.1)/, (r: any) => r.abort());                         // внешние адреса (wa.me, t.me, Google) наружу не уходят
    const log: any[][] = [];
    if (opts.hook) {
      await page.exposeFunction('__gaLog', (x: string) => { log.push(JSON.parse(x)); });                  // журнал переживает переходы между страницами
      await page.addInitScript(() => {
        (window as any).__TR_ANALYTICS_TEST = { src: '/__ga-stub.js' };
        const dl: any[] = []; dl.push = function (...a: any[]) { (window as any).__gaLog(JSON.stringify(Array.from(a[0]))); return Array.prototype.push.apply(dl, a); }; (window as any).dataLayer = dl;
      });
    }
    return { ctx, page, errs, reqs, log };
  };
  const dl = async (page: any, t?: any) => t ? JSON.stringify(t.log) : page.evaluate(() => JSON.stringify(((window as any).dataLayer || []).map((a: any) => Array.from(a))));
  // page_view отправляет сам gtag при config (автоматически, с адресом из gtag('set', {page_location})); явного event page_view в коде нет — иначе был бы дубль
  const evOf = (t: any) => { const out: { name: string; p: any }[] = []; let loc = ''; for (const a of t.log as any[][]) { if (a[0] === 'set' && a[1] && typeof a[1] === 'object' && 'page_location' in a[1]) loc = a[1].page_location; else if (a[0] === 'config') out.push({ name: 'page_view', p: { page_location: loc } }); else if (a[0] === 'event') out.push({ name: a[1], p: a[2] }); } return out; };

  console.log('== вне боевого домена и без хука: аналитики нет (тестовый/dev-трафик не собирается)');
  { const t = await mkPage(); await t.page.goto(`${base}/cars/`); await sleep(500);
    ok('баннера нет, dataLayer пуст, скрипт не грузился', !(await t.page.$('#cc-banner')) && (await dl(t.page, t)) === '[]' && !t.reqs.some((u) => /ga-stub|googletagmanager/.test(u)));
    await t.ctx.close(); }

  console.log('== без согласия');
  { const t = await mkPage({ hook: true }); await t.page.goto(`${base}/cars/`); await t.page.waitForSelector('#cc-banner');
    ok('баннер показан, кнопки «Принять» и «Отклонить»', !!(await t.page.$('#cc-banner [data-consent=granted]')) && !!(await t.page.$('#cc-banner [data-consent=denied]')));
    ok('до решения скрипт не загружен и события не отправлены', (await dl(t.page, t)) === '[]' && !t.reqs.some((u) => /ga-stub|googletagmanager/.test(u)));
    await t.page.click('#cc-banner [data-consent=denied]'); await sleep(300);
    ok('отказ: баннер скрыт, ничего не загружено', !(await t.page.$('#cc-banner')) && (await dl(t.page, t)) === '[]' && !t.reqs.some((u) => /ga-stub/.test(u)));
    await t.page.reload(); await sleep(300);
    ok('после отказа баннер не возвращается, аналитика молчит', !(await t.page.$('#cc-banner')) && (await dl(t.page)) === '[]');
    await t.page.click('[data-cookie-settings]'); await t.page.waitForSelector('#cc-banner');
    ok('«Настройки аналитики» в подвале снова открывают выбор', true);
    ok('ошибок JS нет', t.errs.length === 0, t.errs.join('|'));
    await t.ctx.close(); }

  console.log('== согласие: события');
  const t = await mkPage({ hook: true }); const { page } = t;
  await page.goto(`${base}/cars/`); await page.waitForSelector('#cc-banner');
  await page.click('#cc-banner [data-consent=granted]'); await sleep(500);
  ok('согласие дано после загрузки: прежние действия не отправлены задним числом', evOf(t).filter((e) => e.name === 'search').length === 0);
  await page.goto(`${base}/cars/?make=Toyota&priceMax=30000&token=SECRET123`); await sleep(1200);
  let ev = evOf(t);
  const pv = ev.filter((e) => e.name === 'page_view');
  ok('согласие: скрипт (заглушка) загружен', t.reqs.some((u) => /ga-stub/.test(u)));
  ok('page_view: по одному на каждую загрузку каталога (2 загрузки — 2 события, без дублей)', pv.length === 2, JSON.stringify(pv));
  ok('адрес в page_view без параметров (нет token, priceMax)', pv.length > 1 && pv.every((x) => !/[?]|SECRET|priceMax/.test(x.p.page_location)), JSON.stringify(pv));
  const cfg = t.log.find((a: any[]) => a[0] === 'config');
  ok('config: без рекламных сигналов, page_view не отключён и не дублируется явным event', !!cfg && cfg[2].send_page_view !== false && !JSON.stringify(t.log).includes('"event","page_view"') && cfg[2].allow_google_signals === false && cfg[2].allow_ad_personalization_signals === false, JSON.stringify(cfg));
  const cons = t.log.filter((a: any[]) => a[0] === 'consent');
  ok('consent: реклама отключена по умолчанию', cons[0] && cons[0][2].ad_storage === 'denied' && cons[0][2].ad_user_data === 'denied' && cons[0][2].ad_personalization === 'denied');
  const se = ev.filter((e) => e.name === 'search');
  ok('search: один раз, только марка и город, без цен/токена', se.length === 1 && se[0].p.search_term === 'Toyota' && !JSON.stringify(se).match(/SECRET|30000/), JSON.stringify(se));

  await page.goto(`${base}/car/?id=${act}&utm=x`); await page.waitForSelector('h1'); await sleep(500);
  ev = evOf(t);
  const vi = ev.filter((e) => e.name === 'view_item');
  ok('view_item: один раз, item_id', vi.length === 1 && vi[0].p.item_id === String(act), JSON.stringify(vi));
  ok('page_view карточки: только ?id (utm не уходит)', ev.filter((e) => e.name === 'page_view' && /\/car\//.test(e.p.page_location)).length === 1 && ev.filter((e) => e.name === 'page_view' && /\/car\//.test(e.p.page_location)).every((e) => e.p.page_location.endsWith(`/car/?id=${act}`)));
  await page.click('.cbtn[data-kind=whatsapp]').catch(() => undefined); await sleep(800);
  ev = evOf(t);
  const cc = ev.filter((e) => e.name === 'contact_click');
  ok('contact_click: канал whatsapp и item_id', cc.length === 1 && cc[0].p.method === 'whatsapp' && cc[0].p.item_id === String(act), JSON.stringify(cc));
  const all = JSON.stringify(t.log);
  ok('в данных аналитики нет телефона, имени, токенов', !/7701999|\+7|own_seo|SECRET|wa\.me|t\.me/.test(all), all.slice(0, 300));

  console.log('== политика и отзыв согласия');
  const pp = await mkPage({ hook: true }); await pp.ctx.addCookies([]).catch(() => undefined);
  await pp.page.goto(`${base}/privacy/`); await pp.page.waitForSelector('#analytics-settings button');
  ok('в политике есть раздел про Google Analytics, оператора, срок, отказ', await pp.page.evaluate(() => { const t = document.body.textContent || ''; return !!document.getElementById('analytics') && /Google Analytics 4/.test(t) && /14 месяцев/.test(t) && /отозвать/.test(t); }));
  await pp.page.click('#analytics-settings button:nth-child(2) >> text=Разрешить аналитику').catch(async () => { await pp.page.click('text=Разрешить аналитику'); }); await sleep(600);
  ok('включение из политики: page_view отправлен', evOf(pp).filter((e) => e.name === 'page_view').length === 1);
  const before = evOf(pp).length;
  await pp.page.click('text=Отключить аналитику'); await sleep(300);
  ok('отзыв: статус «отключена», флаг ga-disable выставлен', /отключена/.test(await pp.page.textContent('[data-analytics-status]') || '') && await pp.page.evaluate(() => (window as any)['ga-disable-G-CHHDME8CWG'] === true));
  ok('после отзыва события не добавляются', evOf(pp).length === before);
  ok('ошибок JS нет (все страницы)', t.errs.length === 0 && pp.errs.length === 0, [...t.errs, ...pp.errs].join('|'));

  await browser.close(); await api.close(); web.close(); await pool.end();
  console.log(`\nИтого: ok=${pass} FAIL=${fail}`); process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
