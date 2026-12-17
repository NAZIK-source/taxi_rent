// Вход по почте, обязательный контакт и «Способы входа» в браузере (телефон и ПК). НЕ входит в npm test. Почта и Telegram имитируются на тестовой БД.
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
const SHOTS = process.env.SHOTS || '/tmp/taxirent-email'; mkdirSync(SHOTS, { recursive: true });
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
  let emailN = 0; const newMail = () => `person${++emailN}@example.com`;
  async function openLoginUi(page: any) { await q('DELETE FROM auth_throttle'); await page.goto(base + '/account/'); await page.waitForSelector('.acc-empty .btn-y'); await page.click('.acc-empty .btn-y'); await page.waitForSelector('.modal'); }
  async function emailCode(page: any, email: string) {
    await page.waitForSelector('[data-login-email]'); await page.click('[data-login-email]');
    await page.waitForSelector('#em-in'); await page.fill('#em-in', email); await page.click('.em-form .btn-y'); await page.waitForSelector('#em-code');
  }
  async function viaTelegramNew(page: any, tg: number) {   // новая регистрация: аккаунт создаётся в боте уже после начала входа
    await openLoginUi(page); await page.click('.modal .btn-y'); await page.waitForSelector('.matchnum');
    const num = Number(await page.textContent('.matchnum'));
    const id = (await q<{ id: string }>(`SELECT id FROM auth_challenges WHERE status='pending' ORDER BY created_at DESC LIMIT 1`))[0].id;
    await upsertTelegramUser({ id: tg, username: 'n' + tg, name: 'Новый Человек' });
    await confirmChallengeByBot(id, tg, num);
  }
  for (const [label, vp, mobile] of [['phone', { width: 390, height: 844 }, true], ['desktop', { width: 1280, height: 860 }, false]] as const) {
    console.log(`== ${label}`);
    let { ctx, page, errs } = await newPage(vp as any, mobile);
    const S = (n: string) => shot(page, `${label}-${n}`);

    console.log('-- окно входа');
    await openLoginUi(page); await page.waitForSelector('[data-login-email]');
    ok('выбор способа: Telegram и почта', (await text(page, '.modal')).includes('Войти через Telegram') && (await text(page, '.modal')).includes('По электронной почте'));
    ok('Google и телефон/SMS не предлагаются', !/Google|SMS|WhatsApp|по телефону/i.test(await text(page, '.modal')));
    ok('нет горизонтального скролла', await noOverflow(page)); await S('1-login-choice');

    console.log('-- регистрация по почте');
    const email = newMail(); const sent0 = outbox.length; await page.click('[data-login-email]'); await page.waitForSelector('#em-in');
    await page.fill('#em-in', 'не-почта'); await page.click('.em-form .btn-y');
    ok('неверный адрес: понятная ошибка, запрос не ушёл', /Проверьте адрес/.test(await text(page, '.modal')) && outbox.length === sent0);
    await page.fill('#em-in', email); await page.click('.em-form .btn-y'); await page.waitForSelector('#em-code');
    const t1 = await text(page, '.modal');
    ok('экран кода: маска адреса, таймер, повтор заблокирован, полный адрес не показан', /p\*+@example\.com/.test(t1) && /действует ещё \d:\d\d/.test(t1) && (await page.isDisabled('.modal .btn-line')) && !t1.includes(email));
    ok('поле кода: numeric / one-time-code', (await page.getAttribute('#em-code', 'inputmode')) === 'numeric' && (await page.getAttribute('#em-code', 'autocomplete')) === 'one-time-code');
    ok('письмо ушло один раз', outbox.filter((m) => m.to === email).length === 1); await S('2-code');
    const code = codeOf(email); const wrong = code === '000000' ? '111111' : '000000';
    await page.fill('#em-code', wrong); await page.waitForFunction(() => /Неверный код/.test(document.querySelector('.modal')!.textContent || ''));
    ok('неверный код: осталось 4 попытки', /Осталось попыток: 4/.test(await text(page, '.modal')));
    await page.fill('#em-code', code); await page.waitForSelector('.modal .btn-y:has-text("Создать аккаунт")');
    ok('новый адрес: «Создать аккаунт» и «У меня уже есть аккаунт»', (await text(page, '.modal')).includes('У меня уже есть аккаунт'));
    await page.click('.modal .btn-y:has-text("Создать аккаунт")'); await page.waitForSelector('#reg-phone');
    ok('обязательный контакт: подпись, пример, пояснение; закрыть нельзя', (await text(page, '.modal')).includes('Контактный телефон *') && (await page.getAttribute('#reg-phone', 'placeholder')) === '+7 700 123 45 67' && /не используется для входа и не публикуется/.test(await text(page, '.modal')) && (await page.$('.modal-x')) === null);
    ok('нет горизонтального скролла в окне контакта', await noOverflow(page)); await S('3-contact');
    await page.keyboard.press('Escape'); ok('Esc окно не закрывает', !!(await page.$('#reg-phone')));
    await page.click('.modal-lock .btn-y'); ok('пусто: ошибка', /Укажите контактный телефон/.test(await text(page, '.modal')));
    await page.fill('#reg-phone', '12345'); await page.click('.modal-lock .btn-y'); ok('неверный номер: ошибка, кабинет закрыт', /Проверьте номер/.test(await text(page, '.modal')) && !(await page.$('.cab-chip')));
    console.log('-- незавершённая регистрация переживает обновление');
    await page.reload(); await page.waitForSelector('#reg-phone', { timeout: 15000 });
    ok('после обновления страницы шаг контакта возвращается', true);
    await page.fill('#reg-phone', '8 701 234 56 78'); await page.click('.modal-lock .btn-y'); await page.waitForSelector('.acc-prof', { timeout: 15000 });
    ok('контакт принят: кабинет открыт, окна нет', !(await page.$('.modal-lock')));
    const uid = (await q<{ user_id: number }>(`SELECT user_id FROM auth_identities WHERE provider='email' AND provider_uid=$1`, [email]))[0].user_id;
    ok('номер сохранён отдельно, в users.phone и привязки не попал', (await q('SELECT phone FROM user_contacts WHERE user_id=$1', [uid]))[0].phone === '+77012345678' && (await q('SELECT phone FROM users WHERE id=$1', [uid]))[0].phone === null);
    ok('«Способы входа» свёрнуты и не оттесняют объявления', (await page.getAttribute('.cab-login', 'open')) === null); await page.click('.cab-login summary');
    const prof = await text(page, '.cab-login');
    ok('«Способы входа»: Telegram не подключён, почта подключена, контакт отдельно', /Telegram не подключён/.test(prof) && /p\*+@example\.com/.test(prof) && /Контактный телефон \+77012345678/.test(prof) && (await text(page, '.acc-login')).includes('почта'));
    ok('есть кнопка «Подключить Telegram»', !!(await page.$('[data-link-tg]')));
    ok('нет горизонтального скролла в кабинете', await noOverflow(page)); await S('4-profile');
    console.log('-- повторный вход с другого устройства');
    await ctx.close(); ({ ctx, page, errs } = await newPage(vp as any, mobile));
    await openLoginUi(page); await emailCode(page, email); await page.fill('#em-code', codeOf(email)); await page.waitForSelector('.acc-prof', { timeout: 15000 });
    ok('известный адрес входит сразу, без выбора и повторного контакта', !(await page.$('.modal')));
    await logoutUi(page);

    console.log('-- регистрация через Telegram');
    await viaTelegramNew(page, TG.fresh + (mobile ? 0 : 100)); await page.waitForSelector('#reg-phone', { timeout: 15000 });
    ok('новый пользователь Telegram: шаг контакта обязателен', true); await S('5-contact-telegram');
    await page.click('.modal-lock button:has-text("Выйти")'); await page.waitForSelector('.acc-empty .btn-y');
    ok('«Выйти» работает из окна контакта', !(await page.$('#reg-phone')));
    await openLoginUi(page); await page.click('.modal .btn-y'); await page.waitForSelector('.matchnum');
    { const num = Number(await page.textContent('.matchnum')); const id = (await q<{ id: string }>(`SELECT id FROM auth_challenges WHERE status='pending' ORDER BY created_at DESC LIMIT 1`))[0].id; await confirmChallengeByBot(id, TG.fresh + (mobile ? 0 : 100), num); }
    await page.waitForSelector('#reg-phone', { timeout: 15000 });
    ok('повторный вход Telegram возвращает незавершённый шаг', true);
    await page.fill('#reg-phone', '+7 (777) 000-11-22'); await page.click('.modal-lock .btn-y'); await page.waitForSelector('.acc-prof', { timeout: 15000 });
    ok('после контакта Telegram-аккаунт открыт', !(await page.$('.modal-lock'))); await logoutUi(page);

    console.log('-- старый аккаунт не блокируется');
    await openLoginUi(page); await page.click('.modal .btn-y'); await page.waitForSelector('.matchnum');
    { const num = Number(await page.textContent('.matchnum')); const id = (await q<{ id: string }>(`SELECT id FROM auth_challenges WHERE status='pending' ORDER BY created_at DESC LIMIT 1`))[0].id; await confirmChallengeByBot(id, TG.old, num); }
    await page.waitForSelector('.acc-prof', { timeout: 15000 });
    ok('старый пользователь без телефона входит без шага контакта', !(await page.$('.modal-lock'))); await logoutUi(page);

    console.log('-- владелец из бота добавляет почту и входит с другого устройства');
    await q(`DELETE FROM auth_identities WHERE provider='email' AND user_id=$1`, [owner.id]);
    await q('DELETE FROM auth_throttle'); await login(page, TG.owner, false); await settle(page);
    const before = await cards(page);
    ok('у владельца есть объявление', before.length === 1 && before[0] === String(carId));
    ok('Telegram подключён, кнопки «Подключить Telegram» нет', !(await page.$('[data-link-tg]')) && /Telegram подключён/.test(await text(page, '.cab-login')));
    await page.click('.cab-login summary'); const oe = newMail(); await page.click('[data-link-email]'); await page.waitForSelector('#em-in'); await S('6-link-email');
    await page.fill('#em-in', oe); await page.click('.em-form .btn-y'); await page.waitForSelector('#em-code'); await page.fill('#em-code', codeOf(oe));
    await page.waitForFunction(() => !document.querySelector('.modal-ov') && /почта/.test(document.querySelector('.acc-login')?.textContent || ''), null, { timeout: 15000 });
    ok('почта привязана к тому же аккаунту, окно закрылось', /Электронная почта\s+p\*+@example\.com/.test(await text(page, '.cab-login')) && !(await page.$('[data-link-email]')));
    ok('дубля пользователя нет', (await q(`SELECT count(*)::int n FROM auth_identities WHERE provider='email' AND user_id=$1`, [owner.id]))[0].n === 1); await S('7-profile-both');
    await ctx.close(); ({ ctx, page, errs } = await newPage(vp as any, mobile));
    await openLoginUi(page); await emailCode(page, oe); await page.fill('#em-code', codeOf(oe)); await page.waitForSelector('.cab-chip', { timeout: 15000 }); await settle(page);
    ok('с другого устройства по почте: то же объявление', JSON.stringify(await cards(page)) === JSON.stringify(before)); await S('8-other-device');
    ok('на странице нет ошибок JS', errs.length === 0, errs.join('|'));
    await ctx.close();
  }

  console.log('== почта выключена');
  config.emailLogin = false;
  { const { ctx, page, errs } = await newPage({ width: 390, height: 844 }, true); await q('DELETE FROM auth_throttle'); await page.goto(base + '/account/'); await page.waitForSelector('.acc-empty .btn-y'); await page.click('.acc-empty .btn-y'); await page.waitForSelector('.modal');
    await sleep(500); ok('нет кнопки почты, Telegram на месте', !(await page.$('[data-login-email]')) && (await text(page, '.modal')).includes('Войти через Telegram')); ok('нет ошибок JS', errs.length === 0, errs.join('|')); await ctx.close(); }
  config.emailLogin = true;
  await browser.close(); web.close(); await api.close();
  console.log(`итого: ok=${pass} fail=${fail}`); process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
