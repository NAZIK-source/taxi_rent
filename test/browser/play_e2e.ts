// Требования Google Play в настоящем Chrome (телефон 390×844): жалоба на карточке, удаление аккаунта из кабинета, юридические страницы. НЕ входит в npm test. Почта и Telegram — имитация, БД — тестовая.
// Запуск: PLAYWRIGHT_CORE=/tmp/pw/node_modules/playwright-core CHROME=/usr/bin/google-chrome SHOTS=/tmp/play NODE_ENV=test npx tsx test/browser/play_e2e.ts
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
import { fakeApi, makeAdmin, resetDb } from '../helpers.js';

const root = mkdtempSync(path.join(tmpdir(), 'place-e2e-'));
process.env.PHOTO_STORAGE_DIR = root; process.env.WEB_LISTINGS_ENABLED = '1';
config.botToken = '123456:FAKE_E2E'; config.botUsername = 'taxirent_test_bot'; config.channelId = '@TaxiRent_kz'; config.emailLogin = true;
const outbox: { to: string; text: string }[] = []; setMailTransportForTests({ send: async (m: any) => { outbox.push(m); } });
const codeOf = (to: string) => /\b(\d{6})\b/.exec([...outbox].reverse().find((x) => x.to === to)!.text)![1];
const outboxTo = (to: string) => outbox.some((x) => x.to === to);
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const SITE = path.resolve(new URL('../../site', import.meta.url).pathname);
const SHOTS = process.env.SHOTS || '/tmp/taxirent-place'; mkdirSync(SHOTS, { recursive: true });
let pass = 0, fail = 0;
const ok = (name: string, cond: boolean, extra = '') => { cond ? pass++ : fail++; console.log(`  [${cond ? 'ok' : 'FAIL'}] ${name}${cond ? '' : ' ' + extra}`); };
const BAD_TEXT = /\bnull\b|\bundefined\b|\bNaN\b|\[object/;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  await resetDb(); const admin = (await makeAdmin()).user.id;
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

  const ctxOf = async () => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
    await ctx.addInitScript('window.__name = (f) => f;');
    const page = await ctx.newPage(); const errs: string[] = [];
    page.on('pageerror', (e: any) => errs.push(String(e)));
    page.on('console', (m: any) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errs.push(m.text()); });
    await page.route('https://t.me/**', (r: any) => r.fulfill({ status: 200, contentType: 'text/html', body: 'tg stub' }));
    return { ctx, page, errs };
  };
  await q('TRUNCATE listings, photo_staging, channel_jobs, channel_posts CASCADE'); await q('DELETE FROM auth_throttle');

  console.log('== Android WebView: X-Requested-With подменён именем пакета');
  const W = await ctxOf();
  await W.ctx.route('**/api/**', (r: any) => r.continue({ headers: { ...r.request().headers(), 'x-requested-with': 'kz.taxirent.app' } }));   // так делает WebView
  let startSeen = 0; W.page.on('response', (r: any) => { if (r.url().includes('/api/web/auth/email/start')) startSeen = r.status(); });
  await W.page.goto(base + '/account/'); await W.page.waitForSelector('.acc-empty .btn-y');
  await signup(W.page, 'webview@example.com', '+7 703 444 55 66');
  ok('WebView: запрос кода принят (201) и письмо отправлено', startSeen === 201 && !!outboxTo('webview@example.com'), String(startSeen));
  ok('WebView: вход и регистрация завершены', await cnt(`SELECT count(*)::int n FROM auth_identities WHERE provider='email' AND provider_uid='webview@example.com'`) === 1);
  await W.ctx.close();

  console.log('== юридические страницы');
  const L = await ctxOf();
  for (const p of ['/privacy/', '/terms/', '/delete-account/']) {
    await L.page.goto(base + p); await L.page.waitForSelector('.doc h2');
    ok(`${p}: заголовок и текст`, (await text(L.page, 'h1')).length > 5 && (await text(L.page, '.doc')).length > 400);
    ok(`${p}: ссылки подвала`, (await L.page.$$('footer a[href="/privacy/"], footer a[href="/terms/"], footer a[href="/delete-account/"]')).length === 3);
    ok(`${p}: нет горизонтального скролла`, await noOverflow(L.page)); await L.page.screenshot({ path: `${SHOTS}/doc${p.replace(/\//g, '-')}.png` });
  }
  await L.page.goto(base + '/delete-account/'); ok('подтверждение скрыто без ?done', await L.page.isHidden('#del-done'));
  await L.page.goto(base + '/delete-account/?done=1'); ok('подтверждение показано при ?done=1', await L.page.isVisible('#del-done'));
  await L.ctx.close();

  console.log('== арендодатель создаёт объявление');
  const O = await ctxOf();
  await O.page.goto(base + '/account/'); await O.page.waitForSelector('.acc-empty .btn-y');
  await signup(O.page, 'owner@example.com', '+7 701 222 33 44');
  await O.page.waitForSelector('.acc-foot');
  const ownerId = Number((await q(`SELECT user_id FROM auth_identities WHERE provider='email' AND provider_uid='owner@example.com'`))[0].user_id);
  const img = await sharp({ create: { width: 800, height: 600, channels: 3, background: { r: 30, g: 90, b: 160 } } }).jpeg().toBuffer();
  const draft = '00000000-0000-4000-8000-000000000001'; const ph = (await uploadStaged(ownerId, draft, img)).photo.id;
  const created = await createWebListing(ownerId, { draft_id: draft, accept_terms: true, make: 'toyota', model: 'camry', year: 2021, price_day: 25000, deposit: 50000, mileage_unlimited: true, photo_ids: [ph], contact_phone: '+7 701 222 33 44' });
  await q(`UPDATE listings SET status='active', published_at=now() WHERE id=$1`, [created.id]);

  console.log('== жалоба на карточке');
  const V = await ctxOf();
  await V.page.goto(base + `/car/?id=${created.id}`); await V.page.waitForSelector('.rep button');
  await V.page.click('.rep button'); await V.page.waitForSelector('.modal');                   // без входа — окно входа
  ok('без входа кнопка открывает вход', true); await V.page.keyboard.press('Escape');
  await V.page.goto(base + '/account/'); await V.page.waitForSelector('.acc-empty .btn-y'); await signup(V.page, 'visitor@example.com', '+7 702 333 44 55');
  await V.page.goto(base + `/car/?id=${created.id}`); await V.page.waitForSelector('.rep button'); await V.page.click('.rep button'); await V.page.waitForSelector('.rep-form');
  ok('форма жалобы: причина, цель, описание', (await V.page.$$('.rep-form select')).length === 2 && !!(await V.page.$('.rep-form textarea'))); ok('нет горизонтального скролла', await noOverflow(V.page)); await V.page.screenshot({ path: `${SHOTS}/report-form.png` });
  await V.page.selectOption('.rep-form select >> nth=1', 'other'); await V.page.click('.rep-form .btn-dark');
  await V.page.waitForSelector('.rep-form .modal-err:not([hidden])'); ok('«Другое» без описания: понятная ошибка', /Опишите/.test(await text(V.page, '.rep-form .modal-err')));
  await V.page.fill('.rep-form textarea', 'просит предоплату на карту'); await V.page.click('.rep-form .btn-dark'); await V.page.waitForSelector('.rep .note');
  ok('жалоба принята', /жалоба отправлена/.test(await text(V.page, '.rep .note')));
  ok('жалоба в очереди модерации', await cnt(`SELECT count(*)::int n FROM reports WHERE listing_id=$1 AND status='open' AND reason='other'`, [created.id]) === 1);
  await V.page.reload(); await V.page.waitForSelector('.rep button'); await V.page.click('.rep button'); await V.page.waitForSelector('.rep-form'); await V.page.fill('.rep-form textarea', 'ещё раз');
  await V.page.selectOption('.rep-form select >> nth=1', 'spam'); await V.page.click('.rep-form .btn-dark'); await V.page.waitForSelector('.rep .note');
  ok('повтор не создаёт дубль', /уже принята/.test(await text(V.page, '.rep .note')) && await cnt(`SELECT count(*)::int n FROM reports`) === 1);
  console.log('== скрыть арендодателя');
  await V.page.reload(); await V.page.waitForSelector('.rep button >> nth=1'); await V.page.click('.rep button >> nth=1'); await V.page.waitForSelector('.rep .note');
  ok('арендодатель скрыт, подсказка про кабинет', /скрыт/.test(await text(V.page, '.rep .note')) && await cnt(`SELECT count(*)::int n FROM user_blocks`) === 1);
  await V.page.goto(base + `/car/?id=${created.id}`); await V.page.waitForLoadState('networkidle'); await V.page.waitForTimeout(800);
  ok('карточка скрытого арендодателя недоступна', (await V.page.$$('.rep')).length === 0);
  await V.page.goto(base + '/account/'); await V.page.waitForSelector('#cab-blocks:not([hidden]) .blk-list li');
  ok('в кабинете виден список скрытых', (await V.page.$$('#cab-blocks li')).length === 1); await V.page.screenshot({ path: `${SHOTS}/blocks.png`, fullPage: true });
  ok('нет горизонтального скролла', await noOverflow(V.page));
  await V.page.click('#cab-blocks li .btn'); await V.page.waitForSelector('#cab-blocks[hidden]', { state: 'attached' });
  ok('«Показать снова» возвращает арендодателя', await cnt(`SELECT count(*)::int n FROM user_blocks`) === 0);
  await V.page.goto(base + `/car/?id=${created.id}`); await V.page.waitForSelector('.rep');
  ok('карточка снова доступна', true);
  ok('ошибок в консоли нет', V.errs.length === 0, V.errs.join('|'));

  console.log('== удаление аккаунта из кабинета');
  await O.page.reload(); await O.page.waitForSelector('.acc-foot .linkbtn'); await O.page.screenshot({ path: `${SHOTS}/cabinet-foot.png`, fullPage: true });
  await O.page.click('.acc-foot .linkbtn'); await O.page.waitForSelector('.modal');
  await O.page.click('.modal .btn-dark'); ok('без галочки удалить нельзя', /Подтвердите/.test(await text(O.page, '.modal .modal-err')) && await cnt(`SELECT count(*)::int n FROM account_deletion_requests`) === 0);
  ok('в окне нет горизонтального скролла', await noOverflow(O.page)); await O.page.screenshot({ path: `${SHOTS}/delete-dialog.png` });
  await O.page.check('#del-agree'); await O.page.click('.modal .btn-dark');
  await O.page.waitForURL('**/delete-account/?done=1'); ok('переход на страницу подтверждения', await O.page.isVisible('#del-done'));
  ok('запрос записан, объявление в архиве, вход закрыт', await cnt(`SELECT count(*)::int n FROM account_deletion_requests WHERE user_id=$1`, [ownerId]) === 1
    && (await q(`SELECT status FROM listings WHERE id=$1`, [created.id]))[0].status === 'archived' && (await q(`SELECT is_blocked FROM users WHERE id=$1`, [ownerId]))[0].is_blocked === true);
  await O.page.goto(base + '/account/'); await O.page.waitForSelector('.acc-empty');
  ok('после удаления кабинет просит войти', (await O.page.$$('.acc-prof')).length === 0);
  ok('ошибок в консоли нет (владелец)', O.errs.length === 0, O.errs.join('|'));

  await browser.close(); await api.close(); web.close(); await pool.end();
  console.log(`Итого: ok=${pass} FAIL=${fail}`); process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
