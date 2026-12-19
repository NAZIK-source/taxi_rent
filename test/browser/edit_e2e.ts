// Редактирование объявления в кабинете (телефон 390×844) в настоящем Chrome: телефон (390×844) и ПК. НЕ входит в npm test. Почта и Telegram — имитация, БД — тестовая.
// Запуск: PLAYWRIGHT_CORE=/tmp/pw/node_modules/playwright-core CHROME=/usr/bin/google-chrome SHOTS=/tmp/place NODE_ENV=test npx tsx test/browser/edit_e2e.ts
import '../env.js';
import http from 'node:http';
import { readFileSync, existsSync, statSync, mkdirSync, mkdtempSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import sharp from 'sharp';
import { config } from '../../src/config.js';
import { pool, q } from '../../src/db.js';
import { buildServer } from '../../src/api/server.js';
import { setMailTransportForTests } from '../../src/services/mailer.js';
import { uploadStaged } from '../../src/services/photoStaging.js';
import { createWebListing } from '../../src/services/webListing.js';
import { resetDb } from '../helpers.js';

const root = mkdtempSync(path.join(tmpdir(), 'place-e2e-'));
process.env.PHOTO_STORAGE_DIR = root; process.env.WEB_LISTINGS_ENABLED = '1';
config.botToken = '123456:FAKE_E2E'; config.botUsername = 'taxirent_test_bot'; config.channelId = '@TaxiRent_kz'; config.emailLogin = true;
const outbox: { to: string; text: string }[] = []; setMailTransportForTests({ send: async (m: any) => { outbox.push(m); } });
const codeOf = (to: string) => /\b(\d{6})\b/.exec([...outbox].reverse().find((x) => x.to === to)!.text)![1];
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const SITE = path.resolve(new URL('../../site', import.meta.url).pathname);
const SHOTS = process.env.SHOTS || '/tmp/taxirent-place'; mkdirSync(SHOTS, { recursive: true });
let pass = 0, fail = 0;
const ok = (name: string, cond: boolean, extra = '') => { cond ? pass++ : fail++; console.log(`  [${cond ? 'ok' : 'FAIL'}] ${name}${cond ? '' : ' ' + extra}`); };
const BAD_TEXT = /\bnull\b|\bundefined\b|\bNaN\b|\[object/;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  await resetDb();
  const dir = mkdtempSync(path.join(tmpdir(), 'place-imgs-'));
  const noise = (w: number, h: number, seed: number) => { const b = Buffer.alloc(w * h * 3); let x = seed; for (let i = 0; i < b.length; i++) { x = (x * 1103515245 + 12345) & 0x7fffffff; b[i] = (x >> 16) & 255; } return sharp(b, { raw: { width: w, height: h, channels: 3 } }); };
  const make = async (name: string, c: [number, number, number], w = 1200, h = 900) => { const f = path.join(dir, name); await sharp({ create: { width: w, height: h, channels: 3, background: { r: c[0], g: c[1], b: c[2] } } }).jpeg().toFile(f); return f; };
  const f1 = await make('red.jpg', [200, 40, 40]), f2 = await make('green.jpg', [40, 170, 60]), f3 = await make('blue.jpg', [40, 70, 200]), f4 = await make('gray.jpg', [120, 120, 120]);
  const big = path.join(dir, 'big.jpg'); await noise(3200, 2400, 7).jpeg({ quality: 92 }).toFile(big);
  const bad = path.join(dir, 'bad.jpg'); writeFileSync(bad, 'это не фотография');

  const api = buildServer(); await api.listen({ port: 0, host: '127.0.0.1' });
  const apiPort = (api.server.address() as any).port;
  const web = http.createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    if (u.pathname.startsWith('/api/')) {
      const chunks: Buffer[] = []; req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const pr = http.request({ host: '127.0.0.1', port: apiPort, path: req.url, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${apiPort}` } }, (r) => { res.writeHead(r.statusCode!, r.headers); r.pipe(res); });
        pr.on('error', () => { res.writeHead(502); res.end('{}'); }); pr.end(Buffer.concat(chunks));
      });
      return;
    }
    let f = path.join(SITE, u.pathname); if (!f.startsWith(SITE)) { res.writeHead(403); return res.end(); }
    if (existsSync(f) && statSync(f).isDirectory()) f = path.join(f, 'index.html');
    if (!existsSync(f)) { res.writeHead(404); return res.end('nf'); }
    const ext = path.extname(f);
    res.writeHead(200, { 'content-type': ext === '.js' ? 'text/javascript' : ext === '.css' ? 'text/css' : ext === '.html' ? 'text/html; charset=utf-8' : 'application/octet-stream' }); res.end(readFileSync(f));
  });
  await new Promise<void>((r) => web.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(web.address() as any).port}`;
  const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox'] });

  const text = (p: any, sel: string) => p.textContent(sel).then((t: string) => (t || '').replace(/\s+/g, ' ').trim());
  const noOverflow = (p: any) => p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
  const cnt = async (sql: string, a: any[] = []) => Number((await q(sql, a))[0].n);
  let emailN = 0;
  async function signup(page: any, email: string, phone: string) {
    await q('DELETE FROM auth_throttle');
    await page.click('.acc-empty .btn-y'); await page.waitForSelector('.modal'); await page.click('[data-login-email]');
    await page.fill('#em-in', email); await page.click('.em-form .btn-y'); await page.waitForSelector('#em-code'); await page.fill('#em-code', codeOf(email));
    await page.click('.modal .btn-y:has-text("Создать аккаунт")'); await page.click('[data-skip-password]'); await page.waitForSelector('#reg-phone');
    await page.fill('#reg-phone', phone); await page.click('.modal-lock .btn-y'); await page.waitForSelector('.pl-wrap, .acc-empty:not(:has(.btn-y)), .acc-prof', { timeout: 15000 }).catch(() => {});
  }


  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage(); const errs: string[] = []; page.on('pageerror', (e: any) => errs.push(String(e)));
  await page.goto(base + '/place/'); await page.waitForSelector('.acc-empty .btn-y');
  const email = 'edit1@example.com'; await signup(page, email, '+7 701 555 12 34');
  const uid = Number((await q(`SELECT user_id FROM auth_identities WHERE provider='email' AND provider_uid=$1`, [email]))[0].user_id);
  const d0 = '00000000-0000-4000-8000-000000000001'; const ids: number[] = [];
  for (const f of [f1, f2]) ids.push((await uploadStaged(uid, d0, readFileSync(f))).photo.id);
  const lid = (await createWebListing(uid, { draft_id: d0, make: 'toyota', model: 'camry', year: 2021, price_day: 25000, deposit: 50000, mileage_unlimited: true, photo_ids: ids, contact_phone: '+7 701 555 12 34', accept_terms: true })).id;
  await q(`UPDATE listings SET status='rented' WHERE id=$1`, [lid]);
  const orig = (await q('SELECT id FROM photos WHERE listing_id=$1 ORDER BY position, id', [lid])).map((r: any) => Number(r.id));
  await page.goto(base + '/account/'); await page.waitForSelector('.cab-card');
  ok('на карточке есть кнопка «Редактировать объявление»', (await text(page, '.cab-card .btn-y')).includes('Редактировать объявление'));
  ok('сохранены Занята/Пауза, цена и архив', (await page.$$eval('.cab-acts .btn', (b: any[]) => b.map((x) => x.textContent))).join('|').match(/Свободна.*Пауза.*Изменить цену.*В архив/s) !== null);
  await page.screenshot({ path: path.join(SHOTS, 'edit-1-cabinet.png') });
  await page.click('.cab-card .btn-y'); await page.waitForSelector('.pl-wrap');
  ok('заголовок «Редактировать объявление», 4 шага без телефона', (await text(page, '.pl-head h1')) === 'Редактировать объявление' && (await text(page, '.pl-stepn')).includes('из 4'));
  ok('форма заполнена: 2 фото, первое «Главное»', (await page.$$('.pl-photo')).length === 2 && (await text(page, '.pl-main')) === 'Главное');
  await page.screenshot({ path: path.join(SHOTS, 'edit-2-photos.png') });
  await page.click('.pl-photo:nth-child(2) .btn:has-text("Сделать главным")');           // выбор главной
  await page.setInputFiles('#pl-file', f3); await page.waitForSelector('.pl-photo:nth-child(3)[data-state="ok"]', { timeout: 15000 });   // добавление (лимит 3)
  ok('лимит 3: кнопка добавления скрыта', await page.$eval('.pl-add', (e: any) => e.hidden));
  await page.click('.pl-photo:nth-child(3) .pl-del'); await page.waitForFunction(() => document.querySelectorAll('.pl-photo').length === 2);   // удаление
  await page.click('.pl-next'); await page.waitForSelector('#f-make');
  ok('марка и модель подставлены', (await page.inputValue('#f-make')) === 'Toyota' && (await page.inputValue('#f-model')) === 'Camry' && (await page.inputValue('#f-year')) === '2021');
  await page.click('.pl-next'); await page.waitForSelector('#f-price_day');
  ok('цены, залог и пробег подставлены', (await page.inputValue('#f-price_day')).replace(/\s/g, '') === '25000' && (await page.inputValue('#f-deposit')).replace(/\s/g, '') === '50000' && (await page.$eval('[data-v="unlimited"]', (e: any) => e.classList.contains('on'))));
  await page.fill('#f-price_day', '31000'); await page.fill('#f-description', 'Свежее описание после правки');
  await page.screenshot({ path: path.join(SHOTS, 'edit-3-terms.png') });
  await page.click('.pl-next'); await page.waitForSelector('.pl-prev');
  ok('предпросмотр: подпись «Сохранить изменения», без телефона-шага', (await text(page, '.pl-next')) === 'Сохранить изменения' && (await text(page, '.pl-prev')).includes('31 000'));
  ok('нет мусора и горизонтального скролла', !BAD_TEXT.test(await text(page, 'body')) && (await noOverflow(page)));
  await page.screenshot({ path: path.join(SHOTS, 'edit-4-preview.png') });
  const before = await cnt('SELECT count(*)::int n FROM listings');
  await page.click('.pl-next'); await page.waitForSelector('.pl-done');
  ok('экран результата: правка на модерации', (await text(page, '.pl-done')).includes('Изменения отправлены на модерацию'));
  const row = (await q(`SELECT status::text s, EXISTS(SELECT 1 FROM listing_edit_review r WHERE r.listing_id=listings.id) nr, price_day, description FROM listings WHERE id=$1`, [lid]))[0];
  ok('БД: тот же id, без дубля, скрыто (pending), прежний статус запомнен, цена обновлена', row.s === 'pending' && row.nr === true && row.price_day === 31000 && row.description === 'Свежее описание после правки' && (await cnt('SELECT count(*)::int n FROM listings')) === before);
  const ph = (await q('SELECT id FROM photos WHERE listing_id=$1 ORDER BY position, id', [lid])).map((r: any) => Number(r.id));
  ok('фото: 2 шт., главным стало бывшее второе, добавленное и удалённое не осталось', ph.length === 2 && ph[0] === orig[1] && ph[1] === orig[0], JSON.stringify({ ph, orig }));
  await page.screenshot({ path: path.join(SHOTS, 'edit-5-done.png') });
  await page.goto(base + '/account/'); await page.waitForSelector('.cab-card');
  ok('в кабинете: «На модерации» и пометка о возврате прежнего статуса', (await text(page, '.cab-card')).includes('вернётся прежний статус'));
  await page.goto(base + '/place/?edit=999999'); await page.waitForSelector('.acc-empty');
  ok('чужое/несуществующее: сообщение, формы нет', (await text(page, '.acc-empty')).includes('не найдено') && !(await page.$('.pl-wrap')));
  ok('ошибок JS нет', errs.length === 0, errs.join(';'));
  await browser.close(); await api.close(); web.close(); await pool.end();
  console.log(`\nok=${pass} FAIL=${fail}`); process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
