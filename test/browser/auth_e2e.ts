// Браузерная проверка входа и кабинета в настоящем Chrome. НЕ входит в npm test (нужны Chrome и playwright-core).
// Telegram имитируется: «нажатие числа в боте» = confirmChallengeByBot на тестовой БД. Сеть наружу не используется, t.me перехватывается.
// Запуск: PLAYWRIGHT_CORE=/путь/playwright-core CHROME=/usr/bin/google-chrome SHOTS=/tmp/shots NODE_ENV=test npx tsx test/browser/auth_e2e.ts
import '../env.js';
import http from 'node:http';
import { readFileSync, existsSync, statSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { config } from '../../src/config.js';
import { q } from '../../src/db.js';
import { buildServer } from '../../src/api/server.js';
import { createCarListing, upsertTelegramUser } from '../../src/services/listings.js';
import { approveListing } from '../../src/services/moderation.js';
import { confirmChallengeByBot } from '../../src/services/telegramLogin.js';
import { car, makeAdmin, resetDb } from '../helpers.js';

config.botToken = '123456:FAKE_E2E'; config.botUsername = 'taxirent_test_bot';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const SITE = path.resolve(new URL('../../site', import.meta.url).pathname);
const SHOTS = process.env.SHOTS || '/tmp/taxirent-shots'; mkdirSync(SHOTS, { recursive: true });
let pass = 0, fail = 0;
const ok = (name: string, cond: boolean, extra = '') => { cond ? pass++ : fail++; console.log(`  [${cond ? 'ok' : 'FAIL'}] ${name}${cond ? '' : ' ' + extra}`); };
const OWNER = 970001, EMPTY = 970002, XSS = 970003;

async function main() {
  await resetDb();
  const admin = await makeAdmin();
  const owner = await upsertTelegramUser({ id: OWNER, username: 'own_e2e', name: 'Алексей Бекжанов' });
  await upsertTelegramUser({ id: EMPTY, username: 'empty_e2e', name: 'Мария' });
  await upsertTelegramUser({ id: XSS, username: 'xss_e2e', name: '<img src=x onerror=window.__xss=1>Очень длинное имя пользователя для проверки обрезки' });
  const l1 = await createCarListing(owner.id, car({ model: 'camry', contactPhone: '+77010000000' })); await approveListing(l1, admin.user.id);
  const l2 = await createCarListing(owner.id, car({ model: 'rav4', make: 'toyota', year: 2022, priceWeek: 120000 })); await q(`UPDATE listings SET price_day=NULL WHERE id=$1`, [l2]); // на модерации, цена только за неделю
  await q(`INSERT INTO photos (listing_id, tg_file_id, position) VALUES ($1,'FID',0)`, [l2]);
  const usersBefore = (await q('SELECT count(*)::int n FROM users'))[0].n, listBefore = (await q('SELECT count(*)::int n FROM listings'))[0].n;

  const api = buildServer(); await api.listen({ port: 0, host: '127.0.0.1' });
  const apiPort = (api.server.address() as any).port;
  // Управляемый порядок завершения запросов: «ворота» на прокси между браузером и API.
  //  mode 'req' — запрос удерживается ДО отправки на сервер; 'res' — сервер отвечает сразу (эффекты уже применены), а ответ с Set-Cookie
  //  уходит в браузер только по release(). Ответ применяет настоящий cookie jar Chrome — ровно в момент доставки.
  type Gate = { re: RegExp; mode: 'req' | 'res'; when?: (req: http.IncomingMessage) => boolean | Promise<boolean>; used: boolean; arrived: Promise<void>; arrive: () => void; released: Promise<void>; release: () => void; aborted: boolean; delivered: boolean };
  const gates: Gate[] = [];
  const hold = (re: RegExp, mode: 'req' | 'res' = 'res', when?: Gate['when']): Gate => {
    const g: any = { re, mode, when, used: false, aborted: false, delivered: false };
    g.arrived = new Promise<void>((r) => { g.arrive = r; }); g.released = new Promise<void>((r) => { g.release = r; });
    gates.push(g); return g;
  };
  const web = http.createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    if (u.pathname.startsWith('/api/')) {
      const chunks: Buffer[] = []; req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        let gate: Gate | undefined;
        for (const g of gates) {                                    // «ворота» занимает первый подходящий запрос; условие when проверяется в момент прихода запроса
          if (g.used || !g.re.test(u.pathname) || req.method !== 'POST') continue;
          g.used = true; if (g.when && !(await g.when(req))) { g.used = false; continue; }
          gate = g; break;
        }
        if (gate) { gate.used = true; res.on('close', () => { if (!res.writableFinished) gate.aborted = true; }); gate.arrive(); }
        if (gate?.mode === 'req') await gate.released;
        const pr = http.request({ host: '127.0.0.1', port: apiPort, path: req.url, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${apiPort}` } }, async (r) => {
          const out: Buffer[] = []; r.on('data', (c) => out.push(c));
          r.on('end', async () => {
            if (gate?.mode === 'res') await gate.released;
            if (gate && !res.destroyed && !res.writableEnded) gate.delivered = true;
            if (res.destroyed || res.writableEnded) return;
            res.writeHead(r.statusCode!, r.headers); res.end(Buffer.concat(out));
          });
        });
        pr.on('error', () => { if (!res.destroyed) { res.writeHead(502); res.end('{}'); } });
        pr.end(Buffer.concat(chunks));
      });
      return;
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
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  async function newPage(vp: { width: number; height: number }, mobile = false) {
    const ctx = await browser.newContext({ viewport: vp, isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1 });
    await ctx.addInitScript('window.__name = (f) => f;');          // tsx/esbuild подмешивает __name в функции, исполняемые в странице
    const page = await ctx.newPage(); const errs: string[] = [];
    page.on('pageerror', (e: any) => errs.push(String(e)));
    page.on('console', (m: any) => { if (m.type() === 'error') errs.push(m.text()); });
    await page.route('https://t.me/**', (r: any) => r.fulfill({ status: 200, contentType: 'text/html', body: 'tg stub' }));
    return { ctx, page, errs };
  }
  const BAD_TEXT = /\bnull\b|\bundefined\b|\bNaN\b|\[object/;
  const modalText = async (page: any) => (await page.evaluate(() => (document.querySelector('.modal') as any)?.innerText ?? '')) as string;
  const sessionOf = (page: any) => page.evaluate(() => fetch('/api/web/session', { credentials: 'same-origin', cache: 'no-store' }).then((r) => r.json()));
  const latestPending = async () => (await q<{ id: string }>(`SELECT id FROM auth_challenges WHERE status='pending' ORDER BY created_at DESC LIMIT 1`))[0].id;
  const noHScroll = (page: any) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  async function login(page: any, tg: number, shot?: string) {
    await page.click('#hdr-auth [data-login]');
    await page.waitForSelector('.modal');
    if (shot) await page.screenshot({ path: `${SHOTS}/${shot}-modal.png` });
    await page.click('.modal .btn-y');
    await page.waitForSelector('.matchnum');
    const num = Number(await page.textContent('.matchnum'));
    const id = (await q<{ id: string }>(`SELECT id FROM auth_challenges WHERE status='pending' ORDER BY created_at DESC LIMIT 1`))[0].id;
    if (shot) await page.screenshot({ path: `${SHOTS}/${shot}-wait.png` });
    const r = await confirmChallengeByBot(id, tg, num);
    await page.waitForSelector('#prof-btn', { timeout: 15000 });
    return { num, id, r };
  }

  // ───── десктоп 1440 ─────
  console.log('\n== десктоп 1440×900');
  let { ctx, page, errs } = await newPage({ width: 1440, height: 900 });
  await page.goto(base + '/'); await page.waitForSelector('#hdr-auth [data-login]');
  await page.screenshot({ path: `${SHOTS}/desktop-home-before-login.png` });
  ok('«Войти» в шапке главной, кнопка «Разместить авто» на месте', (await page.isVisible('#hdr-auth [data-login]')) && (await page.isVisible('.hdr-cta')));
  // модальное окно: Escape, ✕, фокус
  await page.click('#hdr-auth [data-login]'); await page.waitForSelector('.modal');
  ok('текст окна и кнопка', (await page.textContent('.modal')).includes('Войдите, чтобы размещать автомобили и управлять своими объявлениями.') && (await page.textContent('.modal')).includes('При первом входе аккаунт создастся автоматически.') && (await page.textContent('.modal .btn-y')).includes('Войти через Telegram'));
  ok('фокус внутри окна', await page.evaluate(() => !!document.activeElement && !!document.activeElement.closest('.modal')));
  await page.keyboard.press('Escape'); ok('Escape закрывает окно', (await page.$('.modal')) === null);
  await page.click('#hdr-auth [data-login]'); await page.click('.modal-x'); ok('✕ закрывает окно', (await page.$('.modal')) === null);
  ok('фокус возвращён на кнопку', await page.evaluate(() => document.activeElement?.hasAttribute('data-login') ?? false));
  // двойной клик не создаёт второй challenge
  await page.click('#hdr-auth [data-login]'); await page.waitForSelector('.modal');
  const before = (await q('SELECT count(*)::int n FROM auth_challenges'))[0].n;
  await page.dblclick('.modal .btn-y'); await page.waitForSelector('.matchnum');
  ok('двойной клик: создан один challenge', (await q('SELECT count(*)::int n FROM auth_challenges'))[0].n === before + 1);
  ok('число до перехода в Telegram, ссылка на бота', /^\d{2}$/.test((await page.textContent('.matchnum')).trim()) && (await page.getAttribute('.modal a.btn-y', 'href')).startsWith('https://t.me/taxirent_test_bot?start='));
  const waitTxt = await page.textContent('.modal');
  ok('экран ожидания: все тексты', ['Подтвердите вход в Telegram', 'Откройте бота TaxiRent и выберите это число, чтобы подтвердить вход.', 'Ожидаем подтверждения…', 'Отменить', 'Открыть Telegram', 'Осталось'].every((t) => waitTxt.includes(t)), waitTxt);
  // отмена: старый challenge больше ничего не выдаёт
  const cid = (await q<{ id: string }>(`SELECT id FROM auth_challenges WHERE status='pending' ORDER BY created_at DESC LIMIT 1`))[0].id;
  const numCancel = Number(await page.textContent('.matchnum'));
  await page.click('.modal .btn-line'); await page.waitForSelector('.modal .btn-y');
  ok('«Отменить» возвращает к началу', (await page.textContent('.modal')).includes('Вход в TaxiRent'));
  await confirmChallengeByBot(cid, OWNER, numCancel); await sleep(2500);
  ok('подтверждение отменённого входа не авторизует', (await page.$('#prof-btn')) === null && (await q(`SELECT status FROM auth_challenges WHERE id=$1`, [cid]))[0].status === 'denied');
  await page.keyboard.press('Escape');
  // успешный вход
  const L = await login(page, OWNER, 'desktop-auth');
  ok('вход: модальное окно закрыто, профиль в шапке', (await page.$('.modal')) === null && (await page.textContent('#prof-btn')).includes('Алексей'));
  ok('без телефона в шапке', !(await page.textContent('.hdr')).includes('+7701'));
  ok('нет дубликатов пользователей и объявлений', (await q('SELECT count(*)::int n FROM users'))[0].n === usersBefore && (await q('SELECT count(*)::int n FROM listings'))[0].n === listBefore);
  await page.screenshot({ path: `${SHOTS}/desktop-home-after-login.png` });
  const stor = await page.evaluate(() => ({ ls: Object.keys(localStorage).length, ss: Object.keys(sessionStorage).length, idb: (indexedDB as any).databases ? 0 : 0, ck: document.cookie }));
  ok('Web Storage пуст, токены недоступны JS', stor.ls === 0 && stor.ss === 0 && !/tr_at|tr_rt|tr_pc|eyJ/.test(stor.ck), JSON.stringify(stor));
  const cks = await ctx.cookies(); const byName = Object.fromEntries(cks.map((c: any) => [c.name, c]));
  ok('cookie tr_at/tr_rt HttpOnly, Strict, без Domain-расширения', byName.tr_at?.httpOnly && byName.tr_rt?.httpOnly && byName.tr_at.sameSite === 'Strict' && byName.tr_rt.path === '/api/web/auth' && byName.tr_at.path === '/api', JSON.stringify(cks.map((c: any) => [c.name, c.httpOnly, c.path])));
  // перезагрузка и навигация
  await page.reload(); await page.waitForSelector('#prof-btn'); ok('сессия после перезагрузки', true);
  await page.goto(base + '/cars/?city=almaty'); await page.waitForSelector('#prof-btn'); ok('профиль в каталоге', true);
  const href = await page.getAttribute('.card', 'href').catch(() => null); if (href) { await page.goto(base + href); await page.waitForSelector('#prof-btn'); ok('профиль на карточке авто', true); }
  await page.goto(base + '/account/'); await page.waitForSelector('.cab-card');
  const cards = await page.$$eval('.cab-card', (n: any[]) => n.map((c) => c.textContent));
  ok('кабинет: оба своих объявления, без дублей', cards.length === 2, JSON.stringify(cards));
  const txt = await page.textContent('#account');
  ok('кабинет: тексты и статусы', txt.includes('Личный кабинет') && txt.includes('Мои объявления') && txt.includes('Свободна') && txt.includes('На модерации') && txt.includes('Вход: Telegram') && txt.includes('Алексей Бекжанов'), txt);
  ok('цена в нужном периоде (неделя)', txt.includes('в неделю') && txt.includes('в сутки'));
  ok('ссылка на публичную карточку только у опубликованного', (await page.$$eval('.cab-acts a[href^="/car/"]', (n: any[]) => n.map((a) => a.getAttribute('href')))).join() === `/car/?id=${l1}`);
  ok('нет горизонтального скролла в кабинете', await noHScroll(page));
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${SHOTS}/desktop-account-with-listings.png`, fullPage: true });
  // выход
  await page.click('#prof-btn'); await page.click('#prof-menu button');
  await page.waitForSelector('.acc-empty button');
  ok('выход: кабинет показывает вход, данных нет', !(await page.textContent('#account')).includes('Camry') && (await page.$('.cab-card')) === null);
  await page.goBack().catch(() => {}); await page.goto(base + '/'); await page.goBack(); await page.waitForTimeout(800);
  ok('после выхода и «назад» приватных данных нет', (await page.$('.cab-card')) === null);
  ok('после выхода cookie удалены', (await ctx.cookies()).filter((c: any) => /^tr_(at|rt|s)$/.test(c.name)).length === 0);
  ok('нет ошибок JS в консоли (без учёта 401 ресурсов)', errs.filter((e) => !/401|Failed to load resource/.test(e)).length === 0, errs.join('|'));
  await ctx.close();

  // ───── пустой кабинет и безопасный вывод имени ─────
  console.log('\n== пустой кабинет, XSS');
  ({ ctx, page, errs } = await newPage({ width: 1440, height: 900 }));
  await page.goto(base + '/account/'); await page.waitForSelector('.acc-empty button');
  await page.screenshot({ path: `${SHOTS}/desktop-account-anon.png` });
  ok('аноним: приглашение войти, объявлений нет', (await page.textContent('#account')).includes('Войдите') && (await page.$('.cab-card')) === null);
  await page.click('.acc-empty button'); await page.waitForSelector('.modal'); await page.click('.modal .btn-y'); await page.waitForSelector('.matchnum');
  { const n = Number(await page.textContent('.matchnum')); const id = (await q<{ id: string }>(`SELECT id FROM auth_challenges WHERE status='pending' ORDER BY created_at DESC LIMIT 1`))[0].id; await confirmChallengeByBot(id, EMPTY, n); }
  await page.waitForSelector('.acc-prof', { timeout: 15000 });
  ok('вход прямо из кабинета обновляет страницу (без перехода)', page.url().endsWith('/account/'));
  ok('пустой кабинет: текст и «Разместить авто»', (await page.textContent('#account')).includes('У вас пока нет объявлений') && (await page.textContent('#account')).includes('Разместить авто'));
  ok('чужих объявлений нет', (await page.$('.cab-card')) === null);
  await page.screenshot({ path: `${SHOTS}/desktop-account-empty.png` });
  await ctx.close();
  ({ ctx, page, errs } = await newPage({ width: 1024, height: 800 }));
  await page.goto(base + '/'); await page.waitForSelector('[data-login]'); await login(page, XSS);
  ok('XSS: имя не исполняется и обрезано', (await page.evaluate(() => (window as any).__xss)) === undefined && (await page.$('#hdr-auth img')) === null && (await page.textContent('#prof-btn')).length < 40);
  ok('XSS: шапка 1024 без горизонтального скролла', await noHScroll(page));
  await ctx.close();

  // ───── мобильный 390 ─────
  console.log('\n== мобильный 390×844');
  ({ ctx, page, errs } = await newPage({ width: 390, height: 844 }, true));
  await page.goto(base + '/'); await page.waitForSelector('#hdr-auth [data-login]');
  ok('мобильный: «Войти» видна в шапке, нет горизонтального скролла', (await page.isVisible('#hdr-auth [data-login]')) && (await noHScroll(page)));
  await page.screenshot({ path: `${SHOTS}/mobile-home-before-login.png` });
  await page.tap('#hdr-auth [data-login]'); await page.waitForSelector('.modal');
  await page.screenshot({ path: `${SHOTS}/mobile-modal.png` });
  await page.tap('.modal .btn-y'); await page.waitForSelector('.matchnum');
  await page.screenshot({ path: `${SHOTS}/mobile-wait.png` });
  // уход в Telegram и возврат: страница «скрыта», подтверждение приходит, при возврате статус перепроверяется сразу
  const n = Number(await page.textContent('.matchnum')); const id = (await q<{ id: string }>(`SELECT id FROM auth_challenges WHERE status='pending' ORDER BY created_at DESC LIMIT 1`))[0].id;
  await confirmChallengeByBot(id, OWNER, n);
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { value: false, configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
  await page.waitForSelector('#prof-btn', { timeout: 6000 });
  ok('мобильный: после возврата из Telegram вход завершён', true);
  await page.screenshot({ path: `${SHOTS}/mobile-home-after-login.png` });
  await page.tap('#burger'); await page.waitForSelector('#mnav a[href="/account/"]');
  ok('мобильное меню: «Личный кабинет» и «Выйти»', (await page.textContent('#mnav')).includes('Выйти'));
  await page.screenshot({ path: `${SHOTS}/mobile-menu-auth.png` });
  await page.goto(base + '/account/'); await page.waitForSelector('.cab-card');
  ok('мобильный кабинет без горизонтального скролла', await noHScroll(page));
  await page.screenshot({ path: `${SHOTS}/mobile-account-with-listings.png`, fullPage: true });
  await ctx.close();
  { const c = await newPage({ width: 390, height: 844 }, true); await c.page.goto(base + '/account/'); await c.page.waitForSelector('.acc-empty button'); await c.page.screenshot({ path: `${SHOTS}/mobile-account-anon.png` }); await c.ctx.close(); }
  { const c = await newPage({ width: 390, height: 844 }, true); await c.page.goto(base + '/account/'); await c.page.waitForSelector('[data-login]'); await login(c.page, EMPTY); await c.page.waitForSelector('.acc-prof'); await c.page.screenshot({ path: `${SHOTS}/mobile-account-empty.png`, fullPage: true }); await c.ctx.close(); }

  // ───── текст окна входа: нет «null», настоящие ошибки видны ─────
  const waitDb = async (fn: () => Promise<boolean>, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(100); } return false; };
  const resetThrottle = () => q('DELETE FROM auth_throttle');         // тестовая БД: счётчик «10 входов за 10 минут с адреса» не должен скрывать сбои следующих проверок
  const arrived = (g: Gate) => Promise.race([g.arrived, sleep(9000).then(() => { throw new Error('запрос не дошёл до ворот'); })]);
  const challengeStatus = async (id: string) => (await q<{ status: string }>(`SELECT status FROM auth_challenges WHERE id=$1`, [id]))[0]?.status;
  const sessionRevoked = async (challengeId: string) => (await q<{ r: boolean }>(`SELECT (s.revoked_at IS NOT NULL) AS r FROM auth_sessions s JOIN auth_challenges c ON c.session_id=s.id WHERE c.id=$1`, [challengeId]))[0]?.r === true;
  const tap = (pg: any, mob: boolean, sel: string) => (mob ? pg.tap(sel) : pg.click(sel));
  const expectUser = async (pg: any, name: string, label: string) => {
    const se = await sessionOf(pg);
    ok(`${label}: /api/web/session → ${name}`, se.authenticated === true && se.user?.name === name, JSON.stringify(se));
    await pg.reload(); await pg.waitForSelector('#prof-btn', { timeout: 10000 });
    ok(`${label}: после повторной загрузки страницы в шапке «${name.split(' ')[0]}»`, (await pg.textContent('#prof-btn')).includes(name.split(' ')[0]));
  };
  /** Открыть окно (если не открыто), начать вход, вернуть id попытки и число. */
  const beginAttempt = async (pg: any) => {
    if (!(await pg.$('.modal'))) await pg.click('#hdr-auth [data-login]');
    await pg.waitForSelector('.modal .btn-y'); await pg.click('.modal .btn-y'); await pg.waitForSelector('.matchnum');
    return { id: await latestPending(), num: Number(await pg.textContent('.matchnum')) };
  };
  const confirmAs = async (id: string, tg: number, num: number) => (await confirmChallengeByBot(id, tg, num)).result === 'confirmed';
  const ctxCookieNames = async (c: any) => (await c.cookies()).map((x: any) => x.name as string);

  console.log('\n== окно входа: текст без «null», показ настоящих ошибок');
  for (const [label, vp, mob] of [['desktop', { width: 1440, height: 900 }, false], ['mobile', { width: 390, height: 844 }, true]] as const) {
    await resetThrottle();
    const c = await newPage(vp, mob); const pg = c.page;
    await pg.goto(base + '/'); await pg.waitForSelector('#hdr-auth [data-login]');
    await tap(pg, mob, '#hdr-auth [data-login]'); await pg.waitForSelector('.modal');
    let t = await modalText(pg);
    ok(`${label}: старт — нет «null»/«undefined», блока ошибки нет, кнопка и подписи на месте`, !BAD_TEXT.test(t) && (await pg.$('.modal-err')) === null && t.includes('Вход в TaxiRent') && t.includes('Войти через Telegram') && t.includes('При первом входе аккаунт создастся автоматически.'), t);
    await pg.screenshot({ path: `${SHOTS}/${label}-login-start.png` });
    const errs2: [string, (r: any) => any, string][] = [
      ['сервер недоступен 503', (r) => r.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"telegram_auth_unavailable"}' }), 'Вход через Telegram сейчас недоступен'],
      ['слишком много попыток 429', (r) => r.fulfill({ status: 429, contentType: 'application/json', body: '{"error":"rate_limited"}' }), 'Слишком много попыток входа'],
      ['обрыв сети', (r) => r.abort('failed'), 'Нет соединения с сервером'],
      ['ошибка 500', (r) => r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"x"}' }), 'Не удалось выполнить вход'],
    ];
    for (const [name, handler, expectTxt] of errs2) {
      await pg.route('**/api/web/auth/challenge', handler);
      await tap(pg, mob, '.modal .btn-y'); await pg.waitForFunction((x: string) => (document.querySelector('.modal-err')?.textContent ?? '').includes(x), expectTxt, { timeout: 8000 });
      t = await modalText(pg);
      ok(`${label}: ошибка «${name}» показана настоящим текстом, без «null»`, (await pg.textContent('.modal-err')).includes(expectTxt), t);
      ok(`${label}: после ошибки «${name}» в окне нет «null»/«undefined»`, !BAD_TEXT.test(t), t);
      if (name.startsWith('сервер')) await pg.screenshot({ path: `${SHOTS}/${label}-login-error.png` });
      await pg.unroute('**/api/web/auth/challenge');
    }
    await tap(pg, mob, '.modal .btn-y'); await pg.waitForSelector('.matchnum');
    t = await modalText(pg);
    ok(`${label}: ожидание — число, ссылка, отсчёт; нет «null»/«undefined»`, !BAD_TEXT.test(t) && /^\d{2}$/.test((await pg.textContent('.matchnum')).trim()) && t.includes('Открыть Telegram') && t.includes('Осталось'), t);
    await pg.screenshot({ path: `${SHOTS}/${label}-login-wait.png` });
    await tap(pg, mob, '.modal .btn-line'); await pg.waitForSelector('.modal .btn-y');
    t = await modalText(pg);
    ok(`${label}: после «Отменить» — начальный экран без «null» и без ложной ошибки`, !BAD_TEXT.test(t) && (await pg.$('.modal-err')) === null && t.includes('Вход в TaxiRent'), t);
    ok(`${label}: нет ошибок JS в консоли`, c.errs.filter((e: string) => !/401|403|429|50\d|Failed to load resource|net::ERR/.test(e)).length === 0, c.errs.join('|'));
    await c.ctx.close();
  }

  // ───── гонки отмены и немедленного повторного входа (настоящий cookie jar Chrome, управляемый порядок ответов) ─────
  console.log('\n== гонки: отмена и немедленный повтор входа');
  const MARIA = 'Мария', ALEX = 'Алексей Бекжанов';
  const cancelRe = /\/challenge\/[^/]+\/cancel$/, pollRe = /\/challenge\/[^/]+\/poll$/, chalRe = /\/api\/web\/auth\/challenge$/;
  const raw = (pg: any, url: string) => pg.evaluate((u: string) => { (window as any).__raw = fetch(u, { method: 'POST', credentials: 'same-origin', headers: { 'X-Requested-With': 'taxirent-web', 'X-Raw': '1' }, body: '{}' }).then((r) => r.status).catch(() => -1); }, url);
  const isRaw = (req: http.IncomingMessage) => !!req.headers['x-raw'];

  // Г1. Ответ ОТМЕНЫ прежней попытки доходит после создания новой
  { await resetThrottle(); const c = await newPage({ width: 1440, height: 900 }); const pg = c.page;
    await pg.goto(base + '/'); await pg.waitForSelector('#hdr-auth [data-login]');
    const A = await beginAttempt(pg);
    const gCancel = hold(cancelRe, 'res');
    await pg.click('.modal .btn-line'); await arrived(gCancel);
    ok('Г1: сервер уже отменил попытку A, ответ отмены удержан', await waitDb(async () => (await challengeStatus(A.id)) === 'denied') && !gCancel.delivered);
    const B = await beginAttempt(pg);
    ok('Г1: создана новая попытка B (cookie B выдана)', B.id !== A.id && (await ctxCookieNames(c.ctx)).includes('tr_pc_' + B.id));
    gCancel.release(); await waitDb(async () => gCancel.delivered); await sleep(300);
    const names = await ctxCookieNames(c.ctx);
    ok('Г1: поздний ответ отмены A дошёл, cookie попытки B уцелела', gCancel.delivered && names.includes('tr_pc_' + B.id), names.join());
    ok('Г1: B подтверждена в боте', await confirmAs(B.id, EMPTY, B.num));
    await pg.waitForSelector('#prof-btn', { timeout: 15000 });
    ok('Г1: окно не показало «время истекло» (опрос B не сломан)', (await pg.$('.modal')) === null);
    await expectUser(pg, MARIA, 'Г1'); await c.ctx.close(); }

  // Г2. Опрос прежней попытки: (а) клиент обрывает его; (б) «забытый» опрос доходит после новой попытки и приносит denied с Set-Cookie
  { await resetThrottle(); const c = await newPage({ width: 1440, height: 900 }); const pg = c.page;
    await pg.goto(base + '/'); await pg.waitForSelector('#hdr-auth [data-login]');
    const A = await beginAttempt(pg);
    const gPoll = hold(pollRe, 'req');                                  // следующий опрос клиента удерживается до отправки на сервер
    await arrived(gPoll);
    await pg.click('.modal .btn-line');
    ok('Г2а: сервер отменил A', await waitDb(async () => (await challengeStatus(A.id)) === 'denied'));
    const B = await beginAttempt(pg);
    gPoll.release(); await sleep(500);
    ok('Г2а: клиент оборвал устаревший опрос — ответ в браузер не доставлен', gPoll.aborted && !gPoll.delivered);
    ok('Г2а: cookie попытки B на месте', (await ctxCookieNames(c.ctx)).includes('tr_pc_' + B.id));
    ok('Г2а: B подтверждена и вход завершён', await confirmAs(B.id, EMPTY, B.num)); await pg.waitForSelector('#prof-btn', { timeout: 15000 });
    await expectUser(pg, MARIA, 'Г2а'); await c.ctx.close(); }
  { await resetThrottle(); const c = await newPage({ width: 1440, height: 900 }); const pg = c.page;
    await pg.goto(base + '/'); await pg.waitForSelector('#hdr-auth [data-login]');
    const A = await beginAttempt(pg);
    const gRaw = hold(pollRe, 'req', isRaw);                            // «забытый» опрос A (не из клиента: оборвать его некому), удержан до отправки
    await raw(pg, `/api/web/auth/challenge/${A.id}/poll`); await arrived(gRaw);
    await pg.click('.modal .btn-line'); ok('Г2б: сервер отменил A', await waitDb(async () => (await challengeStatus(A.id)) === 'denied'));
    const B = await beginAttempt(pg);
    gRaw.release(); const rawStatus = await pg.evaluate(() => (window as any).__raw); await sleep(300);
    ok('Г2б: запоздавший опрос A дошёл как denied и применил свой Set-Cookie', gRaw.delivered && rawStatus === 200);
    ok('Г2б: cookie попытки B уцелела (стёрта могла быть только cookie A)', (await ctxCookieNames(c.ctx)).includes('tr_pc_' + B.id), (await ctxCookieNames(c.ctx)).join());
    ok('Г2б: B подтверждена и вход завершён', await confirmAs(B.id, EMPTY, B.num)); await pg.waitForSelector('#prof-btn', { timeout: 15000 });
    await expectUser(pg, MARIA, 'Г2б'); await c.ctx.close(); }

  // Г3. Попытка A успела получить сессию (ответ опроса не дошёл), её отмена и опрос задержаны, новый вход B завершён, затем приходят старые ответы
  { await resetThrottle(); const c = await newPage({ width: 1440, height: 900 }); const pg = c.page;
    await pg.goto(base + '/'); await pg.waitForSelector('#hdr-auth [data-login]');
    const A = await beginAttempt(pg);
    const gPollA = hold(pollRe, 'res', async () => (await challengeStatus(A.id)) === 'confirmed');   // первый опрос ПОСЛЕ подтверждения: сервер выдаст сессию, ответ удержан
    ok('Г3: A подтверждена в боте', await confirmAs(A.id, OWNER, A.num));
    await arrived(gPollA);
    ok('Г3: сервер выдал сессию A (challenge потреблён), ответ с cookie удержан', await waitDb(async () => (await challengeStatus(A.id)) === 'consumed') && !gPollA.delivered);
    const gCancelA = hold(cancelRe, 'res');
    await pg.click('.modal .btn-line'); await arrived(gCancelA);
    ok('Г3: сервер отозвал сессию A при отмене, ответ отмены удержан', await waitDb(() => sessionRevoked(A.id)) && !gCancelA.delivered);
    ok('Г3: до новых ответов в браузере нет cookie сессии', !(await ctxCookieNames(c.ctx)).includes('tr_at'));
    const B = await beginAttempt(pg);
    ok('Г3: B подтверждена в боте', await confirmAs(B.id, EMPTY, B.num)); await pg.waitForSelector('#prof-btn', { timeout: 15000 });
    await expectUser(pg, MARIA, 'Г3 до поздних ответов');
    gPollA.release(); gCancelA.release(); await waitDb(async () => gCancelA.delivered); await sleep(500);
    ok('Г3: ответ опроса A оборван клиентом и не доставлен', gPollA.aborted && !gPollA.delivered);
    ok('Г3: поздний ответ отмены A доставлен', gCancelA.delivered);
    const n3 = await ctxCookieNames(c.ctx);
    ok('Г3: cookie сессии B (tr_at, tr_rt, tr_s) на месте после поздних ответов', ['tr_at', 'tr_rt', 'tr_s'].every((k) => n3.includes(k)), n3.join());
    await expectUser(pg, MARIA, 'Г3 после поздних ответов');
    ok('Г3: серверная сессия A отозвана, сессия B жива', (await sessionRevoked(A.id)) && (await sessionOf(pg)).authenticated === true);
    await c.ctx.close(); }

  // Г4. Ответ на СОЗДАНИЕ прежней попытки: (а) клиент обрывает; (б) «забытый» запрос доходит позже
  { await resetThrottle(); const c = await newPage({ width: 1440, height: 900 }); const pg = c.page;
    await pg.goto(base + '/'); await pg.waitForSelector('#hdr-auth [data-login]');
    await pg.click('#hdr-auth [data-login]'); await pg.waitForSelector('.modal .btn-y');
    const before = (await q('SELECT count(*)::int n FROM auth_challenges'))[0].n;
    const gCh = hold(chalRe, 'res');
    await pg.click('.modal .btn-y'); await arrived(gCh);
    ok('Г4а: сервер создал попытку A, ответ удержан', await waitDb(async () => (await q('SELECT count(*)::int n FROM auth_challenges'))[0].n === before + 1));
    await pg.click('.modal-x'); await pg.waitForSelector('.modal', { state: 'detached' });       // окно закрыто: клиент обрывает запрос
    const B = await beginAttempt(pg);
    gCh.release(); await sleep(500);
    ok('Г4а: клиент оборвал устаревший запрос создания — ответ не доставлен', gCh.aborted && !gCh.delivered);
    ok('Г4а: cookie попытки B на месте', (await ctxCookieNames(c.ctx)).includes('tr_pc_' + B.id));
    ok('Г4а: B подтверждена и вход завершён', await confirmAs(B.id, EMPTY, B.num)); await pg.waitForSelector('#prof-btn', { timeout: 15000 });
    await expectUser(pg, MARIA, 'Г4а'); await c.ctx.close(); }
  { await resetThrottle(); const c = await newPage({ width: 1440, height: 900 }); const pg = c.page;
    await pg.goto(base + '/'); await pg.waitForSelector('#hdr-auth [data-login]');
    await pg.click('#hdr-auth [data-login]'); await pg.waitForSelector('.modal .btn-y');
    const gRaw = hold(chalRe, 'res', isRaw);
    await raw(pg, '/api/web/auth/challenge'); await arrived(gRaw);
    const B = await beginAttempt(pg);
    gRaw.release(); const st = await pg.evaluate(() => (window as any).__raw); await sleep(300);
    const nm = await ctxCookieNames(c.ctx);
    ok('Г4б: запоздавший ответ создания дошёл (201) и поставил СВОЮ cookie, cookie B не заменена', gRaw.delivered && st === 201 && nm.includes('tr_pc_' + B.id) && nm.filter((x: string) => x.startsWith('tr_pc_')).length === 2, nm.join());
    ok('Г4б: B подтверждена и вход завершён', await confirmAs(B.id, EMPTY, B.num)); await pg.waitForSelector('#prof-btn', { timeout: 15000 });
    await expectUser(pg, MARIA, 'Г4б'); await c.ctx.close(); }

  // Г5. Повторная проверка: второй пользователь не получает чужую сессию при перекрёстных ответах
  { await resetThrottle(); const c = await newPage({ width: 1440, height: 900 }); const pg = c.page;
    await pg.goto(base + '/'); await pg.waitForSelector('#hdr-auth [data-login]');
    const A = await beginAttempt(pg);
    ok('Г5: A подтверждена владельцем в боте, но «Отменить» нажато раньше, чем клиент опросил', await confirmAs(A.id, OWNER, A.num));
    await pg.click('.modal .btn-line'); await sleep(2600);
    ok('Г5: подтверждение отменённой попытки не авторизует (сессии нет)', (await sessionOf(pg)).authenticated === false && (await pg.$('#prof-btn')) === null);
    const B = await beginAttempt(pg); ok('Г5: B подтверждена другим пользователем', await confirmAs(B.id, EMPTY, B.num)); await pg.waitForSelector('#prof-btn', { timeout: 15000 });
    await expectUser(pg, MARIA, 'Г5');
    ok('Г5: сессия принадлежит пользователю B, а не владельцу A', !(await pg.textContent('#prof-btn')).includes('Алексей'));
    await c.ctx.close(); }

  // ───── ширины: явные проверки главной, каталога, карточки авто и кабинета — без входа и после входа ─────
  console.log('\n== ширины');
  const PAGES: [string, string][] = [['/', 'главная'], ['/cars/', 'каталог'], [`/car/?id=${l1}`, 'карточка авто'], ['/account/', 'кабинет']];
  const hdrOk = (pg: any) => pg.evaluate(() => {
    const iw = window.innerWidth, wrap = document.querySelector('.hdr .wrap');
    const vis = (e: Element | null) => { const r = e?.getBoundingClientRect(); return !!e && !!(e as HTMLElement).offsetParent && !!r && r.width > 0 && r.height > 0; };
    const clipped = wrap ? [...wrap.children].filter((e: any) => vis(e) && (e.getBoundingClientRect().right > iw + 0.5 || e.getBoundingClientRect().left < -0.5)).length : -1;
    const auth = document.querySelector('#hdr-auth [data-login], #prof-btn') as HTMLElement | null; const ar = auth?.getBoundingClientRect();
    const chan = document.querySelector('.hdr .hdr-chan') as HTMLAnchorElement | null; const cr = chan?.getBoundingClientRect();
    const cta = document.querySelector('.hdr .hdr-cta') as HTMLAnchorElement | null;
    const items = ['.logo', '.nav', '.hdr-chan', '#hdr-auth', '.hdr-cta', '.burger'].map((x) => document.querySelector('.hdr ' + x)).filter((e) => vis(e)).map((e) => e!.getBoundingClientRect());
    let overlap = 0; for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) { const p = items[i], q2 = items[j]; if (p.left < q2.right - 0.5 && q2.left < p.right - 0.5 && p.top < q2.bottom - 0.5 && q2.top < p.bottom - 0.5) overlap++; }
    const mnavCta = [...document.querySelectorAll('#mnav a.btn')].some((a) => /Разместить авто/.test(a.textContent || ''));
    return {
      sw: document.documentElement.scrollWidth, iw, clipped, overlap,
      authVisible: !!ar && ar.width > 0 && ar.left >= -0.5 && ar.right <= iw + 0.5,
      chanVisible: vis(chan) && cr!.left >= -0.5 && cr!.right <= iw + 0.5, chanText: (chan?.textContent || '').trim(), chanHref: chan?.getAttribute('href'), chanTarget: chan?.getAttribute('target'), chanRel: chan?.getAttribute('rel'),
      chanOwnRow: !!cr && !!ar && cr.top >= ar.bottom - 1, chanSameRow: !!cr && !!ar && Math.abs((cr.top + cr.bottom) / 2 - (ar.top + ar.bottom) / 2) < 24,
      oldIcon: !!document.querySelector('.hdr-tg'), ctaVisible: vis(cta), ctaText: (cta?.textContent || '').trim(), ctaHref: cta?.getAttribute('href'), mnavCta,
    };
  });
  const hdrChecks = (o: any, w: number, label: string) => {
    ok(`${label}: нет горизонтального скролла, шапка не обрезана и элементы не перекрываются`, o.sw <= o.iw && o.clipped === 0 && o.overlap === 0, JSON.stringify(o));
    ok(`${label}: «Войти»/профиль виден`, o.authVisible, JSON.stringify(o));
    ok(`${label}: «Телеграм-канал» виден без меню, ведёт на https://t.me/TaxiRent_kz`, o.chanVisible && o.chanText === 'Телеграм-канал' && o.chanHref === 'https://t.me/TaxiRent_kz' && o.chanTarget === '_blank' && /noopener/.test(o.chanRel ?? ''), JSON.stringify(o));
    ok(`${label}: значка бота нет, «Разместить авто» сохранена (${w >= 880 ? 'в шапке' : 'в меню'})`, !o.oldIcon && (w >= 880 ? o.ctaVisible && o.ctaText === 'Разместить авто' && o.ctaHref === 'https://t.me/TaxiRent_kz_bot' : o.mnavCta), JSON.stringify(o));
    ok(`${label}: ссылка ${w < 560 ? 'на отдельной строке под шапкой' : 'в одной строке с шапкой'}`, w < 560 ? o.chanOwnRow : o.chanSameRow && !o.chanOwnRow, JSON.stringify(o));
  };
  for (const w of [360, 390, 430, 768, 1024, 1366, 1440]) {
    await resetThrottle();
    const c = await newPage({ width: w, height: 800 }, w < 800); const pg = c.page;
    for (const [url, name] of PAGES) {                                // без входа
      await pg.goto(base + url);
      await pg.waitForSelector(url === '/account/' ? '.acc-empty' : '#hdr-auth [data-login]', { timeout: 10000 });
      const o = await hdrOk(pg);
      hdrChecks(o, w, `${w}px, ${name}, без входа`);
      if (name === 'главная' && [360, 768, 1024, 1440].includes(w)) await pg.screenshot({ path: `${SHOTS}/header-${w}-anon.png`, clip: { x: 0, y: 0, width: w, height: 130 } });
    }
    let logged = false;
    try { await pg.goto(base + '/'); await login(pg, OWNER); logged = true; ok(`${w}px: вход выполнен`, true); }
    catch (e) { ok(`${w}px: вход выполнен`, false, String(e).slice(0, 200)); }   // сбой входа — явный FAIL, а не пропуск
    if (logged) for (const [url, name] of PAGES) {                    // после входа
      await pg.goto(base + url);
      await pg.waitForSelector(url === '/account/' ? '.cab-card' : '#prof-btn', { timeout: 10000 });
      const o = await hdrOk(pg);
      hdrChecks(o, w, `${w}px, ${name}, после входа`);
      if (name === 'главная' && [360, 768, 1024, 1440].includes(w)) await pg.screenshot({ path: `${SHOTS}/header-${w}-auth.png`, clip: { x: 0, y: 0, width: w, height: 130 } }); ok(`${w}px, ${name}, после входа: кнопка профиля видна`, await pg.isVisible('#prof-btn'));
    }
    ok(`${w}px: нет ошибок JS в консоли`, c.errs.filter((e: string) => !/401|403|429|Failed to load resource/.test(e)).length === 0, c.errs.join('|'));
    await c.ctx.close();
  }
  await browser.close(); await api.close(); web.close();
  console.log(`\nИтого: ok=${pass} fail=${fail}`); process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
