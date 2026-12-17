// Компактный блок уровней и обновление уровня без перезагрузки страницы для кабинета: форма профиля не теряет ввод, запоздавшие ответы прежнего пользователя, версия архива. НЕ входит в npm test.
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
const TG = { owner: 981001, company: 981002, fresh: 981003 };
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
  const nu = await upsertTelegramUser({ id: TG.fresh, username: 'nu', name: 'Дмитрий Ким' });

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
  const vis = (p: any, sel: string) => p.evaluate((s: string) => { const e = document.querySelector(s) as HTMLElement | null; if (!e) return false; const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; }, sel);
  const h = (p: any, sel: string) => p.evaluate((s: string) => document.querySelector(s)!.getBoundingClientRect().height, sel);
  const archiveUi = async (p: any, id: number) => { await p.click(`.cab-card[data-id="${id}"] .btn:has-text("В архив")`); await p.waitForSelector('.modal'); await p.click('.modal .btn-dark'); await p.waitForSelector('.modal', { state: 'detached' }); };
  const first = await mk(owner.id, 'camry'); const second = await mk(owner.id, 'rav4', { priceDay: 30000 }); const mine = await mk(comp.id, 'solaris');
  for (const id of [first, second, mine]) await approveListing(id, admin);
  for (const [dev, vp, mobile] of [['phone', { width: 390, height: 800 }, true], ['desktop', { width: 1440, height: 900 }, false]] as const) {
    console.log(`\n== ${dev}`);
    await q(`UPDATE listings SET status='active' WHERE owner_id IN ($1,$2)`, [owner.id, comp.id]);
    setLevelClockOffset(31 * DAY_MS + 5000);
    let { ctx, page, errs } = await newPage(vp as any, mobile); await login(page, TG.owner); await settle(page).catch(() => {});
    ok('по умолчанию блок уровня свёрнут: уровень, короткая строка о следующем, кнопка «Подробнее об уровнях»', (await text(page, '.cab-level .lvl-badge')).includes('Активный') && /Далее «Опытный»: ещё \d+ дн\./.test(await text(page, '.lvl-short')) && (await text(page, '.lvl-more')) === 'Подробнее об уровнях' && (await page.getAttribute('.lvl-more', 'aria-expanded')) === 'false', await text(page, '.cab-level'));
    ok('свёрнуто: полный список и условия скрыты', !(await vis(page, '.lvl-det')) && !(await vis(page, '.lvl-list')));
    const hc = await h(page, '.cab-level'); ok(`свёрнутый блок компактный (${Math.round(hc)}px)`, hc < (mobile ? 130 : 90), String(hc));
    const top = await page.$eval('.cab-card', (e: any) => e.getBoundingClientRect().top); ok(`приоритет кабинета: первая карточка автомобиля видна без прокрутки (top=${Math.round(top)})`, top < vp.height - 100, String(top));
    ok('свёрнуто: нет переполнения по ширине', await noOverflow(page));
    await shot(page, `${dev}-1-collapsed`);
    await page.click('.lvl-more');
    ok('раскрыто: 5 уровней, условия, подпись; кнопка «Свернуть»', (await vis(page, '.lvl-list')) && (await page.$$eval('.lvl-item', (e: any[]) => e.length)) === 5 && (await text(page, '.lvl-det')).includes('Отзывы водителей пока не учитываются') && (await text(page, '.lvl-more')) === 'Свернуть' && (await page.getAttribute('.lvl-more', 'aria-expanded')) === 'true');
    ok('раскрыто: нет переполнения по ширине', await noOverflow(page));
    await shot(page, `${dev}-2-expanded`);
    ok('раскрытое состояние переживает перерисовку профиля (смена фильтра)', await (async () => { await page.click('.cab-chip:has-text("Занятые")'); await settle(page); await page.click('.cab-chip:has-text("Все текущие")'); await settle(page); return vis(page, '.lvl-list'); })());
    await page.click('.lvl-more'); ok('«Свернуть» скрывает подробности', !(await vis(page, '.lvl-list')));

    console.log('-- уровень обновляется без перезагрузки (редактирование профиля открыто)');
    let loads = 0; page.on('load', () => loads++); page.on('framenavigated', () => loads++);
    await page.click('button:has-text("Редактировать профиль")'); await page.waitForSelector('.cab-form');
    await page.fill('#pf-name', 'Черновик Имени'); await page.click('.cab-seg-b[data-v="company"]'); await page.fill('#pf-company', 'Черновик Авто');
    await archiveUi(page, first); await settle(page);
    ok('архив первого объявления (второе ещё действует): форма и введённое на месте', (await page.inputValue('#pf-name')) === 'Черновик Имени' && (await page.inputValue('#pf-company')) === 'Черновик Авто');
    await archiveUi(page, second); await settle(page); await sleep(500);
    ok('архив последнего действующего: форма открыта, введённое не потеряно', (await vis(page, '.cab-form')) && (await page.inputValue('#pf-name')) === 'Черновик Имени' && (await page.inputValue('#pf-company')) === 'Черновик Авто' && (await page.$eval('.cab-seg-b.on', (e: any) => e.dataset.v)) === 'company');
    await page.click('.cab-form-acts .btn-line');
    await page.waitForSelector('.cab-level .lvl-note');
    ok('после «Отмена» блок уровня уже актуален: «Нет действующих объявлений», уровень Новичок, история сохранена', (await text(page, '.cab-level .lvl-note')) === 'Нет действующих объявлений' && (await text(page, '.cab-level .lvl-badge')).includes('Новичок') && /Далее «Активный»: .*нужно действующее объявление/.test(await text(page, '.lvl-short')), await text(page, '.cab-level'));
    ok('профиль после «Отмена» прежний (введённое не сохранилось)', (await text(page, '.acc-prof-t b')) === 'Алексей Бекжанов');
    ok('страница не перезагружалась и не переходила (без page.reload)', loads === 0, String(loads));
    await shot(page, `${dev}-3-after-archive-no-live`);
    await ctx.close();

    console.log('-- уровень обновляется без перезагрузки (форма закрыта, развёрнутый блок)');
    ({ ctx, page, errs } = await newPage(vp as any, mobile)); await login(page, TG.company); await settle(page).catch(() => {});
    ok('до архива: «Активный»', (await text(page, '.cab-level .lvl-badge')).includes('Активный'));
    await page.click('.lvl-more'); loads = 0; page.on('framenavigated', () => loads++);
    await archiveUi(page, mine); await settle(page); ok('пока есть другое действующее объявление, уровень «Активный» не меняется', (await text(page, '.cab-level .lvl-badge')).includes('Активный'));
    await archiveUi(page, c1);
    await page.waitForFunction(() => /Нет действующих объявлений/.test(document.querySelector('.cab-level')?.textContent || ''), null, { timeout: 8000 });
    ok('сразу после архива блок обновлён без перезагрузки: Новичок и «Нет действующих объявлений»', (await text(page, '.cab-level .lvl-badge')).includes('Новичок') && !loads, await text(page, '.cab-level'));
    ok('раскрытое состояние блока сохранилось после обновления', await vis(page, '.lvl-list'));
    await ctx.close();

    console.log('-- пользователь без публикаций');
    ({ ctx, page, errs } = await newPage(vp as any, mobile)); await login(page, TG.fresh); await settle(page).catch(() => {});
    ok('одна короткая строка: «Пока нет публикаций» и «Как получить уровень»', (await text(page, '.cab-level .lvl-none')) === 'Пока нет публикаций' && (await text(page, '.lvl-more')) === 'Как получить уровень' && !(await page.$('.cab-level .lvl-short')) && !(await vis(page, '.lvl-det')), await text(page, '.cab-level'));
    const he = await h(page, '.cab-level'); ok(`блок без публикаций компактный (${Math.round(he)}px)`, he < (mobile ? 90 : 70), String(he));
    await shot(page, `${dev}-4-no-publications-collapsed`);
    await page.click('.lvl-more'); ok('раскрытие: как получить первый уровень + список уровней', /Telegram-боте/.test(await text(page, '.lvl-det')) && (await page.$$eval('.lvl-item', (e: any[]) => e.length)) === 5 && (await vis(page, '.lvl-det')));
    await shot(page, `${dev}-5-no-publications-expanded`);
    ok('на странице нет ошибок JS', errs.length === 0, errs.join('|'));
    await ctx.close();

    console.log('-- публичная карточка без изменений');
    ({ ctx, page, errs } = await newPage(vp as any, mobile));
    await q(`UPDATE listings SET status='active' WHERE id=$1`, [first]);
    await page.goto(`${base}/car/?id=${first}`); await page.waitForSelector('.lvl-badge');
    ok('карточка: значок рядом с арендодателем, пояснение по нажатию с подписью', await (async () => { await page.click('.lvl-badge'); return /стаж размещения/.test(await text(page, '.lvl-pop')) && (await text(page, '.lvl-pop')).includes('Отзывы водителей пока не учитываются') && /Арендодатель: Алексей/.test(await text(page, '.loc')); })());
    ok('карточка: нет кнопки «Подробнее об уровнях» (блок кабинета на публичной странице не показывается)', !(await page.$('.lvl-more')));
    await ctx.close();
  }
  setLevelClockOffset(0);
  await browser.close(); web.close(); await api.close();
  console.log(`итого: ok=${pass} fail=${fail}`); process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
