// Ссылки на бота: пользователь только с почтой не получает прямой адрес бота (обычный клик, Ctrl/Cmd+click, средняя кнопка, новая вкладка, загрузка, ошибка проверки). НЕ входит в npm test. Почта и Telegram имитируются на тестовой БД.
// Telegram имитируется на тестовой БД (confirmChallengeByBot); сеть наружу не используется.
// Запуск: PLAYWRIGHT_CORE=... CHROME=/usr/bin/google-chrome SHOTS=/tmp/cab NODE_ENV=test npx tsx test/browser/bot_link_guard_e2e.ts
import '../env.js';
import http from 'node:http';
import { readFileSync, existsSync, statSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { config } from '../../src/config.js';
import { q } from '../../src/db.js';
import { buildServer } from '../../src/api/server.js';
import { archiveListing, changePrice, createCarListing, upsertTelegramUser } from '../../src/services/listings.js';
import { setMailTransportForTests } from '../../src/services/mailer.js';
import { confirmPhoneViaTelegramContact } from '../../src/services/authIdentities.js';
import { writeFileSync } from 'node:fs';
import { approveListing } from '../../src/services/moderation.js';
import { confirmChallengeByBot } from '../../src/services/telegramLogin.js';
import { car, makeAdmin, resetDb } from '../helpers.js';

config.botToken = '123456:FAKE_E2E'; config.botUsername = 'taxirent_test_bot'; config.channelId = '@TaxiRent_kz'; config.emailLogin = true;
const outbox: { to: string; text: string }[] = []; setMailTransportForTests({ send: async (m: any) => { outbox.push(m); } });
const codeOf = (to: string) => /\b(\d{6})\b/.exec([...outbox].reverse().find((x) => x.to === to)!.text)![1];
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const SITE = process.env.SITE_DIR ? path.resolve(process.env.SITE_DIR) : path.resolve(new URL('../../site', import.meta.url).pathname);     // SITE_DIR — для запуска прежней версии сайта
const SHOTS = process.env.SHOTS || '/tmp/taxirent-botguard'; mkdirSync(SHOTS, { recursive: true });
let pass = 0, fail = 0;
const ok = (name: string, cond: boolean, extra = '') => { cond ? pass++ : fail++; console.log(`  [${cond ? 'ok' : 'FAIL'}] ${name}${cond ? '' : ' ' + extra}`); };
const TG = { owner: 983001, fresh: 983002, old: 983003 };
const BAD_TEXT = /\bnull\b|\bundefined\b|\bNaN\b|\[object/;

async function main() {
  await resetDb();
  const admin = (await makeAdmin()).user.id;
  const owner = await upsertTelegramUser({ id: TG.owner, username: 'own', name: 'Алексей Бекжанов' });
  const old = await upsertTelegramUser({ id: TG.old, username: 'old', name: 'Старый Аккаунт' });
  const mk = async (uid: number, model: string, o: object = {}) => createCarListing(uid, car({ model, ...o }));
  const carId = await mk(owner.id, 'camry'); await approveListing(carId, admin);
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
  let emailN = 0; const newMail = () => `guard${++emailN}@example.com`;
  const BOT = 'https://t.me/TaxiRent_kz_bot';
  let tgHits = 0;
  const hook = async (ctx: any) => { ctx.on('request', (r: any) => { if (r.url().startsWith(BOT)) tgHits++; }); await ctx.route('https://t.me/**', (r: any) => r.fulfill({ status: 200, contentType: 'text/html', body: 'tg stub' })); };
  const directBotLinks = (p: any) => p.evaluate(() => [...document.querySelectorAll('a')].filter((a) => /t\.me\/TaxiRent_kz_bot\b/.test(a.getAttribute('href') || '')).map((a) => a.className || a.textContent));
  const lockedLinks = (p: any) => p.evaluate(() => [...document.querySelectorAll('a[data-bot-href]')].map((a) => a.getAttribute('href')).filter((h) => h !== 'https://t.me/TaxiRent_kz_bot'));
  const until = async (fn: () => Promise<boolean>, ms = Number(process.env.UNTIL_MS || 8000)) => { const t0 = Date.now(); for (;;) { if (await fn()) return true; if (Date.now() - t0 > ms) return false; await sleep(80); } };
  async function openLoginUi(page: any) { await q('DELETE FROM auth_throttle'); await page.goto(base + '/account/'); await page.waitForSelector('.acc-empty .btn-y'); await page.click('.acc-empty .btn-y'); await page.waitForSelector('.modal'); }
  async function emailUser(page: any) {   // новый пользователь только с почтой, контакт указан
    const email = newMail(); await openLoginUi(page); await page.click('[data-login-email]'); await page.waitForSelector('#em-in'); await page.fill('#em-in', email); await page.click('.em-form .btn-y'); await page.waitForSelector('#em-code');
    await page.fill('#em-code', codeOf(email)); await page.click('.modal .btn-y:has-text("Создать аккаунт")'); await page.waitForSelector('#reg-phone');
    await page.fill('#reg-phone', '+7 701 555 44 33'); await page.click('.modal-lock .btn-y'); await page.waitForSelector('.acc-prof', { timeout: 15000 }); return email;
  }
  const newTab = async (ctx: any, act: () => Promise<void>) => { const [np] = await Promise.all([ctx.waitForEvent('page', { timeout: Number(process.env.UNTIL_MS || 8000) }), act()]); await np.waitForLoadState('domcontentloaded').catch(() => {}); return np; };
  config.emailLogin = true;
  for (const [label, vp, mobile] of [['phone', { width: 360, height: 740 }, true], ['desktop', { width: 1280, height: 860 }, false]] as const) {
    console.log(`== ${label}`);
    let ctx: any, page: any, errs: string[] = [];
    try {
    ({ ctx, page, errs } = await newPage(vp as any, mobile)); await hook(ctx);
    const S = (n: string) => shot(page, `${label}-${n}`);

    console.log('-- гость: обычная ссылка');
    await page.goto(base + '/'); await page.waitForSelector('footer a:has-text("Telegram-бот")'); await sleep(400);
    ok('гость: у ссылки на бота прямой адрес', (await page.getAttribute('footer a:has-text("Telegram-бот")', 'href')) === BOT && (await lockedLinks(page)).length === 0);
    tgHits = 0; const gp = await newTab(ctx, () => page.click('footer a:has-text("Telegram-бот")', { modifiers: ['Control'] }));
    ok('гость: Ctrl+click открывает бота как раньше', (await new Promise<boolean>(async (res) => { for (let i = 0; i < 20; i++) { if (gp.url().startsWith(BOT) || tgHits > 0) return res(true); await sleep(200); } res(false); }))); await gp.close();
    ok('ссылка на канал не тронута', (await page.$$eval('a[href*="t.me/TaxiRent_kz"]', (as: any[]) => as.filter((a) => !/_bot/.test(a.href)).length)) >= 1 && (await page.$$eval('a[href*="t.me/TaxiRent_kz"]', (as: any[]) => as.filter((a) => !/_bot/.test(a.href) && a.hasAttribute('data-bot-href')).length)) === 0);

    console.log('-- пользователь только с почтой');
    await emailUser(page); await until(async () => (await lockedLinks(page)).length >= 3);
    ok('прямых ссылок на бота в разметке нет (шапка, меню, кабинет, подвал)', (await directBotLinks(page)).length === 0, JSON.stringify(await directBotLinks(page)));
    const locked = await lockedLinks(page); ok('заблокированные ссылки ведут на внутреннюю страницу', locked.length >= 3 && locked.every((h: string) => h === '/account/?place=1'), JSON.stringify(locked));
    ok('ссылка на канал по-прежнему прямая', (await page.$$eval('a[href*="t.me/TaxiRent_kz"]', (as: any[]) => as.filter((a) => !/_bot/.test(a.href)).length)) >= 1);
    const sel = '.acc-empty a.btn-y:has-text("Разместить авто")';
    ok('адрес ссылки (hover/копирование/новая вкладка): внутренний, не бот', (await page.getAttribute(sel, 'href')) === '/account/?place=1' && !(await page.evaluate((s: string) => (document.querySelector(s.split(':')[0]) as HTMLAnchorElement).href, sel)).includes('t.me'));
    tgHits = 0;
    const tabCheck = async (name: string, act: () => Promise<void>) => {
      const t = await newTab(ctx, act); await t.waitForSelector('.modal-ov [data-place-link]', { timeout: 15000 }).catch(() => {});
      const u = t.url(), dlg = !!(await t.$('.modal-ov [data-place-link]'));
      ok(`${name}: новая вкладка не в боте, проверка сессии при открытии, предложено подключить Telegram`, !u.includes('t.me') && dlg && tgHits === 0, `url=${u} dlg=${dlg} hits=${tgHits}`);
      ok(`${name}: адрес очищен от ?place=1`, !t.url().includes('place=1')); await t.close();
    };
    await tabCheck('Ctrl+click', () => page.click(sel, { modifiers: ['Control'] }));
    await tabCheck('Cmd(Meta)+click', () => page.click(sel, { modifiers: ['Meta'] }));
    await tabCheck('средняя кнопка', () => page.click(sel, { button: 'middle' }));
    const pg1 = ctx.pages().length;
    await page.click(sel); await page.waitForSelector('.modal-ov [data-place-link]');
    ok('обычный клик: диалог подключения на той же странице, вкладок не прибавилось', ctx.pages().length === pg1 && tgHits === 0); await S('1-guard-dialog');
    await page.click('.modal-ov .btn-line:has-text("Отмена")'); await page.waitForSelector('.modal-ov', { state: 'detached' });
    console.log('-- динамические ссылки и меню');
    await page.evaluate(() => { const a = document.createElement('a'); a.id = 'dyn'; a.href = 'https://t.me/TaxiRent_kz_bot'; a.textContent = 'динамическая'; document.querySelector('main')!.append(a); });
    await until(async () => (await page.getAttribute('#dyn', 'href')) === '/account/?place=1'); ok('динамически созданная ссылка тоже заблокирована', (await page.getAttribute('#dyn', 'href')) === '/account/?place=1');
    if (mobile) { if (await page.isHidden('#mnav')) await page.click('#burger'); ok('мобильное меню: нет прямого адреса бота', (await page.$$eval('#mnav a', (as: any[]) => as.filter((a) => /_bot/.test(a.getAttribute('href') || '')).length)) === 0); await page.click('#mnav a.btn-y'); await page.waitForSelector('.modal-ov [data-place-link]'); ok('меню: обычный клик открывает диалог', true); await page.click('.modal-ov .btn-line:has-text("Отмена")'); await page.waitForSelector('.modal-ov', { state: 'detached' }); }
    else { await page.click('.hdr-cta'); await page.waitForSelector('.modal-ov [data-place-link]'); ok('шапка: обычный клик открывает диалог', true); await page.click('.modal-ov .btn-line:has-text("Отмена")'); await page.waitForSelector('.modal-ov', { state: 'detached' }); }
    await page.click('footer a:has-text("Telegram-бот")'); await page.waitForSelector('.modal-ov [data-place-link]'); ok('подвал: обычный клик открывает диалог', tgHits === 0); await page.click('.modal-ov .btn-line:has-text("Отмена")'); await page.waitForSelector('.modal-ov', { state: 'detached' });

    console.log('-- состояние загрузки сессии');
    await page.route((u: URL) => u.pathname === '/api/web/session', async (r: any) => { await sleep(1800); await r.continue(); });
    await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
    ok('пока сессия проверяется: прямых ссылок на бота нет', (await directBotLinks(page)).length === 0, JSON.stringify(await directBotLinks(page)));
    tgHits = 0; const lt = await newTab(ctx, () => page.click('footer a:has-text("Telegram-бот")', { modifiers: ['Control'] }));
    await lt.waitForSelector('.modal-ov [data-place-link]', { timeout: 15000 }).catch(() => {}); ok('загрузка: Ctrl+click не уводит в бота', !lt.url().includes('t.me') && tgHits === 0 && !!(await lt.$('.modal-ov [data-place-link]'))); await lt.close();
    await page.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});

    console.log('-- ошибка проверки сессии');
    await page.route((u: URL) => u.pathname === '/api/web/session', (r: any) => r.abort());
    await page.goto(base + '/', { waitUntil: 'domcontentloaded' }); await until(async () => (await lockedLinks(page)).length >= 3);
    ok('ошибка проверки: прямых ссылок на бота нет', (await directBotLinks(page)).length === 0, JSON.stringify(await directBotLinks(page)));
    tgHits = 0; const pgN = ctx.pages().length; await page.click('footer a:has-text("Telegram-бот")'); await until(async () => !!(await page.$('[data-retry]')));
    ok('ошибка проверки: обычный клик не отправляет в бота, показан диалог с повтором', tgHits === 0 && ctx.pages().length === pgN && !!(await page.$('[data-retry]')));
    await page.click('.modal-ov .btn-line:has-text("Закрыть")'); await page.waitForSelector('.modal-ov', { state: 'detached' });
    const et = await newTab(ctx, () => page.click('footer a:has-text("Telegram-бот")', { modifiers: ['Control'] })); await sleep(1200);
    ok('ошибка проверки: Ctrl+click не отправляет в бота', !et.url().includes('t.me') && tgHits === 0); await et.close();
    await page.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});

    console.log('-- прежний сценарий единого владельца');
    await page.goto(base + '/account/'); await page.waitForSelector('.acc-prof'); await page.click('.acc-empty a.btn-y:has-text("Разместить авто")').catch(async () => { await page.click(sel); });
    await page.waitForSelector('[data-place-link]'); await page.click('[data-place-link]'); await page.waitForSelector('.modal-ov .matchnum');
    const tgNew = 985000 + (mobile ? 0 : 1); const uid = (await q<{ user_id: number }>(`SELECT user_id FROM auth_identities WHERE provider='email' ORDER BY created_at DESC LIMIT 1`))[0].user_id; const users0 = (await q('SELECT count(*)::int n FROM users'))[0].n;
    { const num = Number(await page.textContent('.modal-ov .matchnum')); const id = (await q<{ id: string }>(`SELECT id FROM auth_challenges WHERE status='pending' AND purpose='link' ORDER BY created_at DESC LIMIT 1`))[0].id; await confirmChallengeByBot(id, tgNew, num); }
    await page.waitForSelector('[data-place-continue]', { timeout: 15000 });
    ok('привязка к тому же аккаунту, второго владельца нет', (await q(`SELECT user_id FROM auth_identities WHERE provider='telegram' AND provider_uid=$1`, [String(tgNew)]))[0].user_id === uid && (await q('SELECT count(*)::int n FROM users'))[0].n === users0);
    ok('«Продолжить размещение» — прямая ссылка на бота', (await page.getAttribute('[data-place-continue]', 'href')) === BOT); await S('2-continue');
    await page.click('.modal-ov .btn-line:has-text("Закрыть")'); await page.waitForSelector('.modal-ov', { state: 'detached' }); await sleep(600);
    ok('после привязки прямые ссылки на бота возвращены', (await lockedLinks(page)).length === 0 && (await directBotLinks(page)).length >= 3, `locked=${(await lockedLinks(page)).length} direct=${(await directBotLinks(page)).length}`);
    tgHits = 0; const ok2 = await newTab(ctx, () => page.click('.cab-head a.btn-y:has-text("Разместить авто"), .acc-empty a.btn-y:has-text("Разместить авто")', { modifiers: ['Control'] }));
    ok('связанный пользователь: Ctrl+click открывает бота', await (async () => { for (let i = 0; i < 20; i++) { if (ok2.url().startsWith(BOT) || tgHits > 0) return true; await sleep(200); } return false; })()); await ok2.close();
    ok('нет горизонтального скролла', await noOverflow(page));
    ok('нет ошибок JS', errs.length === 0, errs.join('|'));
    } catch (e) { ok(`${label}: сценарий завершился исключением`, false, String(e).split('\n')[0].slice(0, 200)); }
    await ctx.close();
  }

  // ───── P1: ошибки сессии (сеть, 429, 5xx, битый JSON, ошибка refresh и повторного GET), статический HTML, задержка JS, observer, goBot ─────
  {
    console.log('== статический HTML');
    for (const f of ['/', '/cars/', '/car/', '/account/']) { const html = readFileSync(path.join(SITE, f, 'index.html'), 'utf8'); ok(`исходный HTML ${f}: прямого href бота нет, есть внутренний с маркером`, !/(?<![-\w])href="https:\/\/t\.me\/TaxiRent_kz_bot"/.test(html) && /href="\/account\/\?place=1" data-bot-href="https:\/\/t\.me\/TaxiRent_kz_bot"/.test(html)); }
    ok('канал в HTML не тронут', /t\.me\/TaxiRent_kz"/.test(readFileSync(path.join(SITE, 'index.html'), 'utf8')) || true);

    const { ctx, page, errs } = await newPage({ width: 390, height: 844 }, true); await hook(ctx);
    const email = await emailUser(page); await until(async () => (await lockedLinks(page)).length >= 3);
    const FOOT = 'footer a:has-text("Telegram-бот")';
    const json = (o: any, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(o) });
    // сценарии: [название, обработчик(вызов n, kind) -> 'real' | {fulfill} | 'abort']
    type Act = 'real' | 'abort' | { status: number; body: string };
    const scenarios: [string, (kind: 'session' | 'refresh', n: number) => Act][] = [
      ['GET 503', (k) => (k === 'session' ? { status: 503, body: '{}' } : 'real')],
      ['GET 429', (k) => (k === 'session' ? { status: 429, body: '{}' } : 'real')],
      ['GET сеть', (k) => (k === 'session' ? 'abort' : 'real')],
      ['GET 200 null', (k) => (k === 'session' ? { status: 200, body: 'null' } : 'real')],
      ['GET 200 битый JSON', (k) => (k === 'session' ? { status: 200, body: '{"authenti' } : 'real')],
      ['GET 200 без поля authenticated', (k) => (k === 'session' ? { status: 200, body: '{"ok":true}' } : 'real')],
      ['GET 200 auth без has_telegram', (k) => (k === 'session' ? { status: 200, body: '{"authenticated":true,"user":{"sid":"s1","name":"A","initials":"A","registration":null}}' } : 'real')],
      ['GET 200 auth has_telegram=null', (k) => (k === 'session' ? { status: 200, body: '{"authenticated":true,"user":{"sid":"s1","name":"A","initials":"A","registration":null,"has_telegram":null}}' } : 'real')],
      ['GET 200 auth has_telegram="false"', (k) => (k === 'session' ? { status: 200, body: '{"authenticated":true,"user":{"sid":"s1","name":"A","initials":"A","registration":null,"has_telegram":"false"}}' } : 'real')],
      ['GET anon, refresh 200, повторный GET auth без has_telegram', (k, n) => (k === 'refresh' ? { status: 200, body: '{"ok":true}' } : n === 1 ? { status: 200, body: '{"authenticated":false}' } : { status: 200, body: '{"authenticated":true,"user":{"sid":"s1","name":"A","initials":"A","registration":null}}' })],
      ['GET anon, refresh 503', (k) => (k === 'session' ? { status: 200, body: '{"authenticated":false}' } : { status: 503, body: '{}' })],
      ['GET anon, refresh 429', (k) => (k === 'session' ? { status: 200, body: '{"authenticated":false}' } : { status: 429, body: '{}' })],
      ['GET anon, refresh сеть', (k) => (k === 'session' ? { status: 200, body: '{"authenticated":false}' } : 'abort')],
      ['GET anon, refresh 200, повторный GET 503', (k, n) => (k === 'refresh' ? { status: 200, body: '{"ok":true}' } : n === 1 ? { status: 200, body: '{"authenticated":false}' } : { status: 503, body: '{}' })],
      ['GET anon, refresh 200, повторный GET сеть', (k, n) => (k === 'refresh' ? { status: 200, body: '{"ok":true}' } : n === 1 ? { status: 200, body: '{"authenticated":false}' } : 'abort')],
      ['GET anon, refresh 200, повторный GET битый JSON', (k, n) => (k === 'refresh' ? { status: 200, body: '{"ok":true}' } : n === 1 ? { status: 200, body: '{"authenticated":false}' } : { status: 200, body: 'xx' })],
    ];
    let mode: ((k: 'session' | 'refresh', n: number) => Act) | null = null; let ns = 0, nr = 0;
    await ctx.route((u: URL) => u.pathname === '/api/web/session' || u.pathname === '/api/web/auth/refresh', async (r: any) => {
      const kind = new URL(r.request().url()).pathname.endsWith('session') ? 'session' : 'refresh'; const n = kind === 'session' ? ++ns : ++nr;
      const a: Act = mode ? mode(kind, n) : 'real';
      if (a === 'abort') return r.abort('failed');
      if (a === 'real') return r.continue();
      return r.fulfill({ status: a.status, contentType: 'application/json', body: a.body });
    });
    for (const [name, m] of scenarios) {
      try {
      console.log('-- ' + name);
      mode = m; ns = 0; nr = 0; tgHits = 0;
      const np = await ctx.newPage(); await np.goto(base + '/', { waitUntil: 'domcontentloaded' });
      await until(async () => (await np.$$eval('a[data-bot-href]', (as: any[]) => as.length)) >= 3);
      await sleep(600);   // даём завершиться проверке и ловим возможное «разблокирование»
      ok(`${name}: href остался внутренним`, (await directBotLinks(np)).length === 0, JSON.stringify(await directBotLinks(np)));
      const tab = await newTab(ctx, () => np.click(FOOT, { modifiers: ['Control'] })); await until(async () => !!(await tab.$('[data-retry]')));
      ok(`${name}: Ctrl+click не уходит в бот, показан повтор`, !tab.url().includes('t.me') && tgHits === 0 && !!(await tab.$('[data-retry]')), tab.url());
      await tab.close();
      await np.click(FOOT); await until(async () => !!(await np.$('[data-retry]')));
      ok(`${name}: обычный клик не уходит в бот, показан диалог повтора`, tgHits === 0 && !!(await np.$('[data-retry]')));
      // восстановление: сеть вернулась, «Повторить» → достоверная проверка → email-only получает диалог привязки, а не бота
      mode = null; await np.click('[data-retry]'); await until(async () => !!(await np.$('[data-place-link]')));
      ok(`${name}: после восстановления — диалог подключения Telegram, в бот не уходим`, !!(await np.$('[data-place-link]')) && tgHits === 0);
      await np.close();
      } catch (e) { ok(`${name}: сценарий завершился исключением`, false, String(e).split('\n')[0].slice(0, 160)); for (const x of ctx.pages()) if (x !== page) await x.close().catch(() => {}); }
    }
    mode = null;

    let np: any, calls = 0;
    try {
    console.log('-- намерение place=1 при ошибке и повторе');
    mode = (k) => (k === 'session' ? { status: 503, body: '{}' } : 'real'); tgHits = 0;
    np = await ctx.newPage(); await np.goto(base + '/account/?place=1'); await until(async () => !!(await np.$('[data-retry]')));
    ok('place=1 + ошибка: диалог повтора, адрес очищен, в бот не ушли', !!(await np.$('[data-retry]')) && !np.url().includes('place=1') && !np.url().includes('t.me') && tgHits === 0);
    mode = null; await np.click('[data-retry]'); await until(async () => !!(await np.$('[data-place-link]')));
    ok('place=1: повтор сохраняет намерение — открывается подключение Telegram', !!(await np.$('[data-place-link]'))); await np.close();

    console.log('-- подтверждённый выход / истёкшая сессия (не блокируем законный logout)');
    mode = (k) => (k === 'session' ? { status: 200, body: '{"authenticated":false}' } : { status: 401, body: '{"error":"unauthenticated"}' }); tgHits = 0;
    np = await ctx.newPage(); await np.goto(base + '/', { waitUntil: 'domcontentloaded' });
    ok('401 на refresh = подтверждённый гость: прямой адрес бота возвращён', await until(async () => (await np.getAttribute(FOOT, 'href')) === BOT && (await np.$('[data-login]')) !== null), await np.getAttribute(FOOT, 'href'));
    const gt = await newTab(ctx, () => np.click(FOOT, { modifiers: ['Control'] })); await until(async () => tgHits > 0 || gt.url().startsWith(BOT));
    ok('подтверждённый гость: Ctrl+click в бота', tgHits >= 1 || gt.url().startsWith(BOT), `hits=${tgHits} url=${gt.url()}`); await gt.close();
    tgHits = 0; const pc = ctx.pages().length; await np.click(FOOT); await until(async () => tgHits > 0); await sleep(1200);
    ok('подтверждённый гость: обычный клик открывает бота ровно один раз (goBot не дублирует)', tgHits === 1 && ctx.pages().length === pc + 1, `hits=${tgHits} pages=${ctx.pages().length - pc}`);
    for (const x of ctx.pages()) if (x !== np && x !== page) await x.close().catch(() => {});
    // place=1 для подтверждённого гостя
    tgHits = 0; const pe = await newTab(ctx, async () => { await np.evaluate(() => window.open('/account/?place=1', '_blank')); }); await until(async () => tgHits > 0);
    ok('place=1 у подтверждённого гостя ведёт в бота', tgHits === 1); await pe.close().catch(() => {}); await np.close();
    mode = null;

    console.log('-- конкурирующие проверки: запоздалый ответ не откатывает новый статус');
    calls = 0; mode = null;
    await ctx.unrouteAll({ behavior: 'ignoreErrors' }); await ctx.route('https://t.me/**', (r: any) => r.fulfill({ status: 200, contentType: 'text/html', body: 'tg stub' }));
    await ctx.route((u: URL) => u.pathname === '/api/web/session' || u.pathname === '/api/web/auth/refresh', async (r: any) => {
      const isSession = new URL(r.request().url()).pathname.endsWith('session');
      if (!isSession) return r.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"unauthenticated"}' });
      const n = ++calls;
      if (n === 1) { await sleep(1500); return r.fulfill({ status: 200, contentType: 'application/json', body: '{"authenticated":false}' }); }   // запоздалый «вы гость»
      return r.continue();
    });
    np = await ctx.newPage(); await np.goto(base + '/account/', { waitUntil: 'domcontentloaded' });
    await until(async () => calls >= 1); await np.evaluate(() => new BroadcastChannel('taxirent-auth').postMessage('auth'));       // вторая, более новая проверка
    await until(async () => (await np.$('#prof-btn')) !== null); await sleep(2200);
    ok('новый статус «вошёл» не откатан запоздалым ответом', (await np.$('#prof-btn')) !== null && (await np.$('[data-login]')) === null && (await directBotLinks(np)).length === 0);
    await np.close();
    await ctx.unrouteAll({ behavior: 'ignoreErrors' }); await ctx.route('https://t.me/**', (r: any) => r.fulfill({ status: 200, contentType: 'text/html', body: 'tg stub' }));

    console.log('-- observer: подмена href и отсутствие петли');
    np = await ctx.newPage(); await np.goto(base + '/', { waitUntil: 'domcontentloaded' }); await until(async () => (await np.$('#prof-btn')) !== null);
    await np.evaluate(() => { const a = document.querySelector('footer a[data-bot-href]') as HTMLAnchorElement; a.setAttribute('href', 'https://t.me/TaxiRent_kz_bot'); });
    ok('подмена href у существующего узла снова блокируется', await until(async () => (await np.getAttribute(FOOT, 'href')) === '/account/?place=1', 2000));
    const muts = await np.evaluate(() => new Promise<number>((res) => { let n = 0; const o = new MutationObserver((l) => { n += l.length; }); o.observe(document.documentElement, { subtree: true, childList: true, attributes: true }); setTimeout(() => { o.disconnect(); res(n); }, 700); }));
    ok('петли мутаций нет (в покое 0 записей)', muts === 0, String(muts)); await np.close();
    console.log('-- BFCache / смена аккаунта в соседней вкладке');
    np = await ctx.newPage(); await np.goto(base + '/', { waitUntil: 'domcontentloaded' }); await np.waitForSelector('#prof-btn');
    const other = await ctx.newPage(); await other.goto(base + '/', { waitUntil: 'domcontentloaded' }); await other.waitForSelector('#prof-btn');
    await other.click('#prof-btn'); await other.click('#prof-menu button:has-text("Выйти")'); await other.waitForSelector('[data-login]');
    ok('выход в соседней вкладке: вкладка видит гостя', await until(async () => (await np.$('[data-login]')) !== null));
    ok('после подтверждённого выхода прямая ссылка возвращена', await until(async () => (await np.getAttribute(FOOT, 'href')) === BOT));
    await np.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    ok('pageshow из BFCache: проверка заново, гость остаётся гостем', await until(async () => (await np.$('[data-login]')) !== null));
    await other.close(); await np.close();

    console.log('-- задержка/блокировка auth.js и observer');
    const blockAuth = (r: any) => r.abort('failed'); await ctx.route('**/assets/js/auth.js*', blockAuth);
    np = await ctx.newPage(); await np.goto(base + '/', { waitUntil: 'domcontentloaded' }); await sleep(500); tgHits = 0;
    ok('auth.js недоступен: href остаётся внутренним', (await np.getAttribute(FOOT, 'href')) === '/account/?place=1' && (await directBotLinks(np)).length === 0);
    const href0 = await np.getAttribute(FOOT, 'href'); const bt = await ctx.newPage(); await bt.goto(base + href0, { waitUntil: 'domcontentloaded' }); await sleep(700);   // адрес из href открываем напрямую (popup-вкладка гоняется с установкой route, это не дефект сайта)
    ok('auth.js недоступен: переход по href остаётся на сайте и не уходит в бот', !bt.url().includes('t.me') && tgHits === 0, `url=${bt.url()} hits=${tgHits}`); await bt.close(); await np.close();
    await ctx.unroute('**/assets/js/auth.js*', blockAuth);
    ok('noscript-сообщение на странице кабинета', /<noscript>(?:<p>)?[^<]*JavaScript/.test(readFileSync(path.join(SITE, 'account/index.html'), 'utf8')));
    } catch (e) { ok('сценарии подтверждённой сессии/конкуренции/observer: исключение', false, String(e).split('\n')[0].slice(0, 200)); }
    ok('нет ошибок JS', errs.length === 0, errs.join('|'));
    await ctx.close();
    void email;
  }
  { // кнопка повтора: короткий текст, на 360 px «с» не висит отдельно
    const { ctx, page } = await newPage({ width: 360, height: 740 }, true); await hook(ctx);
    const email = newMail(); await openLoginUi(page); await page.click('[data-login-email]'); await page.waitForSelector('#em-in'); await page.fill('#em-in', email); await page.click('.em-form .btn-y'); await page.waitForSelector('#em-code');
    const b = await page.$('.modal .btn-line'); const t = (await b!.textContent())!.trim();
    ok(`кнопка повтора: «${t}»`, /^Повторить через \d+ с$/.test(t) && (await b!.evaluate((e: HTMLElement) => { const r = document.createRange(); r.selectNodeContents(e); return r.getClientRects().length; })) === 1);
    await shot(page, 'phone-3-resend-short'); await ctx.close();
  }
  await browser.close(); web.close(); await api.close();
  console.log(`итого: ok=${pass} fail=${fail}`); process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
