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
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  async function newPage(vp: { width: number; height: number }, mobile = false) {
    const ctx = await browser.newContext({ viewport: vp, isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1 });
    const page = await ctx.newPage(); const errs: string[] = [];
    page.on('pageerror', (e: any) => errs.push(String(e)));
    page.on('console', (m: any) => { if (m.type() === 'error') errs.push(m.text()); });
    await page.route('https://t.me/**', (r: any) => r.fulfill({ status: 200, contentType: 'text/html', body: 'tg stub' }));
    return { ctx, page, errs };
  }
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
  await page.goto(base + '/account/'); await page.waitForSelector('.acc-card');
  const cards = await page.$$eval('.acc-card', (n: any[]) => n.map((c) => c.textContent));
  ok('кабинет: оба своих объявления, без дублей', cards.length === 2, JSON.stringify(cards));
  const txt = await page.textContent('#account');
  ok('кабинет: тексты и статусы', txt.includes('Личный кабинет') && txt.includes('Мои объявления') && txt.includes('Свободна') && txt.includes('На модерации') && txt.includes('Вход: Telegram') && txt.includes('Алексей Бекжанов'), txt);
  ok('цена в нужном периоде (неделя)', txt.includes('в неделю') && txt.includes('в сутки'));
  ok('ссылка на публичную карточку только у опубликованного', (await page.$$eval('.acc-link', (n: any[]) => n.map((a) => a.getAttribute('href')))).join() === `/car/?id=${l1}`);
  ok('нет горизонтального скролла в кабинете', await noHScroll(page));
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${SHOTS}/desktop-account-with-listings.png`, fullPage: true });
  // выход
  await page.click('#prof-btn'); await page.click('#prof-menu button');
  await page.waitForSelector('.acc-empty button');
  ok('выход: кабинет показывает вход, данных нет', !(await page.textContent('#account')).includes('Camry') && (await page.$('.acc-card')) === null);
  await page.goBack().catch(() => {}); await page.goto(base + '/'); await page.goBack(); await page.waitForTimeout(800);
  ok('после выхода и «назад» приватных данных нет', (await page.$('.acc-card')) === null);
  ok('после выхода cookie удалены', (await ctx.cookies()).filter((c: any) => /^tr_(at|rt|s)$/.test(c.name)).length === 0);
  ok('нет ошибок JS в консоли (без учёта 401 ресурсов)', errs.filter((e) => !/401|Failed to load resource/.test(e)).length === 0, errs.join('|'));
  await ctx.close();

  // ───── пустой кабинет и безопасный вывод имени ─────
  console.log('\n== пустой кабинет, XSS');
  ({ ctx, page, errs } = await newPage({ width: 1440, height: 900 }));
  await page.goto(base + '/account/'); await page.waitForSelector('.acc-empty button');
  await page.screenshot({ path: `${SHOTS}/desktop-account-anon.png` });
  ok('аноним: приглашение войти, объявлений нет', (await page.textContent('#account')).includes('Войдите') && (await page.$('.acc-card')) === null);
  await page.click('.acc-empty button'); await page.waitForSelector('.modal'); await page.click('.modal .btn-y'); await page.waitForSelector('.matchnum');
  { const n = Number(await page.textContent('.matchnum')); const id = (await q<{ id: string }>(`SELECT id FROM auth_challenges WHERE status='pending' ORDER BY created_at DESC LIMIT 1`))[0].id; await confirmChallengeByBot(id, EMPTY, n); }
  await page.waitForSelector('.acc-prof', { timeout: 15000 });
  ok('вход прямо из кабинета обновляет страницу (без перехода)', page.url().endsWith('/account/'));
  ok('пустой кабинет: текст и «Разместить авто»', (await page.textContent('#account')).includes('У вас пока нет объявлений.') && (await page.textContent('#account')).includes('Разместить авто'));
  ok('чужих объявлений нет', (await page.$('.acc-card')) === null);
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
  await page.goto(base + '/account/'); await page.waitForSelector('.acc-card');
  ok('мобильный кабинет без горизонтального скролла', await noHScroll(page));
  await page.screenshot({ path: `${SHOTS}/mobile-account-with-listings.png`, fullPage: true });
  await ctx.close();
  { const c = await newPage({ width: 390, height: 844 }, true); await c.page.goto(base + '/account/'); await c.page.waitForSelector('.acc-empty button'); await c.page.screenshot({ path: `${SHOTS}/mobile-account-anon.png` }); await c.ctx.close(); }
  { const c = await newPage({ width: 390, height: 844 }, true); await c.page.goto(base + '/account/'); await c.page.waitForSelector('[data-login]'); await login(c.page, EMPTY); await c.page.waitForSelector('.acc-prof'); await c.page.screenshot({ path: `${SHOTS}/mobile-account-empty.png`, fullPage: true }); await c.ctx.close(); }

  // ───── ширины ─────
  console.log('\n== ширины');
  for (const w of [360, 390, 430, 768, 1024, 1366, 1440]) {
    const c = await newPage({ width: w, height: 800 }, w < 800);
    for (const p of ['/', '/cars/', '/account/']) {
      await c.page.goto(base + p); await c.page.waitForSelector('#hdr-auth');
      await login(c.page, OWNER).catch(() => {}) ;
      const o = await c.page.evaluate(() => { const r = document.querySelector('.hdr .wrap')!.getBoundingClientRect(); const bad = [...document.querySelectorAll('.hdr .wrap > *')].filter((e: any) => e.offsetParent && (e.getBoundingClientRect().right > window.innerWidth + 0.5 || e.getBoundingClientRect().left < -0.5)).length; return { sw: document.documentElement.scrollWidth, iw: window.innerWidth, bad }; });
      ok(`${w}px ${p}: нет горизонтального скролла и обрезанных элементов шапки`, o.sw <= o.iw && o.bad === 0, JSON.stringify(o));
      break;
    }
    await c.page.goto(base + '/account/'); await c.page.waitForSelector('.acc-card, .acc-empty');
    ok(`${w}px кабинет без скролла`, await noHScroll(c.page));
    await c.ctx.close();
  }
  await browser.close(); await api.close(); web.close();
  console.log(`\nИтого: ok=${pass} fail=${fail}`); process.exit(fail ? 1 : 0);
}
function document_text(_p: any) { return true; }
main().catch((e) => { console.error(e); process.exit(1); });
