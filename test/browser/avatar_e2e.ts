// Аватар владельца в браузере (телефон и ПК): выбор, круглый предпросмотр, сохранение/отмена/удаление, шапка и кабинет без перезагрузки, другое устройство, смена пользователя. НЕ входит в npm test.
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
import sharp from 'sharp';
import { writeFileSync } from 'node:fs';
import { approveListing } from '../../src/services/moderation.js';
import { confirmChallengeByBot } from '../../src/services/telegramLogin.js';
import { car, makeAdmin, resetDb } from '../helpers.js';

config.botToken = '123456:FAKE_E2E'; config.botUsername = 'taxirent_test_bot'; config.channelId = '@TaxiRent_kz';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const SITE = process.env.SITE_DIR ? path.resolve(process.env.SITE_DIR) : path.resolve(new URL('../../site', import.meta.url).pathname);     // SITE_DIR — для запуска прежней версии сайта
const SHOTS = process.env.SHOTS || '/tmp/taxirent-avatar'; mkdirSync(SHOTS, { recursive: true });
let pass = 0, fail = 0;
const ok = (name: string, cond: boolean, extra = '') => { cond ? pass++ : fail++; console.log(`  [${cond ? 'ok' : 'FAIL'}] ${name}${cond ? '' : ' ' + extra}`); };
const TG = { owner: 982001, other: 982002, empty: 982003 };
const BAD_TEXT = /\bnull\b|\bundefined\b|\bNaN\b|\[object/;

async function main() {
  await resetDb();
  const admin = (await makeAdmin()).user.id;
  const owner = await upsertTelegramUser({ id: TG.owner, username: 'own', name: 'Алексей Бекжанов' });
  const other = await upsertTelegramUser({ id: TG.other, username: 'oth', name: 'Мария Сидорова' });
  const empty = await upsertTelegramUser({ id: TG.empty, username: 'emp', name: 'Временное' }); await q('UPDATE users SET name=NULL WHERE id=$1', [empty.id]);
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
  const archiveUi = async (p: any, id: number) => { await p.click(`.cab-card[data-id="${id}"] .btn:has-text("В архив")`); await p.waitForSelector('.modal'); await p.click('.modal .btn-dark'); await p.waitForSelector('.modal', { state: 'detached' }); };  // ───── изображения для проверки ─────
  const FX = '/tmp/avatar-fx'; mkdirSync(FX, { recursive: true });
  const art = async (w: number, hh: number, c1: string, c2: string, fmt: 'jpeg' | 'png' | 'webp', orient?: number) => {
    const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${hh}"><rect width="100%" height="50%" fill="${c1}"/><rect y="50%" width="100%" height="50%" fill="${c2}"/><circle cx="${w / 2}" cy="${hh * 0.42}" r="${Math.min(w, hh) * 0.16}" fill="#f5d7b5"/><rect x="${w * 0.3}" y="${hh * 0.6}" width="${w * 0.4}" height="${hh * 0.3}" rx="${w * 0.1}" fill="#334"/></svg>`);
    let s = sharp(svg); if (orient) s = s.withMetadata({ orientation: orient }); return s[fmt]().toBuffer();
  };
  const jpgBuf = await art(1600, 1200, '#4a90d9', '#2e5f9e', 'jpeg', 6), pngBuf = await art(500, 500, '#e07a5f', '#9c3d2a', 'png'), webBuf = await art(400, 300, '#6bbf7a', '#2f7a43', 'webp');
  const corrupt = Buffer.concat([jpgBuf.subarray(0, 200), Buffer.alloc(500, 9)]);
  const F = { jpg: { name: 'me.jpg', mimeType: 'image/jpeg', buffer: jpgBuf }, png: { name: 'logo.png', mimeType: 'image/png', buffer: pngBuf }, webp: { name: 'p.webp', mimeType: 'image/webp', buffer: webBuf },
    corrupt: { name: 'bad.jpg', mimeType: 'image/jpeg', buffer: corrupt }, txt: { name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') },
    svg: { name: 'a.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>') }, big: { name: 'huge.jpg', mimeType: 'image/jpeg', buffer: Buffer.alloc(21 * 1024 * 1024, 1) } };
  const dbHas = async (uid: number) => (await q('SELECT 1 FROM user_avatars WHERE user_id=$1', [uid])).length === 1;
  const hdrImg = (p: any) => p.$$eval('#prof-btn .avatar img', (e: any[]) => e.map((i) => ({ w: i.naturalWidth, src: i.getAttribute('src') })));
  const cabImg = (p: any) => p.$$eval('.acc-prof .avatar img', (e: any[]) => e.map((i) => ({ w: i.naturalWidth, src: i.getAttribute('src') })));
  const status = (p: any, url: string) => p.evaluate(async (u: string) => (await fetch(u, { credentials: 'same-origin', cache: 'no-store' })).status, url);
  const openEdit = async (p: any) => { await p.click('button:has-text("Редактировать профиль")'); await p.waitForSelector('.cab-form'); };
  const pickFile = async (p: any, f: any) => { await p.setInputFiles('#pf-avatar', f); };
  const circle = (p: any, sel: string) => p.evaluate((s: string) => { const e = document.querySelector(s) as HTMLElement; const c = getComputedStyle(e); const r = e.getBoundingClientRect(); return { br: c.borderRadius, w: r.width, h: r.height, ov: c.overflow }; }, sel);
  const submit = async (p: any) => { await p.click('.cab-form button[type=submit]'); };
  const settleSave = (p: any) => p.waitForSelector('.cab-form', { state: 'detached', timeout: 15000 });

  for (const [dev, vp, mobile] of [['phone', { width: 390, height: 800 }, true], ['desktop', { width: 1440, height: 900 }, false]] as const) {
    console.log(`\n== ${dev}`);
    await q('DELETE FROM user_avatars'); await q(`DELETE FROM sessions`).catch(() => {});
    let { ctx, page, errs } = await newPage(vp as any, mobile); await login(page, TG.owner); await settle(page);
    let loads = 0; page.on('framenavigated', () => loads++);

    console.log('-- без фото');
    ok('нет фото: в шапке и кабинете жёлтый круг с инициалами, картинок нет', (await hdrImg(page)).length === 0 && (await cabImg(page)).length === 0 && (await text(page, '#prof-btn .avatar')) === 'АБ', await text(page, '#prof-btn .avatar'));
    ok('GET фото без загруженного → 404', (await status(page, '/api/web/me/avatar')) === 404);
    await openEdit(page);
    ok('форма: блок «Фото или логотип» необязателен, предпросмотр — инициалы, «Удалить фото» скрыта', (await text(page, '.cab-av label')) === 'Фото или логотип' && (await text(page, '.cab-av .avatar-xl')) === 'АБ' && !(await page.isVisible('.cab-av-acts button:has-text("Удалить")')) && (await text(page, '.cab-av-acts button')) === 'Выбрать фото');
    await shot(page, `${dev}-1-no-photo-form`);

    console.log('-- выбор и отмена');
    await pickFile(page, F.jpg); await page.waitForSelector('.cab-av canvas');
    const c = await circle(page, '.cab-av .avatar-xl');
    ok('круглый предпросмотр выбранного фото (96×96, border-radius 50%)', c.w === 96 && c.h === 96 && c.br.includes('50%') && c.ov === 'hidden', JSON.stringify(c));
    ok('фото ещё не сохранено: в шапке и на сервере его нет, подпись про «Сохранить»', (await hdrImg(page)).length === 0 && !(await dbHas(owner.id)) && /после «Сохранить»/.test(await text(page, '.cab-av .cab-help')) && (await text(page, '.cab-av-acts button')) === 'Заменить фото');
    ok('предпросмотр ориентирован по EXIF (фото 6): сверху небо-синий, снизу тёмный', await page.$eval('.cab-av canvas', (cv: any) => { const d = cv.getContext('2d').getImageData(128, 10, 1, 1).data; const b = cv.getContext('2d').getImageData(128, 250, 1, 1).data; return d[2] > d[0] && b[0] < 80; }).catch(() => false));
    await shot(page, `${dev}-2-preview-selected`);
    ok('нет переполнения по ширине (форма с предпросмотром)', await noOverflow(page));
    await page.click('.cab-form-acts button:has-text("Отмена")'); await page.waitForSelector('.cab-form', { state: 'detached' });
    ok('отмена: фото нигде нет (шапка, кабинет, сервер)', (await hdrImg(page)).length === 0 && (await cabImg(page)).length === 0 && !(await dbHas(owner.id)));

    console.log('-- сохранение');
    await openEdit(page); await pickFile(page, F.jpg); await page.waitForSelector('.cab-av canvas'); await submit(page); await settleSave(page);
    await page.waitForFunction(() => document.querySelector('#prof-btn .avatar img') && (document.querySelector('#prof-btn .avatar img') as HTMLImageElement).naturalWidth > 0, null, { timeout: 15000 });
    ok('после сохранения шапка и кабинет показывают фото сразу, без перезагрузки', (await hdrImg(page)).length === 1 && (await cabImg(page)).length === 1 && (await hdrImg(page))[0].w === 256 && (await cabImg(page))[0].w === 256 && loads === 0, `loads=${loads}`);
    ok('на сервере одна запись; фото квадрат 256 WebP; GET → 200 image/webp no-store', await (async () => { const r = await page.evaluate(async () => { const x = await fetch('/api/web/me/avatar', { cache: 'no-store' }); return { s: x.status, t: x.headers.get('content-type'), c: x.headers.get('cache-control') }; }); return r.s === 200 && r.t === 'image/webp' && /no-store/.test(r.c) && (await q('SELECT count(*)::int n FROM user_avatars'))[0].n === 1; })());
    const cc = await circle(page, '#prof-btn .avatar'); ok('в шапке аватар круглый 36×36', cc.w === 36 && cc.br.includes('50%'), JSON.stringify(cc));
    ok('нет переполнения (шапка и кабинет)', await noOverflow(page));
    await shot(page, `${dev}-3-saved-cabinet`);
    const v1 = (await cabImg(page))[0].src;

    console.log('-- повторный вход и другое устройство');
    await page.reload(); await settle(page);
    ok('после перезагрузки фото на месте', (await hdrImg(page)).length === 1 && (await cabImg(page))[0].src === v1);
    await page.goto(base + '/cars/'); await page.waitForSelector('#prof-btn');
    await page.waitForFunction(() => { const i = document.querySelector('#prof-btn .avatar img') as HTMLImageElement | null; return !!i && i.naturalWidth > 0; }, null, { timeout: 15000 });
    ok('на публичной странице каталога в шапке тоже фото владельца', (await hdrImg(page)).length === 1);
    { const dv = await newPage(vp as any, mobile); await login(dv.page, TG.owner); await settle(dv.page);
      await dv.page.waitForFunction(() => { const i = document.querySelector('.acc-prof .avatar img') as HTMLImageElement | null; return !!i && i.naturalWidth > 0; }, null, { timeout: 15000 });
      ok('другое устройство (новый вход): то же фото в шапке и кабинете', (await hdrImg(dv.page)).length === 1 && (await cabImg(dv.page))[0].src === v1);
      await dv.ctx.close(); }
    await page.goto(base + '/account/'); await settle(page);

    console.log('-- замена, отмена замены, ошибки');
    await openEdit(page); await pickFile(page, F.png); await page.waitForSelector('.cab-av canvas'); await submit(page); await settleSave(page);
    await page.waitForFunction((o: string) => { const i = document.querySelector('.acc-prof .avatar img') as HTMLImageElement | null; return !!i && i.getAttribute('src') !== o && i.naturalWidth > 0; }, v1, { timeout: 15000 });
    const v2 = (await cabImg(page))[0].src; ok('замена: версия изменилась, шапка обновилась', v2 !== v1 && (await hdrImg(page))[0].src === v2);
    await openEdit(page); await pickFile(page, F.webp); await page.waitForSelector('.cab-av canvas'); await page.click('.cab-form-acts button:has-text("Отмена")'); await page.waitForSelector('.cab-form', { state: 'detached' });
    ok('отмена замены: прежний аватар', (await cabImg(page))[0].src === v2 && (await hdrImg(page))[0].src === v2);
    await openEdit(page);
    ok('в форме текущее фото показано, есть «Заменить» и «Удалить»', (await page.$$('.cab-av .avatar-xl img')).length === 1 && (await text(page, '.cab-av-acts')).includes('Заменить фото') && (await page.isVisible('.cab-av-acts button:has-text("Удалить")')));
    const bad: [string, any, RegExp][] = [['повреждённый JPEG', F.corrupt, /Не удалось прочитать изображение/], ['текстовый файл', F.txt, /JPEG, PNG или WebP/], ['SVG', F.svg, /JPEG, PNG или WebP/], ['файл 21 МБ', F.big, /слишком большой/]];
    for (const [n, f, re] of bad) {
      await pickFile(page, f); await page.waitForFunction(() => !document.querySelector('.cab-av-acts button[disabled]'));
      ok(`${n}: понятная ошибка, предпросмотр прежний`, re.test(await text(page, '.cab-av .cab-err')) && (await page.$$('.cab-av canvas')).length === 0 && (await page.$$('.cab-av .avatar-xl img')).length === 1, await text(page, '.cab-av .cab-err'));
    }
    ok('нет текста «null/undefined» в блоке фото', !BAD_TEXT.test(await text(page, '.cab-av')));
    // ошибка сохранения от сервера: ввод и выбранное фото остаются, прежнее фото в БД не меняется
    await pickFile(page, F.webp); await page.waitForSelector('.cab-av canvas');
    await page.route('**/api/web/me/profile', async (route: any) => { if (route.request().method() !== 'PUT') return route.fallback(); await route.fulfill({ status: 422, contentType: 'application/json', body: JSON.stringify({ error: 'invalid', field: 'avatar', message: 'Фото: не удалось прочитать изображение. Выберите JPEG, PNG или WebP' }) }); });
    await submit(page); await page.waitForSelector('.cab-av .cab-err:not([hidden])');
    ok('ошибка сервера по фото: показана у фото, форма открыта, выбранное фото в предпросмотре, прежнее на сервере', /Фото:/.test(await text(page, '.cab-av .cab-err')) && (await page.$$('.cab-av canvas')).length === 1 && !!(await page.$('.cab-form')) && (await q(`SELECT version FROM user_avatars WHERE user_id=$1`, [owner.id]))[0].version.length === 16);
    await page.unroute('**/api/web/me/profile');
    await page.route('**/api/web/me/profile', (route: any) => route.request().method() === 'PUT' ? route.abort() : route.fallback());
    await submit(page); await page.waitForSelector('.cab-form .modal-err:not([hidden]), .cab-form .cab-err:not([hidden])');
    ok('обрыв сети при сохранении: «Нет связи», форма и фото остаются', /Нет связи/.test(await text(page, '.cab-form')) && (await page.$$('.cab-av canvas')).length === 1);
    await page.unroute('**/api/web/me/profile');
    await page.click('.cab-form-acts button:has-text("Отмена")'); await page.waitForSelector('.cab-form', { state: 'detached' });
    ok('после отмены с ошибками прежний аватар на месте', (await cabImg(page))[0].src === v2);

    console.log('-- удаление');
    await openEdit(page); await page.click('.cab-av-acts button:has-text("Удалить")');
    ok('удаление в форме: предпросмотр — инициалы, подпись про «Сохранить», фото пока на сервере', (await text(page, '.cab-av .avatar-xl')) === 'АБ' && (await dbHas(owner.id)) && /будет удалено после «Сохранить»/.test(await text(page, '.cab-av .cab-help')));
    await page.click('.cab-form-acts button:has-text("Отмена")'); await page.waitForSelector('.cab-form', { state: 'detached' });
    ok('удаление отменено: фото осталось', (await cabImg(page)).length === 1 && (await dbHas(owner.id)));
    await openEdit(page); await page.click('.cab-av-acts button:has-text("Удалить")'); await submit(page); await settleSave(page);
    await page.waitForFunction(() => !document.querySelector('#prof-btn .avatar img') && !document.querySelector('.acc-prof .avatar img'));
    ok('удалено: везде жёлтый круг с инициалами, на сервере записи нет, GET → 404', !(await dbHas(owner.id)) && (await text(page, '#prof-btn .avatar')) === 'АБ' && (await status(page, '/api/web/me/avatar')) === 404);

    console.log('-- смена пользователя и выход');
    await openEdit(page); await pickFile(page, F.jpg); await page.waitForSelector('.cab-av canvas'); await submit(page); await settleSave(page);
    await page.waitForFunction(() => (document.querySelector('.acc-prof .avatar img') as HTMLImageElement | null)?.naturalWidth! > 0);
    await logoutUi(page);
    ok('после выхода: картинок нет, фото недоступно (401)', (await page.$$('.avatar img')).length === 0 && (await status(page, '/api/web/me/avatar')) === 401);
    await login(page, TG.other, false); await settle(page);
    ok('другой пользователь на том же устройстве: фото предыдущего не показывается', (await page.$$('.avatar img')).length === 0 && (await text(page, '#prof-btn .avatar')) === 'МС' && (await status(page, '/api/web/me/avatar')) === 404);
    await shot(page, `${dev}-4-other-user-no-photo`);
    await logoutUi(page); await login(page, TG.owner, false); await settle(page);
    await page.waitForFunction(() => (document.querySelector('.acc-prof .avatar img') as HTMLImageElement | null)?.naturalWidth! > 0, null, { timeout: 15000 });
    ok('повторный вход прежним пользователем: его фото вернулось', (await hdrImg(page)).length === 1);

    console.log('-- старый профиль без имени');
    await ctx.close();
    ({ ctx, page, errs } = await newPage(vp as any, mobile)); await login(page, TG.empty); await settle(page);
    ok('профиль без имени: подсказка про имя есть', /Укажите имя/.test(await text(page, '.acc-prof')));
    await openEdit(page); await pickFile(page, F.png); await page.waitForSelector('.cab-av canvas'); await submit(page); await settleSave(page);
    await page.waitForFunction(() => (document.querySelector('.acc-prof .avatar img') as HTMLImageElement | null)?.naturalWidth! > 0);
    ok('фото сохранено без обязательного имени; имя по-прежнему пустое', (await dbHas(empty.id)) && (await q('SELECT name FROM users WHERE id=$1', [empty.id]))[0].name === null && /Укажите имя/.test(await text(page, '.acc-prof')));
    await openEdit(page); await page.click('.cab-av-acts button:has-text("Удалить")'); await page.click('.cab-form-acts button:has-text("Отмена")');
    ok('на странице нет ошибок JS', errs.length === 0, errs.join('|'));
    await ctx.close();
    await q('UPDATE users SET name=NULL WHERE id=$1', [empty.id]);
  }
  await browser.close(); web.close(); await api.close();
  console.log(`итого: ok=${pass} fail=${fail}`); process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
