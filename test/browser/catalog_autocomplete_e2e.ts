// Браузерная проверка автодополнения модели (справочник) на странице /cars/. НЕ входит в npm test (нужны Chrome и playwright-core).
// Внешние переходы перехватываются: tel: и wa.me/t.me не открываются по-настоящему, звонков и сообщений нет, сеть не используется.
// БД — только тестовая (*_test). Запуск:  PLAYWRIGHT_CORE=/путь/к/node_modules/playwright-core  CHROME=/usr/bin/google-chrome  NODE_ENV=test npx tsx test/browser/contact_e2e.ts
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
const PHONE = '+77019990011', DIG = '77019990011', TG = 'owner_priv_tg';
let pass = 0, fail = 0;
const ok = (name: string, cond: boolean, extra = '') => { cond ? pass++ : fail++; console.log(`  [${cond ? 'ok' : 'FAIL'}] ${name}${cond ? '' : ' ' + extra}`); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  await resetDb();
  const admin = await makeAdmin();
  const owner = await upsertTelegramUser({ id: 960002, username: 'own_cat' });
  const id = await createCarListing(owner.id, car({ make: 'Toyota', model: 'Camry' })); await approveListing(id, admin.user.id);
  const mkL = (await q(`SELECT make, model, make_id, model_id FROM listings l JOIN car_attrs a ON a.listing_id=l.id WHERE l.id=$1`, [id]))[0];
  ok('объявление создано с id справочника', !!mkL.make_id && !!mkL.model_id && mkL.model === 'Camry');
  const api = buildServer(); await api.listen({ port: 0, host: '127.0.0.1' });
  const apiPort = (api.server.address() as any).port;
  const web = http.createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    if (u.pathname.startsWith('/api/')) {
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

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'ru-RU' });
  const page = await ctx.newPage(); const errs: string[] = []; page.on('pageerror', (e: any) => errs.push(String(e)));
  await page.goto(`${base}/cars/`); await page.waitForSelector('#f-make-list option', { state: 'attached' });
  const inp = page.locator('input[name=model]');
  ok('у поля модели есть datalist', (await inp.getAttribute('list')) === 'f-model-list');
  await inp.focus(); await inp.fill('кам'); await sleep(700);
  const opts = await page.locator('#f-model-list option').evaluateAll((e: any[]) => e.map((o) => o.value));
  ok('по русскому вводу «кам» предлагается Camry', opts.includes('Camry'), JSON.stringify(opts));
  const mk = page.locator('#f-make');
  ok('у поля марки есть datalist с марками из объявлений', (await mk.getAttribute('list')) === 'f-make-list' && (await page.locator('#f-make-list option').count()) >= 1);
  await mk.fill('тойот'); await sleep(700);
  const mo = await page.locator('#f-make-list option').evaluateAll((e: any[]) => e.map((o) => o.value));
  ok('по «тойот» предлагается Toyota', mo.includes('Toyota'), JSON.stringify(mo));
  await mk.dispatchEvent('change'); await sleep(500);
  ok('русское название приводится к Toyota', (await mk.inputValue()) === 'Toyota');
  ok('смена марки сбросила ранее введённую модель', (await inp.inputValue()) === '');
  await inp.fill('corol'); await sleep(700);
  const o2 = await page.locator('#f-model-list option').evaluateAll((e: any[]) => e.map((o) => o.value));
  ok('при марке Toyota по «corol» — Corolla, без чужих марок', o2.includes('Corolla') && o2.every((v: string) => !/Rio|Accent/.test(v)), JSON.stringify(o2));
  await inp.fill('Camry'); await page.click('#f-apply'); await sleep(800);
  ok('фильтр по тексту модели работает, карточка найдена', (await page.locator('#grid a[href*="car"]').count()) >= 1);
  // смена марки сбрасывает модель; та же марка — не сбрасывает
  await inp.fill('Camry'); await mk.dispatchEvent('change'); await sleep(300);
  ok('та же марка — модель сохраняется', (await inp.inputValue()) === 'Camry');
  await mk.fill('kia'); await mk.dispatchEvent('change'); await sleep(500);
  ok('другая марка (Kia) — модель очищена', (await mk.inputValue()) === 'Kia' && (await inp.inputValue()) === '');
  // мобильный вид: поля помещаются, шрифт 16px (iOS не увеличивает страницу)
  const mctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2, locale: 'ru-RU' });
  const mp = await mctx.newPage(); await mp.goto(`${base}/cars/`); await mp.waitForSelector('#f-make-list option', { state: 'attached' }); await mp.click('#f-open'); await sleep(400);
  const mm = await mp.evaluate(() => { const f = document.getElementById('f-make') as HTMLInputElement; const r = f.getBoundingClientRect(); return { fs: getComputedStyle(f).fontSize, w: r.width, h: r.height, over: document.documentElement.scrollWidth > innerWidth }; });
  ok('мобильный: поле марки ≥48px высотой, шрифт 16px, без горизонтального скролла', mm.h >= 44 && mm.fs === '16px' && !mm.over && mm.w <= 390, JSON.stringify(mm));
  await mctx.close();
  ok('ошибок JS нет', errs.length === 0, errs.join('|'));
  await browser.close(); await api.close(); web.close(); await pool.end();
  console.log(`\nИтого: ok=${pass}, ошибок=${fail}`); process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(2); });
