// Сценарии из ревью afe8fc4 для кабинета: форма профиля не теряет ввод, запоздавшие ответы прежнего пользователя, версия архива. НЕ входит в npm test.
// Telegram имитируется на тестовой БД (confirmChallengeByBot); сеть наружу не используется.
// Запуск: PLAYWRIGHT_CORE=... CHROME=/usr/bin/google-chrome SHOTS=/tmp/cab NODE_ENV=test npx tsx test/browser/cabinet_e2e.ts
import '../env.js';
import http from 'node:http';
import { readFileSync, existsSync, statSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { config } from '../../src/config.js';
import { q } from '../../src/db.js';
import { buildServer } from '../../src/api/server.js';
import { changeOwnerStatus, changePrice, createCarListing, upsertTelegramUser } from '../../src/services/listings.js';
import { approveListing } from '../../src/services/moderation.js';
import { confirmChallengeByBot } from '../../src/services/telegramLogin.js';
import { car, makeAdmin, resetDb } from '../helpers.js';

config.botToken = '123456:FAKE_E2E'; config.botUsername = 'taxirent_test_bot'; config.channelId = '@TaxiRent_kz';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const SITE = process.env.SITE_DIR ? path.resolve(process.env.SITE_DIR) : path.resolve(new URL('../../site', import.meta.url).pathname);     // SITE_DIR — для запуска прежней версии сайта
const SHOTS = process.env.SHOTS || '/tmp/taxirent-cabinet'; mkdirSync(SHOTS, { recursive: true });
let pass = 0, fail = 0;
const ok = (name: string, cond: boolean, extra = '') => { cond ? pass++ : fail++; console.log(`  [${cond ? 'ok' : 'FAIL'}] ${name}${cond ? '' : ' ' + extra}`); };
const TG = { owner: 981001, company: 981002 };
const BAD_TEXT = /\bnull\b|\bundefined\b|\bNaN\b|\[object/;

async function main() {
  await resetDb();
  const admin = (await makeAdmin()).user.id;
  const owner = await upsertTelegramUser({ id: TG.owner, username: 'own', name: 'Алексей Бекжанов' });
  const comp = await upsertTelegramUser({ id: TG.company, username: 'comp', name: 'Мария Сидорова' });
  await q(`UPDATE users SET fleet_name='Алма Авто' WHERE id=$1`, [comp.id]);
  const mk = async (uid: number, model: string, o: object = {}) => createCarListing(uid, car({ model, ...o }));
  const o1 = await mk(owner.id, 'camry'); await approveListing(o1, admin);
  const o2 = await mk(owner.id, 'rav4', { priceDay: 32000 }); await approveListing(o2, admin);
  const o3 = await mk(owner.id, 'sonata', { priceDay: 20000 }); await approveListing(o3, admin); await changeOwnerStatus(o3, owner.id, 'paused');
  const c1 = await mk(comp.id, 'accent', { priceDay: 18000 }); await approveListing(c1, admin);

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
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  async function newPage(vp: { width: number; height: number }, mobile = false) {
    const ctx = await browser.newContext({ viewport: vp, isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1 });
    await ctx.addInitScript('window.__name = (f) => f;');
    const page = await ctx.newPage(); const errs: string[] = [];
    page.on('pageerror', (e: any) => errs.push(String(e)));
    page.on('console', (m: any) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errs.push(m.text()); });
    await page.route('https://t.me/**', (r: any) => r.fulfill({ status: 200, contentType: 'text/html', body: 'tg stub' }));
    return { ctx, page, errs };
  }
  async function login(page: any, tg: number, fromAnon = true) {
    await q('DELETE FROM auth_throttle');
    if (fromAnon) await page.goto(base + '/account/');
    await page.waitForSelector('.acc-empty .btn-y'); await page.click('.acc-empty .btn-y'); await page.waitForSelector('.modal');
    await page.click('.modal .btn-y'); await page.waitForSelector('.matchnum');
    const num = Number(await page.textContent('.matchnum'));
    const id = (await q<{ id: string }>(`SELECT id FROM auth_challenges WHERE status='pending' ORDER BY created_at DESC LIMIT 1`))[0].id;
    await confirmChallengeByBot(id, tg, num);
    await page.waitForSelector('.cab-chip', { timeout: 15000 });
  }
  const logoutUi = async (page: any) => { await page.click('#prof-btn'); await page.click('#prof-menu button:has-text("Выйти")'); await page.waitForSelector('.acc-empty .btn-y'); };
  const cards = (p: any) => p.$$eval('.cab-card', (els: any[]) => els.map((e) => e.getAttribute('data-id')));
  const settle = (p: any) => p.waitForFunction(() => !document.querySelector('.acc-skel') && !document.querySelector('.cab-card.busy'));
  const dbStatus = async (id: number) => (await q<{ status: string }>('SELECT status::text status FROM listings WHERE id=$1', [id]))[0].status;
  /** Задерживает ответ списка с указанным фильтром на ms, остальное не трогает. */
  const delayList = async (page: any, filter: string, ms: number) => page.route((u: URL) => u.pathname === '/api/web/me/listings' && u.searchParams.get('status') === filter, async (route: any) => { const r = await route.fetch(); await sleep(ms); await route.fulfill({ response: r }); });

  console.log('\n== A. форма профиля не теряет ввод (десктоп 1440)');
  let { ctx, page, errs } = await newPage({ width: 1440, height: 900 }); await login(page, TG.owner); await settle(page);
  await page.click('button:has-text("Редактировать профиль")'); await page.waitForSelector('.cab-form');
  await page.click('.cab-seg-b[data-v="company"]'); await page.fill('#pf-company', 'Тест Авто'); await page.fill('#pf-name', 'Контакт Лицо');
  const vals = () => page.evaluate(() => ({ co: (document.getElementById('pf-company') as any)?.value, nm: (document.getElementById('pf-name') as any)?.value, company: document.querySelector('.cab-seg-b.on')?.getAttribute('data-v'), form: !!document.querySelector('.cab-form') }));
  const want = JSON.stringify({ co: 'Тест Авто', nm: 'Контакт Лицо', company: 'company', form: true });
  await page.click('.cab-chip:has-text("Занятые")'); await settle(page);
  ok('смена фильтра: тип, имя и бренд сохранились', JSON.stringify(await vals()) === want, JSON.stringify(await vals()));
  await delayList(page, 'paused', 1500);
  await page.click('.cab-chip:has-text("На паузе")'); await page.fill('#pf-company', 'Тест Авто Плюс'); await page.focus('#pf-company');
  await settle(page);
  ok('запоздавший ответ списка: введённое во время ожидания не потеряно, поле в фокусе', (await vals()).co === 'Тест Авто Плюс' && (await page.evaluate(() => document.activeElement?.id)) === 'pf-company', JSON.stringify(await vals()));
  await page.unroute('**/*'); await page.click('.cab-chip:has-text("Все текущие")'); await settle(page);
  await page.click(`.cab-card[data-id="${o1}"] .btn:has-text("Занята")`); await settle(page);
  ok('действие над карточкой: форма и ввод на месте', (await vals()).co === 'Тест Авто Плюс' && (await vals()).form, JSON.stringify(await vals()));
  await page.click('.cab-card .btn:has-text("Изменить цену")'); await page.waitForSelector('.modal'); await page.keyboard.press('Escape');
  ok('окно цены открыть/закрыть: ввод на месте', (await vals()).co === 'Тест Авто Плюс');
  if ((await page.$$('.cab-chip')).length) { await page.click('.cab-chip:has-text("Архив")'); await settle(page); await page.click('.cab-chip:has-text("Все текущие")'); await settle(page); }
  ok('несколько перерисовок списка подряд: ввод на месте', (await vals()).co === 'Тест Авто Плюс' && (await vals()).nm === 'Контакт Лицо');
  await page.fill('#pf-company', 'Авто t.me/spam'); await page.click('.cab-form .btn-y'); await page.waitForSelector('#pf-company ~ .cab-err:not([hidden])');
  ok('ошибка сохранения: ввод и тип сохранены, форма открыта', (await vals()).co === 'Авто t.me/spam' && (await vals()).company === 'company' && (await vals()).form, JSON.stringify(await vals()));
  await page.click('.cab-chip:has-text("Занятые")'); await settle(page);
  ok('после ошибки и смены фильтра ввод по-прежнему на месте', (await vals()).co === 'Авто t.me/spam');
  await page.click('.cab-form-acts .btn-line');
  await page.click('button:has-text("Редактировать профиль")'); await page.waitForSelector('.cab-form');
  const reopened = await vals(); ok('«Отмена» сбрасывает ввод: форма открывается с сохранёнными данными', reopened.co === '' && reopened.nm === 'Алексей Бекжанов' && reopened.company === 'private', JSON.stringify(reopened));
  errs.length = 0;

  console.log('\n== B. выход и смена аккаунта при запоздавшем ответе');
  await page.fill('#pf-name', 'Черновик прежнего пользователя');
  await page.click('.cab-chip:has-text("Все текущие")'); await settle(page);
  await delayList(page, 'rented', 2500);
  await page.click('.cab-chip:has-text("Занятые")');                                                          // запрос ушёл, ответ придёт через 2.5 с
  await logoutUi(page);
  ok('после выхода форма прежнего пользователя закрыта', (await page.$('.cab-form')) === null);
  await page.unroute('**/*'); await login(page, TG.company, false); await settle(page);
  await sleep(3000);                                                                                          // запоздавший ответ прежнего пользователя уже пришёл
  const idsNow = await cards(page);
  ok('после смены аккаунта видны только объявления нового пользователя; запоздавший ответ их не подменил', idsNow.join() === String(c1), idsNow.join());
  const t = await page.evaluate(() => (document.getElementById('account') as any).innerText);
  ok('в кабинете нового пользователя нет данных прежнего и нет введённого черновика', !t.includes('Алексей') && !t.includes('Черновик прежнего') && (await page.$('.cab-form')) === null && t.includes('Алма Авто'), t.slice(0, 200));
  ok('ошибок JS нет', errs.length === 0, errs.join(' | ')); await ctx.close();

  console.log('\n== B2. сессия закончилась в другой вкладке при открытом окне');
  ({ ctx, page, errs } = await newPage({ width: 1440, height: 900 })); await login(page, TG.owner); await settle(page);
  await page.click('.cab-card .btn:has-text("В архив")'); await page.waitForSelector('.modal');
  await page.evaluate(async () => { await fetch('/api/web/auth/logout', { method: 'POST', headers: { 'X-Requested-With': 'taxirent-web', 'Content-Type': 'application/json' }, body: '{}', credentials: 'same-origin' }); const u = (document.querySelector('script[src*="auth.js"]') as HTMLScriptElement).src; const m = await import(u); await m.checkSession(true); });
  await page.waitForSelector('.acc-empty .btn-y');
  ok('сессия закончилась: окно подтверждения закрыто, данных прежнего пользователя нет', (await page.$('.modal')) === null && (await cards(page)).length === 0);
  await ctx.close();

  console.log('\n== C. архив: версия карточки (десктоп 1440)');
  ({ ctx, page, errs } = await newPage({ width: 1440, height: 900 })); await login(page, TG.owner); await settle(page);
  const before = await dbStatus(o2);
  await page.click(`.cab-card[data-id="${o2}"] .btn:has-text("В архив")`); await page.waitForSelector('.modal');
  await changePrice(o2, owner.id, 33333);                                                                     // бот/другая вкладка изменили цену, пока окно открыто
  await page.click('.modal .btn-dark');
  await page.waitForSelector('.modal', { state: 'detached' }); await settle(page);
  ok('устаревшая версия: ничего не архивировано, окно закрыто, показана свежая цена', (await dbStatus(o2)) === before && /33\s?333/.test(await page.textContent(`.cab-card[data-id="${o2}"] .price`)));
  ok('показано сообщение с просьбой подтвердить заново', (await page.textContent('.toast')).includes('подтвердите архив заново'), await page.textContent('.toast'));
  await page.click(`.cab-card[data-id="${o2}"] .btn:has-text("В архив")`); await page.waitForSelector('.modal'); await page.click('.modal .btn-dark');
  await page.waitForSelector('.modal', { state: 'detached' }); await settle(page);
  ok('повторное подтверждение с новой версией архивирует', (await dbStatus(o2)) === 'archived' && !(await cards(page)).includes(String(o2)));
  ok('ошибок JS нет', errs.length === 0, errs.join(' | ')); await ctx.close();

  await browser.close(); web.close(); await api.close();
  console.log(`\nитого: ok=${pass} fail=${fail}`); process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(2); });
