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
    await upsertTelegramUser({ id: tg, username: 'n' + tg, name: 'Новый Человек' }, { webRegistration: true });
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
    ok('на шаге почты есть «Войти по паролю»', !!(await page.$('[data-login-password]')));
    await page.click('[data-login-password]'); await page.waitForSelector('#pw-in');
    ok('форма пароля: почта, пароль, «Забыли пароль?», вход по коду', !!(await page.$('#pw-email')) && !!(await page.$('[data-forgot]')) && /Войти по коду/.test(await text(page, '.modal')));
    await page.fill('#pw-email', 'nobody@example.com'); await page.fill('#pw-in', 'wrong-password-123'); await page.click('.em-form .btn-y'); await page.waitForSelector('.modal-err:not([hidden])');
    ok('неверные данные: нейтральная ошибка', /Неверная почта или пароль/.test(await text(page, '.modal-err')));
    await page.click('[data-forgot]'); await page.waitForSelector('#rs-in');
    ok('восстановление: поле почты с подставленным адресом', (await page.inputValue('#rs-in')) === 'nobody@example.com');
    await page.click('.modal .btn-line:has-text("Назад ко входу по паролю")'); await page.click('.modal .btn-line:has-text("Войти по коду")'); await page.waitForSelector('#em-in');
    await page.fill('#em-in', 'не-почта'); await page.click('.em-form .btn-y');
    ok('неверный адрес: понятная ошибка, запрос не ушёл', /Проверьте адрес/.test(await text(page, '.modal')) && outbox.length === sent0);
    await page.fill('#em-in', email); await page.click('.em-form .btn-y'); await page.waitForSelector('#em-code');
    const t1 = await text(page, '.modal');
    ok('экран кода: маска адреса, таймер, повтор заблокирован, полный адрес не показан', /p\*+@example\.com/.test(t1) && /действует ещё \d:\d\d/.test(t1) && (await page.isDisabled('.modal .btn-line')) && !t1.includes(email));
    ok('поле кода: numeric / one-time-code', (await page.getAttribute('#em-code', 'inputmode')) === 'numeric' && (await page.getAttribute('#em-code', 'autocomplete')) === 'one-time-code');
    ok('письмо ушло один раз', outbox.filter((m) => m.to === email).length === 1); await S('2-code');
    ok('адрес на отдельной строке и не рвёт слово домена', await page.evaluate(() => { const a = document.querySelector('.em-addr') as HTMLElement; const m = document.querySelector('.modal') as HTMLElement; const r = a.getBoundingClientRect(); return getComputedStyle(a).display === 'block' && a.scrollWidth <= a.clientWidth + 1 && r.right <= m.getBoundingClientRect().right + 1 && r.height < 40; }));
    const code = codeOf(email); const wrong = code === '000000' ? '111111' : '000000';
    await page.fill('#em-code', wrong); await page.waitForFunction(() => /Неверный код/.test(document.querySelector('.modal')!.textContent || ''));
    ok('неверный код: осталось 4 попытки', /Осталось попыток: 4/.test(await text(page, '.modal')));
    await page.fill('#em-code', code); await page.waitForSelector('.modal .btn-y:has-text("Создать аккаунт")');
    ok('новый адрес: «Создать аккаунт» и «У меня уже есть аккаунт»', (await text(page, '.modal')).includes('У меня уже есть аккаунт'));
    await page.click('.modal .btn-y:has-text("Создать аккаунт")'); await page.waitForSelector('[data-skip-password]');
    ok('после регистрации предложено создать пароль (можно пропустить)', (await text(page, '.modal')).includes('Создайте пароль') && !!(await page.$('#of-pw')));
    await page.click('[data-skip-password]'); await page.waitForSelector('#reg-phone');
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
    ok('«Способы входа» раскрыты, пока есть что подключить', (await page.getAttribute('.cab-login', 'open')) !== null);
    const prof = await text(page, '.cab-login');
    ok('«Способы входа»: Telegram не подключён, почта подключена, контакт отдельно', /Telegram не подключён/.test(prof) && /p\*+@example\.com/.test(prof) && /Контактный телефон \+77012345678/.test(prof) && (await text(page, '.acc-login')).includes('почта'));
    ok('есть кнопка «Подключить Telegram»', !!(await page.$('[data-link-tg]')));
    ok('нет горизонтального скролла в кабинете', await noOverflow(page)); await S('4-profile');
    console.log('-- «Разместить авто» для пользователя только с почтой');
    let popups = 0; ctx.on('page', () => { popups++; });
    const usersN = async () => (await q('SELECT count(*)::int n FROM users'))[0].n as number;
    const placeTg = 984100 + (mobile ? 0 : 1); const u0 = await usersN();
    const dlgText = async () => (await text(page, '.modal-ov .modal')) || '';
    const closeDlg = async () => { await page.click('.modal-ov .btn-line:has-text("Отмена"), .modal-ov .btn-line:has-text("Закрыть")'); await page.waitForSelector('.modal-ov', { state: 'detached' }); };
    ok('у пользователя почты Telegram не подключён', (await q(`SELECT count(*)::int n FROM auth_identities WHERE user_id=$1 AND provider='telegram'`, [uid]))[0].n === 0);
    // Кнопка в шапке и пункт мобильного меню — обычная ссылка на веб-размещение /place/ (коммит 9eec0a3): переход внутри сайта,
    // без вкладки бота, без создания пользователей и без диалога. Проверки безопасности прежние: новая вкладка не открыта, пользователей не прибавилось.
    const navLinks: [string, () => Promise<void>][] = [
      [mobile ? 'мобильное меню' : 'шапка', async () => { if (mobile) { if (await page.isHidden('#mnav')) await page.click('#burger'); await page.click('#mnav a.btn-y'); } else await page.click('.hdr-cta'); }],
    ];
    for (const [name, fn] of navLinks) {
      const p0 = popups; await fn(); await page.waitForURL(/\/place\//);
      ok(`${name}: переход на /place/ внутри сайта, вкладка бота не открыта, диалога нет, пользователей не прибавилось`, new URL(page.url()).pathname === '/place/' && popups === p0 && !(await page.$('.modal-ov [data-place-link]')) && (await usersN()) === u0);
      await page.goBack(); await page.waitForSelector('.acc-empty a.btn-y');
    }
    const clickers: [string, () => Promise<void>][] = [
      ['пустой кабинет', async () => { await page.click('.acc-empty a.btn-y:has-text("Разместить авто")'); }],
    ];
    for (const [name, fn] of clickers) {
      const p0 = popups; await fn(); await page.waitForSelector('.modal-ov [data-place-link]');
      ok(`${name}: вместо перехода в бота — предложение подключить Telegram, новая вкладка не открыта`, (await dlgText()).includes('Сначала подключите Telegram') && popups === p0 && (await usersN()) === u0);
      if (name === 'пустой кабинет') { ok('нет горизонтального скролла в окне', await noOverflow(page)); await S('9-place-telegram'); }
      await page.click('.modal-ov .btn-line:has-text("Отмена")'); await page.waitForSelector('.modal-ov', { state: 'detached' });
    }
    ok('отмена: Telegram не привязан, пользователей не прибавилось', (await q(`SELECT count(*)::int n FROM auth_identities WHERE user_id=$1 AND provider='telegram'`, [uid]))[0].n === 0 && (await usersN()) === u0);
    console.log('-- конфликт: Telegram уже принадлежит другому аккаунту');
    await page.click('.acc-empty a.btn-y:has-text("Разместить авто")'); await page.waitForSelector('[data-place-link]'); await page.click('[data-place-link]'); await page.waitForSelector('.modal-ov .matchnum');
    { const num = Number(await page.textContent('.modal-ov .matchnum')); const id = (await q<{ id: string }>(`SELECT id FROM auth_challenges WHERE status='pending' AND purpose='link' ORDER BY created_at DESC LIMIT 1`))[0].id; await confirmChallengeByBot(id, TG.owner, num); }
    await page.waitForSelector('.modal-ov .modal-err', { timeout: 15000 });
    ok('конфликт: объяснение, как войти в исходный аккаунт; без автообъединения', /уже связан с другим аккаунтом/.test(await dlgText()) && /выйдите и войдите через Telegram/.test(await dlgText()) && /не объединяются/.test(await dlgText()));
    ok('конфликт: владелец Telegram и данные не тронуты', (await q(`SELECT user_id FROM auth_identities WHERE provider='telegram' AND provider_uid=$1`, [String(TG.owner)]))[0].user_id === owner.id && (await usersN()) === u0); await S('10-place-conflict');
    await page.click('.modal-ov .btn-line:has-text("Закрыть")'); await page.waitForSelector('.modal-ov', { state: 'detached' });
    console.log('-- подключение Telegram и размещение');
    await page.click('.acc-empty a.btn-y:has-text("Разместить авто")'); await page.waitForSelector('[data-place-link]'); await page.click('[data-place-link]'); await page.waitForSelector('.modal-ov .matchnum');
    { const num = Number(await page.textContent('.modal-ov .matchnum')); const id = (await q<{ id: string }>(`SELECT id FROM auth_challenges WHERE status='pending' AND purpose='link' ORDER BY created_at DESC LIMIT 1`))[0].id; await confirmChallengeByBot(id, placeTg, num); }
    await page.waitForSelector('[data-place-continue]', { timeout: 15000 });
    ok('после подключения: «Продолжить размещение» ведёт в бота', (await page.getAttribute('[data-place-continue]', 'href')) === 'https://t.me/TaxiRent_kz_bot' && (await dlgText()).includes('Telegram подключён')); await S('11-place-continue');
    ok('Telegram привязан к ТОМУ ЖЕ аккаунту, второго владельца нет', (await q(`SELECT user_id FROM auth_identities WHERE provider='telegram' AND provider_uid=$1`, [String(placeTg)]))[0].user_id === uid && (await usersN()) === u0);
    const botOwner = await upsertTelegramUser({ id: placeTg, username: 'pl', name: 'Через бота' });         // то, что сделает бот при /start и размещении
    ok('бот определяет того же владельца', botOwner.id === uid);
    const lid = await createCarListing(uid, car({ model: 'solaris' })); await approveListing(lid, admin);
    await page.click('[data-place-continue]'); await page.waitForSelector('.modal-ov', { state: 'detached' });
    await page.reload(); await page.waitForSelector('.cab-chip', { timeout: 15000 }); await settle(page);
    ok('объявление, размещённое в боте, видно в этом же кабинете', JSON.stringify(await cards(page)) === JSON.stringify([String(lid)]));
    await page.click('.cab-head a.btn-y:has-text("Разместить авто")'); await page.waitForTimeout(300);
    ok('подключённый пользователь: кнопка ведёт в бота без вопросов', !(await page.$('.modal-ov')));
    await logoutUi(page);
    await openLoginUi(page); await page.click('.modal .btn-y'); await page.waitForSelector('.matchnum');
    { const num = Number(await page.textContent('.matchnum')); const id = (await q<{ id: string }>(`SELECT id FROM auth_challenges WHERE status='pending' AND purpose='login' ORDER BY created_at DESC LIMIT 1`))[0].id; await confirmChallengeByBot(id, placeTg, num); }
    await page.waitForSelector('.cab-chip', { timeout: 15000 }); await settle(page);
    ok('вход через Telegram: то же объявление', JSON.stringify(await cards(page)) === JSON.stringify([String(lid)]));
    await logoutUi(page);
    await openLoginUi(page); await emailCode(page, email); await page.fill('#em-code', codeOf(email)); await page.waitForSelector('.cab-chip', { timeout: 15000 }); await settle(page);
    ok('вход по почте: то же объявление, второго владельца нет', JSON.stringify(await cards(page)) === JSON.stringify([String(lid)]) && (await usersN()) === u0);
    console.log('-- гость и связанный пользователь идут по ссылке как раньше');
    await logoutUi(page); await sleep(1000); const pg0 = popups;
    if (mobile) { if (await page.isHidden('#mnav')) await page.click('#burger'); await page.click('#mnav a.btn-y'); } else await page.click('.hdr-cta'); await page.waitForURL(/\/place\//); await sleep(800);
    ok('гость: «Разместить авто» — обычный переход на /place/ (не перехвачен), вкладка бота не открыта, окна подключения Telegram нет', new URL(page.url()).pathname === '/place/' && popups === pg0 && !(await page.$('.modal-ov [data-place-link]')), `popups=${popups} pg0=${pg0} url=${page.url()}`);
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
    ok('«Способы входа» раскрыты: почта подключаема, кнопка «Подключить»', (await page.getAttribute('.cab-login', 'open')) !== null && /Подключить/.test(await text(page, '[data-link-email]'))); const oe = newMail(); await page.click('[data-link-email]'); await page.waitForSelector('#em-in'); await S('6-link-email');
    await page.fill('#em-in', oe); await page.click('.em-form .btn-y'); await page.waitForSelector('#em-code'); await page.fill('#em-code', codeOf(oe));
    await page.waitForFunction(() => !document.querySelector('.modal-ov') && /почта/.test(document.querySelector('.acc-login')?.textContent || ''), null, { timeout: 15000 });
    ok('почта привязана к тому же аккаунту, окно закрылось', /Электронная почта\s+p\*+@example\.com/.test(await text(page, '.cab-login')) && !(await page.$('[data-link-email]')));
    if (/Пароль\s+не задан/.test(await text(page, '.cab-login'))) {   // тот же аккаунт во втором прогоне (мобильном) уже с паролем
      ok('в «Способах входа» есть строка «Пароль: не задан» и кнопка «Задать пароль»', /Пароль\s+не задан/.test(await text(page, '.cab-login')) && !!(await page.$('[data-set-password]')));
      await page.click('[data-set-password]'); await page.waitForSelector('#pc-new'); await page.fill('#pc-new', 'short'); await page.click('.em-form .btn-y'); await page.waitForSelector('.modal-err:not([hidden])');
      ok('слабый пароль отклонён понятным текстом', /минимум 6/.test(await text(page, '.modal-err')));
      await page.fill('#pc-new', 'Correct-Horse-9'); await page.click('.em-form .btn-y');
      await page.waitForFunction(() => !document.querySelector('.modal-ov') && /Пароль\s+задан/.test(document.querySelector('.cab-login')?.textContent || ''), null, { timeout: 15000 });
      ok('пароль задан, кнопка «Изменить пароль»', !!(await page.$('[data-set-password]')) && /Изменить пароль/.test(await text(page, '[data-set-password]')));
    } else ok('пароль уже задан в прошлом прогоне, кнопка «Изменить пароль»', !!(await page.$('[data-set-password]')));
    ok('дубля пользователя нет', (await q(`SELECT count(*)::int n FROM auth_identities WHERE provider='email' AND user_id=$1`, [owner.id]))[0].n === 1); await S('7-profile-both');
    await ctx.close(); ({ ctx, page, errs } = await newPage(vp as any, mobile));
    await openLoginUi(page); await emailCode(page, oe); await page.fill('#em-code', codeOf(oe)); await page.waitForSelector('.cab-chip', { timeout: 15000 }); await settle(page);
    ok('с другого устройства по почте: то же объявление', JSON.stringify(await cards(page)) === JSON.stringify(before)); await S('8-other-device');
    ok('на странице нет ошибок JS', errs.length === 0, errs.join('|'));
    await ctx.close();
  }

  console.log('== длинный адрес и уведомления');
  for (const [label, vp, mobile] of [['phone', { width: 360, height: 740 }, true], ['desktop', { width: 1280, height: 860 }, false]] as const) {
    const { ctx, page, errs } = await newPage(vp as any, mobile);
    const longMail = 'very.long.address.for.layout.testing.12345@subdomain.example-company-name-kazakhstan.com';
    await openLoginUi(page); await emailCode(page, longMail);
    const geo = await page.evaluate(() => { const a = document.querySelector('.em-addr') as HTMLElement; const m = document.querySelector('.modal') as HTMLElement; return { fits: a.scrollWidth <= a.clientWidth + 1 && a.getBoundingClientRect().right <= m.getBoundingClientRect().right + 1, text: a.textContent }; });
    ok(`${label}: длинный адрес помещается в окно (${geo.text})`, geo.fits && !(geo.text || '').includes(longMail) && (await noOverflow(page)));
    await shot(page, `${label}-12-long-address`); await ctx.close();
  }
  console.log('== уведомления при смене аккаунта');
  for (const [label, vp, mobile] of [['phone', { width: 390, height: 844 }, true], ['desktop', { width: 1280, height: 860 }, false]] as const) {
    let { ctx, page, errs } = await newPage(vp as any, mobile);
    const tgA = TG.owner, tgB = TG.old;
    await login(page, tgA); await settle(page);
    const toastsNow = () => page.evaluate(() => document.querySelectorAll('#toasts .toast').length);
    await page.click('.acc-prof button:has-text("Редактировать профиль")'); await page.waitForSelector('.cab-form');
    await page.route((u: URL) => u.pathname === '/api/web/me/profile', (r: any) => r.request().method() === 'PUT' ? r.abort() : r.continue());
    await page.fill('#pf-name', 'Алексей Б'); await page.click('.cab-form-acts .btn-y'); await page.waitForSelector('#toasts .toast-error');
    ok(`${label}: ошибка сохранения показана`, (await toastsNow()) >= 1);
    await page.unroute((u: URL) => u.pathname === '/api/web/me/profile').catch(() => {});
    await logoutUi(page);
    ok(`${label}: после выхода старых уведомлений нет (без ожидания таймера)`, (await toastsNow()) === 0);
    await login(page, tgB, false); await settle(page);
    ok(`${label}: у другого пользователя нет чужих уведомлений`, (await toastsNow()) === 0 && !/Профиль|Нет связи/.test(await text(page, 'body').catch(() => '')));
    await shot(page, `${label}-13-other-user-no-toasts`);
    // запоздавший ответ старой сессии не показывает ничего
    await page.click('.acc-prof button:has-text("Редактировать профиль")'); await page.waitForSelector('.cab-form');
    await page.route((u: URL) => u.pathname === '/api/web/me/profile', async (r: any) => { if (r.request().method() !== 'PUT') return r.continue(); const resp = await r.fetch(); await sleep(1500); await r.fulfill({ response: resp }); });
    await page.fill('#pf-name', 'Старый Аккаунт 2'); await page.click('.cab-form-acts .btn-y'); await logoutUi(page);
    await sleep(2200);
    ok(`${label}: запоздалый ответ после выхода уведомлений не создаёт`, (await toastsNow()) === 0);
    ok(`${label}: нет ошибок JS`, errs.length === 0, errs.join('|'));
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
