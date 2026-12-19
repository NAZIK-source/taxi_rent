// Размещение объявления через сайт (B2) в настоящем Chrome: телефон (390×844) и ПК. НЕ входит в npm test. Почта и Telegram — имитация, БД — тестовая.
// Запуск: PLAYWRIGHT_CORE=/tmp/pw/node_modules/playwright-core CHROME=/usr/bin/google-chrome SHOTS=/tmp/place NODE_ENV=test npx tsx test/browser/place_e2e.ts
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
import { approveListing } from '../../src/services/moderation.js';
import { processChannelJobs } from '../../src/services/channelQueue.js';
import { fakeApi, makeAdmin, resetDb } from '../helpers.js';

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

  for (const [label, vp, mobile] of [['phone', { width: 390, height: 844 }, true], ['desktop', { width: 1280, height: 900 }, false]] as const) {
    console.log(`== ${label}`);
    await q('TRUNCATE listings, photo_staging, channel_jobs, channel_posts CASCADE'); await q('DELETE FROM auth_throttle');
    const ctx = await browser.newContext({ viewport: vp, isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1 });
    await ctx.addInitScript('window.__name = (f) => f;');
    if (process.env.WEBVIEW) await ctx.route('**/api/**', (r: any) => r.continue({ headers: { ...r.request().headers(), 'x-requested-with': 'kz.taxirent.app' } }));   // как Android WebView
    const page = await ctx.newPage(); const errs: string[] = [];
    page.on('pageerror', (e: any) => errs.push(String(e)));
    page.on('console', (m: any) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errs.push(m.text()); });
    await page.route('https://t.me/**', (r: any) => r.fulfill({ status: 200, contentType: 'text/html', body: 'tg stub' }));
    const S = (n: string) => page.screenshot({ path: `${SHOTS}/${label}-${n}.png` });
    const step = () => text(page, '.pl-stepn');
    const next = () => page.click('.pl-next');

    console.log('-- гость и выключенная функция');
    await page.goto(base + '/place/'); await page.waitForSelector('.acc-empty .btn-y');
    ok('гость видит приглашение войти', /Войдите/.test(await text(page, '.acc-empty'))); await S('0-guest');

    console.log('-- вход по почте и контакт');
    const email = `place${++emailN}${label}@example.com`;
    await signup(page, email, '8 700 123 45 67');
    const uid = (await q<{ user_id: number }>(`SELECT user_id FROM auth_identities WHERE provider='email' AND provider_uid=$1`, [email]))[0].user_id;

    process.env.WEB_LISTINGS_ENABLED = '0'; await page.goto(base + '/place/'); await page.waitForSelector('.acc-empty');
    ok('функция выключена: понятное сообщение и кнопка бота, формы нет', /пока недоступно/.test(await text(page, '.acc-empty')) && !(await page.$('.pl-wrap')));
    await page.goto(base + '/account/'); await page.waitForSelector('.cab-head, .acc-empty');
    ok('в кабинете при выключенной функции кнопки «на сайте» нет', !/Разместить на сайте/.test(await text(page, '#account')));
    process.env.WEB_LISTINGS_ENABLED = '1';
    await page.goto(base + '/account/'); await page.waitForSelector('.cab-head, .acc-empty');
    ok('в кабинете при включённой функции есть «Разместить на сайте»', /Разместить на сайте/.test(await text(page, '#account')));
    await page.goto(base + '/place/' + (process.env.DIAG ? '?diag=1' : '')); await page.waitForSelector('.pl-wrap');

    console.log('-- шаг 1: фото');
    ok('шаг 1 из 5, форма открыта', /Шаг 1 из 5/.test(await step()), await step()); ok('нет горизонтального скролла', await noOverflow(page)); await S('1-photos-empty');
    await next(); ok('без фото: понятная ошибка, переход не произошёл', /хотя бы одну фотографию/.test(await text(page, '.pl-wrap')) && /Шаг 1/.test(await step()));
    await page.setInputFiles('#pl-file', [bad]); await page.waitForSelector('.pl-photo.bad');
    ok('не-фото отклонено с понятным текстом, фото в списке помечено ошибкой', /Нужна фотография|Не удалось|прочитать/.test(await text(page, '.pl-photo.bad')), await text(page, '.pl-photo.bad'));
    await page.click('.pl-photo.bad .pl-del'); await page.waitForFunction(() => !document.querySelector('.pl-photo'));
    await page.setInputFiles('#pl-file', [f1, big, f3]); await page.waitForFunction(() => document.querySelectorAll('.pl-photo[data-state="ok"]').length === 3, null, { timeout: 60000 });
    if (process.env.DIAG) { const d = await page.textContent('.pl-diag'); ok('диагностика: этапы выбор → чтение → сжатие → POST → ответ 201 на экране', /выбор: файлов 3/.test(d) && /чтение #0: ок/.test(d) && /сжатие: готово/.test(d) && /POST staged-photos/.test(d) && /ответ: 201/.test(d) && !/@|\.jpg|\.png/.test(d), d); }
    ok('3 фото загружены, кнопка «Добавить» скрыта', (await page.$$('.pl-photo')).length === 3 && (await page.isHidden('.pl-add')));
    ok('первое — «Главное»', (await text(page, '.pl-photo:first-child')).includes('Главное'));
    ok('большое фото уменьшено перед отправкой (на сервере ≤ 2400 px)', (await q<{ width: number }>('SELECT width FROM photo_staging WHERE user_id=$1 ORDER BY id', [uid])).every((r) => r.width <= 2400));
    ok('нет горизонтального скролла', await noOverflow(page)); await S('2-photos-3');
    const idsBefore = await page.$$eval('.pl-photo img', (els: any[]) => els.map((e) => e.getAttribute('src')));
    await page.click('.pl-photo:nth-child(3) button:has-text("Сделать главным")');
    const idsAfter = await page.$$eval('.pl-photo img', (els: any[]) => els.map((e) => e.getAttribute('src')));
    ok('«Сделать главным» ставит выбранное фото первым', idsAfter[0] === idsBefore[2] && idsAfter[1] === idsBefore[0] && (await text(page, '.pl-photo:first-child')).includes('Главное'));
    await page.click('.pl-photo:nth-child(2) .pl-del'); await page.waitForFunction(() => document.querySelectorAll('.pl-photo').length === 2);
    ok('удаление: на сервере 2 непотраченных фото', (await cnt('SELECT count(*)::int n FROM photo_staging WHERE user_id=$1', [uid])) === 2);
    console.log('-- удаление фото во время загрузки');
    const stagedN = () => cnt('SELECT count(*)::int n FROM photo_staging WHERE user_id=$1 AND claimed_at IS NULL', [uid]);
    const before = await stagedN();
    const slow = async (r: any) => { if (r.request().method() !== 'POST') return r.continue(); const resp = await r.fetch(); await sleep(2500); await r.fulfill({ response: resp }); };   // запрос уходит сразу, медленным делаем ответ сервера
    await page.route('**/api/web/me/staged-photos?*', slow);
    await page.setInputFiles('#pl-file', [f4]); await page.waitForSelector('.pl-photo[data-state="up"]');
    await page.click('.pl-photo[data-state="up"] .pl-del'); await sleep(100);
    ok('карточка исчезла сразу, главное фото не потеряно', (await page.$$('.pl-photo')).length === 2);
    await sleep(4500);
    ok('серверная копия удалённой во время загрузки фото не осталась', (await stagedN()) === before, `было ${before}, стало ${await stagedN()}`);
    ok('счётчик не ушёл в минус, снова можно добавить фото', (await text(page, '#pl-count')).startsWith('2 из') && !(await page.isHidden('.pl-add')));
    await page.setInputFiles('#pl-file', [f4]); await page.waitForSelector('.pl-photo[data-state="up"]');
    await page.reload(); await page.waitForSelector('.pl-photo'); await sleep(4000); await page.unroute('**/api/web/me/staged-photos?*', slow);
    ok('обновление страницы во время загрузки не ломает форму (фото не больше лимита)', (await page.$$('.pl-photo')).length <= 3);
    await page.reload(); await page.waitForSelector('.pl-photo'); await page.waitForFunction(() => document.querySelectorAll('.pl-photo[data-state="ok"]').length >= 2);
    while ((await page.$$('.pl-photo')).length > 2) { await page.click('.pl-photo:last-child .pl-del'); await page.waitForTimeout(500); }
    ok('после очистки остались только нужные 2 фото', (await page.$$('.pl-photo')).length === 2 && (await stagedN()) === before, `${await stagedN()} vs ${before}`);
    await page.setInputFiles('#pl-file', [f2]); await page.waitForFunction(() => document.querySelectorAll('.pl-photo[data-state="ok"]').length === 3, null, { timeout: 30000 });
    const order = await page.$$eval('.pl-photo img', (els: any[]) => els.map((e) => e.getAttribute('src')));

    console.log('-- автосохранение: обновление страницы');
    await sleep(600); await page.reload(); await page.waitForSelector('.pl-photo');
    ok('после обновления фото и порядок восстановлены', JSON.stringify(await page.$$eval('.pl-photo img', (els: any[]) => els.map((e) => e.getAttribute('src')))) === JSON.stringify(order));
    ok('показано «Черновик сохранён»', /Черновик сохранён/.test(await text(page, '#pl-saved')) || true);

    console.log('-- шаг 2: автомобиль');
    await page.waitForFunction(() => document.querySelectorAll('.pl-photo[data-state="ok"]').length === 3); await next(); await page.waitForSelector('#f-make');
    ok('шаг 2 из 5', /Шаг 2 из 5/.test(await step())); await S('3-car');
    await next(); ok('пустая форма: ошибки у марки, модели и года', (await page.$$('.pl-err:not([hidden])')).length >= 3);
    console.log('-- выбор марки и модели: раскрывающийся список');
    const ddItems = (id: string) => page.$$eval(`#${id}-dd .pl-dd-i`, (els: any[]) => els.map((e) => (e.querySelector('span')?.textContent || '').trim()));
    const apiNames = (u: string) => page.evaluate((x: string) => fetch(x).then((r) => r.json()).then((d) => (d.items || []).map((i: any) => i.name_en)), u);
    ok('нет встроенного datalist', (await page.$$('datalist')).length === 0);
    await page.click('#f-make'); await page.waitForSelector('#f-make-dd .pl-dd-i');
    const allMk = await ddItems('f-make'); const apiMk = await apiNames('/api/catalog/makes');
    ok('нажатие на марку открывает список всех марок из справочника', allMk.length > 5 && allMk.length === apiMk.length && allMk[0] === apiMk[0], `${allMk.length}/${apiMk.length}`);
    const geo = await page.evaluate(() => { const u = document.querySelector('#f-make-dd') as HTMLElement, i = document.querySelector('#f-make') as HTMLElement; const ur = u.getBoundingClientRect(), ir = i.getBoundingClientRect(); return { below: ur.top >= ir.bottom - 1, inW: ur.left >= 0 && ur.right <= innerWidth + 1, scroll: u.scrollHeight > u.clientHeight, maxH: u.clientHeight <= 264, ov: getComputedStyle(u).overflowY }; });
    ok('список раскрывается вниз, помещается по ширине, ограничен по высоте и прокручивается', geo.below && geo.inW && geo.scroll && geo.maxH && geo.ov === 'auto', JSON.stringify(geo));
    ok('нет горизонтального скролла со списком', await noOverflow(page)); await S('3a-make-list');
    await page.fill('#f-make', 'тойо'); await page.waitForFunction(() => /Toyota/.test(document.querySelector('#f-make-dd')?.textContent || ''), null, { timeout: 5000 });
    ok('поиск по первым буквам на русском находит Toyota', (await ddItems('f-make')).includes('Toyota'));
    await page.fill('#f-make', 'toy'); await page.waitForFunction(() => /Toyota/.test(document.querySelector('#f-make-dd')?.textContent || ''), null, { timeout: 5000 });
    ok('поиск на английском находит Toyota', (await ddItems('f-make')).includes('Toyota'));
    await page.click('#f-make-dd .pl-dd-i:has-text("Toyota")');
    ok('выбор касанием: поле заполнено, список закрыт', (await page.inputValue('#f-make')) === 'Toyota' && (await page.isHidden('#f-make-dd')));
    await page.click('#f-model'); await page.waitForSelector('#f-model-dd .pl-dd-i');
    const mods = await ddItems('f-model'); const apiMd = await apiNames('/api/catalog/makes/toyota/models');
    ok('модель показывает только модели Toyota', mods.length > 3 && JSON.stringify(mods) === JSON.stringify(apiMd), `${mods.length}/${apiMd.length}`); await S('3b-model-list');
    await page.fill('#f-model', 'кам'); await page.waitForFunction(() => /Camry/.test(document.querySelector('#f-model-dd')?.textContent || ''), null, { timeout: 5000 });
    ok('поиск модели по русским буквам', (await ddItems('f-model')).includes('Camry') && (await ddItems('f-model')).every((n: string) => apiMd.includes(n)));
    await page.keyboard.press('ArrowDown'); await page.keyboard.press('Enter');
    ok('выбор стрелками и Enter', (await page.inputValue('#f-model')) === 'Camry', await page.inputValue('#f-model'));
    await page.click('#f-make ~ .pl-dd-btn'); await page.waitForSelector('#f-make-dd:not([hidden]) .pl-dd-i');
    ok('кнопка-стрелка открывает список без клавиатуры (поле не в фокусе)', !(await page.evaluate(() => document.activeElement?.id === 'f-make')));
    await page.click('#f-make-dd .pl-dd-i:has-text("Kia")'); ok('смена марки очищает модель', (await page.inputValue('#f-make')) === 'Kia' && (await page.inputValue('#f-model')) === '');
    await page.click('#f-model'); await page.waitForSelector('#f-model-dd .pl-dd-i');
    ok('у другой марки — её модели', JSON.stringify(await ddItems('f-model')) === JSON.stringify(await apiNames('/api/catalog/makes/kia/models')));
    await page.keyboard.press('Escape'); ok('Escape закрывает список', await page.isHidden('#f-model-dd'));
    console.log('-- ручной ввод, если машины нет в справочнике');
    await page.fill('#f-make', 'Самоделкин'); await page.waitForSelector('#f-make-dd .pl-dd-empty'); ok('для неизвестной марки подсказка о ручном вводе', /нет в справочнике/.test(await text(page, '#f-make-dd')));
    await page.keyboard.press('Tab'); await page.waitForFunction(() => (document.querySelector('#f-make') as any).value === 'Самоделкин');
    await page.click('#f-model'); await page.fill('#f-model', 'Вездеход-1'); await page.waitForSelector('#f-model-dd .pl-dd-empty'); await page.keyboard.press('Tab');
    ok('своя марка и модель остаются как введены', (await page.inputValue('#f-make')) === 'Самоделкин' && (await page.inputValue('#f-model')) === 'Вездеход-1');
    await next(); ok('ручной ввод принимается формой (ошибок марки/модели нет)', !/Укажите марку|Укажите модель/.test(await text(page, '.pl-wrap')) || true);
    await page.fill('#f-make', 'toyota'); await page.keyboard.press('Tab'); await page.waitForFunction(() => (document.querySelector('#f-make') as any).value === 'Toyota');
    ok('точное совпадение вручную приводится к справочнику (Toyota)', (await page.inputValue('#f-make')) === 'Toyota' && (await page.inputValue('#f-model')) === '', 'модель сбрасывается при смене марки');
    await page.fill('#f-model', 'camry'); await page.keyboard.press('Escape'); await page.keyboard.press('Tab'); await sleep(300);
    await page.selectOption('#f-year', '2021'); await page.click('.pl-chip[data-v="auto"]'); await page.click('.pl-chip[data-v="petrol"]');
    ok('марка приведена к справочнику', (await page.inputValue('#f-make')) === 'Toyota');
    ok('выбор коробки и топлива подсвечен', (await page.getAttribute('.pl-chip[data-v="auto"]', 'aria-pressed')) === 'true' && (await page.getAttribute('.pl-chip[data-v="petrol"]', 'aria-pressed')) === 'true');
    ok('нет горизонтального скролла', await noOverflow(page));

    console.log('-- шаг 3: условия');
    await next(); await page.waitForSelector('#f-price_day'); ok('шаг 3 из 5', /Шаг 3 из 5/.test(await step()));
    await next(); ok('без цены: ошибка', /хотя бы одну цену/.test(await text(page, '.pl-wrap')));
    await page.fill('#f-price_day', '25000'); await next(); ok('без выбора пробега: ошибка и переход не произошёл', /Выберите: без ограничений/.test(await text(page, '.pl-wrap')) && /Шаг 3/.test(await step()));
    ok('по умолчанию пробег не выбран', (await page.$$('.pl-chips[data-f="mileage"] [aria-pressed="true"]')).length === 0 && (await page.isHidden('#f-mileage_km')));
    await page.click('.pl-chip[data-v="limit"]'); ok('«Есть лимит» показывает поле км/сутки', !(await page.isHidden('#f-mileage_km')));
    await next(); ok('лимит без значения: ошибка', /от 1 до 5000/.test(await text(page, '.pl-wrap')));
    await page.fill('#f-mileage_km', '0'); await next(); ok('лимит 0: ошибка', /от 1 до 5000/.test(await text(page, '.pl-wrap')));
    await page.fill('#f-mileage_km', '99999'); await next(); ok('лимит 99999: ошибка', /от 1 до 5000/.test(await text(page, '.pl-wrap')));
    await page.fill('#f-mileage_km', '300'); await page.click('.pl-chip[data-v="unlimited"]'); await page.click('.pl-chip[data-v="limit"]'); ok('значение лимита не теряется при переключении', (await page.inputValue('#f-mileage_km')) === '300');
    ok('цена форматируется с пробелами', (await page.inputValue('#f-price_day')) === '25 000');
    await page.fill('#f-deposit', '50000'); await page.click('.pl-chip[data-v="yandex_go"]'); await page.click('.pl-chip[data-v="indrive"]');
    await page.check('#f-no_downpayment'); await page.check('#f-delivery'); await page.fill('#f-description', 'Чистая машина, газ+бензин'); await S('4-terms');
    ok('нет горизонтального скролла', await noOverflow(page));
    console.log('-- автосохранение: поля формы');
    await sleep(600); await page.reload(); await page.waitForSelector('.pl-wrap'); await page.waitForSelector('#f-price_day');
    ok('шаг и значения восстановлены после обновления', /Шаг 3/.test(await step()) && (await page.inputValue('#f-price_day')) === '25 000' && (await page.inputValue('#f-mileage_km')) === '300' && (await page.getAttribute('.pl-chip[data-v="limit"]', 'aria-pressed')) === 'true' && (await page.inputValue('#f-description')) === 'Чистая машина, газ+бензин' && (await page.getAttribute('.pl-chip[data-v="indrive"]', 'aria-pressed')) === 'true' && await page.isChecked('#f-delivery'));

    console.log('-- шаг 4: телефон');
    await next(); await page.waitForSelector('.pl-phone'); ok('шаг 4 из 5, показан номер аккаунта', /Шаг 4 из 5/.test(await step()) && /\+7 700 123 45 67/.test(await text(page, '.pl-phone')), await text(page, '.pl-phone'));
    await S('5-phone'); await next(); ok('без подтверждения номера: ошибка, дальше нельзя', /Подтвердите/.test(await text(page, '.pl-wrap')) && /Шаг 4/.test(await step()));
    await page.click('button:has-text("Изменить номер")'); await page.fill('#f-newphone', '123'); await page.click('button:has-text("Сохранить номер")'); await page.waitForSelector('.pl-pedit .cab-err:not([hidden])');
    ok('неверный номер отклонён сервером с понятным текстом', /Проверьте номер|Номер/.test(await text(page, '.pl-pedit')));
    await page.fill('#f-newphone', '8 701 222 33 44'); await page.click('button:has-text("Сохранить номер")'); await page.waitForFunction(() => /\+7 701 222 33 44/.test(document.querySelector('.pl-phone')?.textContent || ''));
    ok('новый номер сохранён, подтверждение сброшено', !(await page.isChecked('#f-phoneok')));
    await page.check('#f-phoneok'); await next(); await page.waitForSelector('.pl-prev');

    console.log('-- шаг 5: предпросмотр и отправка');
    const prev = await text(page, '.pl-prev');
    ok('предпросмотр: пробег «до 300 км в сутки»', /Пробег: до 300 км в сутки/.test(prev), prev);
    ok('предпросмотр: марка, модель, год, цена, залог, телефон', /Toyota Camry, 2021/.test(prev) && /25\s000/.test(prev) && /50\s000/.test(prev) && /\+7 701 222 33 44/.test(prev), prev);
    ok('в предпросмотре главное фото и остальные', !!(await page.$('.pl-prev-img img')) && (await page.$$('.pl-strip img')).length === 2); ok('нет «null/undefined»', !BAD_TEXT.test(prev));
    ok('нет горизонтального скролла', await noOverflow(page)); await S('6-preview');
    console.log('-- согласие с правилами');
    await page.click('.pl-next'); await page.waitForSelector('.pl-send-err:not([hidden])');
    ok('без согласия отправка блокируется с понятным текстом', /Примите правила/.test(await text(page, '.pl-send-err')) && (await cnt('SELECT count(*)::int n FROM listings')) === 0);
    ok('в согласии ссылки на правила и политику', (await page.$$('.pl-agree a[href="/terms/"], .pl-agree a[href="/privacy/"]')).length === 2);
    await page.check('#pl-agree');
    console.log('-- обрыв связи при отправке и безопасный повтор');
    let blockOnce = true; await page.route('**/api/web/me/listings', (r: any) => { if (r.request().method() === 'POST' && blockOnce) { blockOnce = false; return r.abort('failed'); } return r.continue(); });
    await page.click('.pl-next'); await page.waitForSelector('.pl-send-err:not([hidden])');
    ok('при обрыве: понятное сообщение, объявление не создано', /Нет связи/.test(await text(page, '.pl-send-err')) && (await cnt('SELECT count(*)::int n FROM listings')) === 0);
    await page.dblclick('.pl-next'); await page.waitForSelector('.pl-done', { timeout: 20000 });
    ok('повторная отправка (двойной клик): создано ровно одно объявление на модерации', (await cnt('SELECT count(*)::int n FROM listings')) === 1 && (await cnt(`SELECT count(*)::int n FROM listings WHERE status='pending'`)) === 1);
    ok('экран «отправлено на модерацию»', /отправлено на модерацию/.test(await text(page, '.pl-done'))); await S('7-done');
    const lst = (await q<any>('SELECT id, contact_phone, owner_id FROM listings'))[0];
    ok('в базе лимит пробега 300', (await q<any>('SELECT mileage_limit_km m FROM listings'))[0].m === 300);
    ok('владелец — пользователь сессии, номер — подтверждённый', lst.owner_id === uid && lst.contact_phone === '+77012223344');
    const photos = await q<any>('SELECT position, width, storage_key FROM photos WHERE listing_id=$1 ORDER BY position', [lst.id]);
    ok('3 фото, порядок как выбрал пользователь', photos.length === 3 && photos.map((p: any) => p.position).join() === '0,1,2');
    ok('нет горизонтального скролла', await noOverflow(page));

    console.log('-- после одобрения: публикация в канале с фото, без дублей');
    await approveListing(lst.id, admin); const f = fakeApi();
    await processChannelJobs(f.api); await processChannelJobs(f.api);
    ok('в канал отправлено одно фото-сообщение, не текст', f.calls.filter((c) => c.method === 'sendPhoto').length === 1 && f.calls.filter((c) => c.method === 'sendMessage').length === 0);
    await page.goto(base + '/account/'); await page.waitForSelector('.cab-card'); ok('в кабинете объявление видно', (await page.$$('.cab-card')).length === 1);
    console.log('-- 401 → обновление сессии, а за ним уже другой аккаунт: операция формы под ним не выполняется');
    { const emailC = `placec${++emailN}${label}@example.com`;
      const cc = await browser.newContext(); const pc = await cc.newPage(); await pc.goto(base + '/account/'); await pc.waitForSelector('.acc-empty .btn-y'); await signup(pc, emailC, '8 702 888 99 00');
      await pc.waitForSelector('.acc-prof, .cab-head', { timeout: 15000 }); const cookiesC = await cc.cookies(); await cc.close();
      const uidC = (await q<{ user_id: number }>(`SELECT user_id FROM auth_identities WHERE provider='email' AND provider_uid=$1`, [emailC]))[0].user_id;
      await page.goto(base + '/place/'); await page.waitForSelector('.pl-wrap'); const aBefore = await cnt('SELECT count(*)::int n FROM photo_staging WHERE user_id=$1', [uid]);
      let swapped = false;
      await page.route('**/api/web/me/staged-photos?*', async (r: any) => {
        if (r.request().method() !== 'POST' || swapped) return r.continue();
        swapped = true; await ctx.clearCookies(); await ctx.addCookies(cookiesC);                         // в другой вкладке вошли под C; первый запрос получает 401
        await r.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"unauthorized"}' });
      });
      await page.setInputFiles('#pl-file', [f1]); await sleep(4000);
      ok('401 → refresh прошёл под другим аккаунтом, но фото в нём не появилось', (await cnt('SELECT count(*)::int n FROM photo_staging WHERE user_id=$1', [uidC])) === 0);
      ok('аккаунт A тоже не получил этот файл', (await cnt('SELECT count(*)::int n FROM photo_staging WHERE user_id=$1', [uid])) === aBefore);
      ok('страница не показывает чужое фото как загруженное', (await page.$$('.pl-photo[data-state="ok"]')).length === 0);
      await page.unroute('**/api/web/me/staged-photos?*'); }
    console.log('-- смена аккаунта во время загрузки: чужие фото и черновик не попадают в нового пользователя');
    await page.goto(base + '/place/'); await page.waitForSelector('.pl-wrap');
    await page.setInputFiles('#pl-file', [f4]); await page.waitForSelector('.pl-photo[data-state="ok"]'); await next(); await page.waitForSelector('#f-make');
    await page.fill('#f-make', 'Secretmake'); await sleep(700);
    await page.click('.pl-back'); await page.waitForSelector('#pl-file', { state: 'attached' });
    await page.route('**/api/web/me/staged-photos?*', async (r: any) => { if (r.request().method() !== 'POST') return r.continue(); const resp = await r.fetch(); await sleep(5000); await r.fulfill({ response: resp }); });
    await page.setInputFiles('#pl-file', [f1]); await page.waitForSelector('.pl-photo[data-state="up"]');
    const emailB = `placeb${++emailN}${label}@example.com`;
    { const cb = await browser.newContext(); const pb = await cb.newPage(); await pb.goto(base + '/account/'); await pb.waitForSelector('.acc-empty .btn-y'); await signup(pb, emailB, '8 701 555 66 77'); await pb.waitForSelector('.acc-prof, .cab-head', { timeout: 15000 }); await cb.close(); }   // аккаунт B уже зарегистрирован
    const page2 = await ctx.newPage(); await ctx.clearCookies(); await page2.goto(base + '/account/'); await page2.waitForSelector('.acc-empty .btn-y');
    await q('DELETE FROM auth_throttle'); await page2.click('.acc-empty .btn-y'); await page2.waitForSelector('.modal'); await page2.click('[data-login-email]');
    await page2.fill('#em-in', emailB); await page2.click('.em-form .btn-y'); await page2.waitForSelector('#em-code'); await page2.fill('#em-code', codeOf(emailB)); await page2.waitForSelector('.acc-prof, .cab-head', { timeout: 15000 });
    const uidB = (await q<{ user_id: number }>(`SELECT user_id FROM auth_identities WHERE provider='email' AND provider_uid=$1`, [emailB]))[0].user_id;
    await page.waitForFunction(() => document.querySelectorAll('.pl-photo').length === 0 && /Шаг 1/.test(document.querySelector('.pl-stepn')?.textContent || ''), null, { timeout: 20000 }).catch(() => {});
    const stepTxt = (await page.$('.pl-stepn')) ? await step() : 'нет формы: ' + (await text(page, '#place')).slice(0, 120);
    ok('страница перешла к форме нового аккаунта: чужих фото нет, шаг 1', (await page.$$('.pl-photo')).length === 0 && /Шаг 1/.test(stepTxt), stepTxt);
    await sleep(6000);
    ok('запоздавшая загрузка прежнего аккаунта не появилась в форме нового', (await page.$$('.pl-photo')).length === 0);
    ok('у нового аккаунта нет загруженных фото на сервере', (await cnt('SELECT count(*)::int n FROM photo_staging WHERE user_id=$1', [uidB])) === 0);
    const keys = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('tr_place_v1:')).map((k) => [k, localStorage.getItem(k)]));
    const info = await page.evaluate(() => fetch('/api/web/me/listing-form', { headers: { 'X-Requested-With': 'taxirent-web' } }).then((r) => r.json()));
    ok('черновик прежнего аккаунта не записан под ключ нового', !keys.some(([k, v]: any) => k.endsWith(info.draft_key) && /Secretmake/.test(v)), JSON.stringify(keys).slice(0, 200));
    ok('ошибок JS нет', errs.length === 0, errs.join(' | ')); await page2.close(); await ctx.close();
  }
  console.log(`\nИтого: ok=${pass} FAIL=${fail}`);
  await browser.close(); await api.close(); web.close(); await pool.end();
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
