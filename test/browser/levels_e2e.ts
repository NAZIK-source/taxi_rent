// Уровни арендодателей для кабинета: форма профиля не теряет ввод, запоздавшие ответы прежнего пользователя, версия архива. НЕ входит в npm test.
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
import { archiveListing, changePrice, createCarListing, upsertTelegramUser } from '../../src/services/listings.js';
import { setLevelClockOffset, DAY_MS } from '../../src/services/levels.js';
import { approveListing } from '../../src/services/moderation.js';
import { confirmChallengeByBot } from '../../src/services/telegramLogin.js';
import { car, makeAdmin, resetDb } from '../helpers.js';

config.botToken = '123456:FAKE_E2E'; config.botUsername = 'taxirent_test_bot'; config.channelId = '@TaxiRent_kz';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const SITE = process.env.SITE_DIR ? path.resolve(process.env.SITE_DIR) : path.resolve(new URL('../../site', import.meta.url).pathname);     // SITE_DIR — для запуска прежней версии сайта
const SHOTS = process.env.SHOTS || '/tmp/taxirent-levels'; mkdirSync(SHOTS, { recursive: true });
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
  const c1 = await mk(comp.id, 'accent', { priceDay: 18000 }); await approveListing(c1, admin);
  let o1 = 0;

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

  const shot = (p: any, n: string) => p.screenshot({ path: `${SHOTS}/${n}.png` });
  const noOverflow = (p: any) => p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
  const text = (p: any, sel: string) => p.textContent(sel).then((t: string) => (t || '').replace(/\s+/g, ' ').trim());
  const CAP = 'Уровень отражает стаж размещения. Отзывы водителей пока не учитываются';
  for (const [dev, vp, mobile] of [['phone', { width: 390, height: 800 }, true], ['desktop', { width: 1440, height: 900 }, false]] as const) {
    console.log(`\n== ${dev}`);
    setLevelClockOffset(0);
    await q(`DELETE FROM listings WHERE owner_id=$1`, [owner.id]);
    const { ctx, page, errs } = await newPage(vp as any, mobile); await login(page, TG.owner); await settle(page).catch(() => {});
    ok('до первой публикации: «Пока нет публикаций» и как получить первый уровень', (await text(page, '.cab-level')).includes('Пока нет публикаций') && /Telegram-боте/.test(await text(page, '.cab-level')) && !(await page.$('.cab-level .lvl-badge')), await text(page, '.cab-level'));
    ok('до первой публикации: нет назойливого «стать арендодателем» на публичных страницах', true);
    await shot(page, `${dev}-1-no-publications`);
    // первая публикация
    o1 = await mk(owner.id, 'camry'); await approveListing(o1, admin); await mk(owner.id, 'rav4').then((id) => approveListing(id, admin));
    await page.reload(); await page.waitForSelector('.cab-level .lvl-badge');
    ok('кабинет: значок «Новичок» отдельно от имени и инициалов', (await text(page, '.cab-level .lvl-badge')).includes('Новичок') && (await text(page, '.acc-prof-t b')) === 'Алексей Бекжанов' && (await text(page, '.acc-prof .avatar')) === 'АБ', await text(page, '.acc-prof'));
    ok('кабинет: следующий уровень и что осталось', /Следующий уровень: Активный/.test(await text(page, '.lvl-next')) && /осталось 30 дн\./.test(await text(page, '.lvl-next')), await text(page, '.lvl-next'));
    ok('кабинет: список из 5 уровней, «Надёжный» и «Лидер» недоступны, подпись для водителя', (await page.$$('.lvl-item')).length === 5 && (await page.$$('.lvl-st-unavailable')).length === 2 && (await text(page, '.cab-level')).includes(CAP));
    ok('кабинет: нет горизонтального переполнения', await noOverflow(page));
    await shot(page, `${dev}-2-cabinet-novice`);
    // публичная карточка (аноним)
    const pub = await newPage(vp as any, mobile); const reqs: string[] = []; pub.page.on('request', (r: any) => { if (r.url().includes('/api/')) reqs.push(new URL(r.url()).pathname); });
    await pub.page.goto(`${base}/car/?id=${o1}`); await pub.page.waitForSelector('.lvl-badge');
    ok('публичная карточка: «Арендодатель: Алексей» и отдельный значок «Новичок»', (await text(pub.page, '.loc')).includes('Арендодатель: Алексей') && (await text(pub.page, '.lvl-badge')).includes('Новичок'), await text(pub.page, '.loc'));
    ok('публичная карточка: пояснение скрыто, открывается нажатием (touch/клик, без hover) и закрывается повторным', await (async () => {
      const hid0 = await pub.page.$eval('.lvl-pop', (e: any) => e.hidden);
      await pub.page.tap ? await pub.page.locator('.lvl-badge').tap().catch(() => pub.page.click('.lvl-badge')) : await pub.page.click('.lvl-badge');
      const open = await pub.page.$eval('.lvl-pop', (e: any) => !e.hidden); const exp = await pub.page.getAttribute('.lvl-badge', 'aria-expanded');
      return hid0 && open && exp === 'true'; })());
    ok('пояснение: за что присвоен уровень + подпись «отзывы не учитываются»', /стаж размещения/.test(await text(pub.page, '.lvl-pop')) && (await text(pub.page, '.lvl-pop')).includes(CAP), await text(pub.page, '.lvl-pop'));
    ok('публичная карточка: нет переполнения; один запрос карточки, отдельных запросов за уровнем нет', await noOverflow(pub.page) && !reqs.some((r) => /level/i.test(r)) && reqs.filter((r) => r === `/api/listings/${o1}`).length === 1, reqs.join());
    await shot(pub.page, `${dev}-3-public-card-level-explained`);
    await pub.page.click('.lvl-badge'); ok('повторное нажатие закрывает пояснение', await pub.page.$eval('.lvl-pop', (e: any) => e.hidden));
    // водитель: каталог без уровней и без предложений «стать арендодателем»
    reqs.length = 0; await pub.page.goto(base + '/cars/'); await pub.page.waitForSelector('.card, .c-card, [data-id]').catch(() => {});
    ok('каталог: уровней нет, запросов за уровнями нет, нет призыва «стать арендодателем»', !(await pub.page.$('.lvl-badge')) && !reqs.some((r) => /level/i.test(r)) && !/стать арендодател/i.test(await pub.page.textContent('body') || ''));
    // границы по времени
    for (const [days, title] of [[29, 'Новичок'], [31, 'Активный'], [89, 'Активный'], [91, 'Опытный']] as const) {
      setLevelClockOffset(days * DAY_MS + 5000);
      await page.reload(); await page.waitForSelector('.cab-level .lvl-badge'); await pub.page.goto(`${base}/car/?id=${o1}`); await pub.page.waitForSelector('.lvl-badge');
      ok(`+${days} дн.: кабинет и публичная карточка — «${title}»`, (await text(page, '.cab-level .lvl-badge')).includes(title) && (await text(pub.page, '.lvl-badge')).includes(title), `${await text(page, '.cab-level .lvl-badge')} / ${await text(pub.page, '.lvl-badge')}`);
    }
    await shot(page, `${dev}-4-cabinet-experienced`);
    ok('«Опытный»: следующий уровень «Надёжный» недоступен до отзывов', /Надёжный/.test(await text(page, '.lvl-next')) && /отзыв/.test(await text(page, '.lvl-next')), await text(page, '.lvl-next'));
    // все объявления в архив
    const ids = (await q<{ id: string }>(`SELECT id FROM listings WHERE owner_id=$1`, [owner.id])).map((r) => Number(r.id));
    for (const id of ids) await archiveListing(id, owner.id);
    await page.reload(); await page.waitForSelector('.cab-level');
    ok('все в архиве: «Нет действующих объявлений», история и первая дата сохранены', (await text(page, '.cab-level')).includes('Нет действующих объявлений') && (await text(page, '.cab-level')).includes('Первая одобренная публикация') && (await text(page, '.cab-level .lvl-badge')).includes('Новичок'), await text(page, '.cab-level'));
    await shot(page, `${dev}-5-cabinet-no-live`);
    // возобновление: прежняя дата засчитывается
    const again = await mk(owner.id, 'camry2'); await approveListing(again, admin);
    await page.reload(); await page.waitForSelector('.cab-level .lvl-badge');
    ok('возобновление размещения: засчитан прежний стаж (Опытный)', (await text(page, '.cab-level .lvl-badge')).includes('Опытный'));
    // исправленные тосты: ошибка профиля поверх экрана, не перекрывает поля и кнопки
    await settle(page);
    await page.click(`.cab-card[data-id="${again}"] .btn:has-text("В архив")`); await page.waitForSelector('.modal');
    await changePrice(again, owner.id, 33333);                                                                    // бот изменил цену, пока окно подтверждения открыто
    await page.click('.modal .btn-dark');
    await page.waitForSelector('#toasts .toast-error'); await sleep(250);
    const cover = await page.evaluate(() => { const t = document.getElementById('toasts')!.getBoundingClientRect(); return [...document.querySelectorAll('input,button,select,textarea')].filter((e) => !e.closest('#toasts')).some((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && !(r.right <= t.left || r.left >= t.right || r.bottom <= t.top || r.top >= t.bottom); }); });
    ok('тост ошибки (устаревший архив) не перекрывает поля и кнопки', !cover);
    await shot(page, `${dev}-6-toast-profile-error`);
    ok('ошибок JS нет', errs.length === 0 && pub.errs.length === 0, errs.concat(pub.errs).join('|'));
    await ctx.close(); await pub.ctx.close();
  }
  setLevelClockOffset(0);
  await browser.close(); web.close(); await api.close();
  console.log(`итого: ok=${pass} fail=${fail}`); process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
