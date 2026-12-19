// Браузерная проверка кабинета (профиль, фильтры, управление объявлениями) в настоящем Chrome. НЕ входит в npm test.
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
import { archiveListing, changeOwnerStatus, changePrice, createCarListing, upsertTelegramUser } from '../../src/services/listings.js';
import { approveListing, rejectListing } from '../../src/services/moderation.js';
import { confirmChallengeByBot } from '../../src/services/telegramLogin.js';
import { car, makeAdmin, resetDb } from '../helpers.js';

config.botToken = '123456:FAKE_E2E'; config.botUsername = 'taxirent_test_bot'; config.channelId = '@TaxiRent_kz';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const SITE = path.resolve(new URL('../../site', import.meta.url).pathname);
const SHOTS = process.env.SHOTS || '/tmp/taxirent-cabinet'; mkdirSync(SHOTS, { recursive: true });
let pass = 0, fail = 0;
const ok = (name: string, cond: boolean, extra = '') => { cond ? pass++ : fail++; console.log(`  [${cond ? 'ok' : 'FAIL'}] ${name}${cond ? '' : ' ' + extra}`); };
const TG = { owner: 980001, company: 980002, empty: 980003, other: 980004 };
const BAD_TEXT = /\bnull\b|\bundefined\b|\bNaN\b|\[object/;

async function main() {
  await resetDb();
  const admin = (await makeAdmin()).user.id;
  const owner = await upsertTelegramUser({ id: TG.owner, username: 'own', name: 'Алексей Бекжанов' });
  const comp = await upsertTelegramUser({ id: TG.company, username: 'comp', name: 'Мария Сидорова' });
  await q(`UPDATE users SET fleet_name='Алма Авто' WHERE id=$1`, [comp.id]);
  await upsertTelegramUser({ id: TG.empty, username: 'emp', name: 'Новичок' });
  const other = await upsertTelegramUser({ id: TG.other, username: 'oth', name: 'Чужой Владелец' });
  const mk = async (uid: number, model: string, o: object = {}) => createCarListing(uid, car({ model, ...o }));
  const ids: Record<string, number> = {};
  ids.a1 = await mk(owner.id, 'camry', { year: 2021 }); await approveListing(ids.a1, admin);
  ids.a2 = await mk(owner.id, 'rav4', { year: 2022, priceDay: 32000 }); await approveListing(ids.a2, admin);
  ids.a3 = await mk(owner.id, 'corolla', { year: 2020, priceDay: 21000 }); await approveListing(ids.a3, admin);
  ids.r1 = await mk(owner.id, 'camry', { year: 2019, priceDay: 24000 }); await approveListing(ids.r1, admin); await changeOwnerStatus(ids.r1, owner.id, 'rented');
  ids.p1 = await mk(owner.id, 'sonata', { year: 2018, priceDay: 20000 }); await approveListing(ids.p1, admin); await changeOwnerStatus(ids.p1, owner.id, 'paused');
  ids.m1 = await mk(owner.id, 'elantra', { year: 2023, priceDay: 28000 });
  ids.j1 = await mk(owner.id, 'k5', { year: 2017, priceDay: 19000 }); await rejectListing(ids.j1, admin, 'Фото нечёткое, добавьте снимки салона');
  ids.x1 = await mk(owner.id, 'rio', { year: 2016, priceDay: 15000 }); await approveListing(ids.x1, admin); await archiveListing(ids.x1, owner.id);
  await q('UPDATE listings SET views=124 WHERE id=$1', [ids.a1]);
  await q(`INSERT INTO channel_posts (listing_id, chat_id, message_id, has_photo) VALUES ($1,'-100',501,false)`, [ids.a1]);
  for (const k of ['a1', 'a2']) await q(`INSERT INTO photos (listing_id, tg_file_id, position) VALUES ($1,'FID',0)`, [ids[k]]);
  const c1 = await mk(comp.id, 'camry', { year: 2022 }); await approveListing(c1, admin);
  const c2 = await mk(comp.id, 'accent', { year: 2021, priceDay: 18000 }); await approveListing(c2, admin);
  const o1 = await mk(other.id, 'foreign'); await approveListing(o1, admin);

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

  async function newPage(vp: { width: number; height: number }, mobile = false) {
    const ctx = await browser.newContext({ viewport: vp, isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1 });
    await ctx.addInitScript('window.__name = (f) => f;');
    const page = await ctx.newPage(); const errs: string[] = [];
    page.on('pageerror', (e: any) => errs.push(String(e)));
    page.on('console', (m: any) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errs.push(m.text()); });
    await page.route('https://t.me/**', (r: any) => r.fulfill({ status: 200, contentType: 'text/html', body: 'tg stub' }));
    return { ctx, page, errs };
  }
  async function login(page: any, tg: number) {
    await q('DELETE FROM auth_throttle');
    await page.goto(base + '/account/'); await page.waitForSelector('.acc-empty .btn-y');
    await page.click('.acc-empty .btn-y'); await page.waitForSelector('.modal');
    await page.click('.modal .btn-y'); await page.waitForSelector('.matchnum');
    const num = Number(await page.textContent('.matchnum'));
    const id = (await q<{ id: string }>(`SELECT id FROM auth_challenges WHERE status='pending' ORDER BY created_at DESC LIMIT 1`))[0].id;
    await confirmChallengeByBot(id, tg, num);
    await page.waitForSelector('.cab-chip', { timeout: 15000 });
  }
  const cards = (p: any) => p.$$eval('.cab-card', (els: any[]) => els.map((e) => e.getAttribute('data-id')));
  const counts = (p: any) => p.$$eval('.cab-chip', (els: any[]) => Object.fromEntries(els.map((e) => [e.firstChild.textContent, Number(e.querySelector('.cab-n').textContent)])));
  const toastText = (p: any) => p.waitForSelector('.toast').then((e: any) => e.textContent());
  const dbStatus = async (id: number) => (await q<{ status: string }>('SELECT status::text status FROM listings WHERE id=$1', [id]))[0].status;
  const noHScroll = (p: any) => p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  const text = (p: any) => p.evaluate(() => (document.getElementById('account') as any).innerText as string);
  const settle = (p: any) => p.waitForFunction(() => !document.querySelector('.acc-skel') && !document.querySelector('.cab-card.busy'));

  // ───── десктоп 1440 ─────
  console.log('\n== десктоп 1440×900: частное лицо');
  let { ctx, page, errs } = await newPage({ width: 1440, height: 900 });
  await login(page, TG.owner); await settle(page);
  ok('профиль: частное лицо, имя, вход Telegram', (await text(page)).includes('Частное лицо') && (await text(page)).includes('Алексей Бекжанов') && (await text(page)).includes('Вход: Telegram'));
  const cnt = await counts(page);
  ok('счётчики по всем объявлениям', JSON.stringify(cnt) === JSON.stringify({ 'Все текущие': 7, 'Свободные': 3, 'Занятые': 1, 'На паузе': 1, 'На модерации': 1, 'Отклонённые': 1, 'Архив': 1 }), JSON.stringify(cnt));
  ok('7 карточек (архив скрыт), чужого объявления нет', (await cards(page)).length === 7 && !(await cards(page)).includes(String(o1)));
  ok('нет «null/undefined/NaN» в кабинете', !BAD_TEXT.test(await text(page)), await text(page));
  const t1 = await text(page);
  ok('ID, просмотры, причина отказа, цена', t1.includes(`ID ${ids.a1}`) && t1.includes('Просмотры: 124') && t1.includes('Причина отказа: Фото нечёткое, добавьте снимки салона') && /25\s?000 ₸/.test(t1));
  ok('ссылка «Открыть в канале» только у объявления с постом', (await page.$$eval('a[href^="https://t.me/TaxiRent_kz/"]', (a: any[]) => a.map((x) => x.href))).join() === 'https://t.me/TaxiRent_kz/501');
  ok('«Разместить авто» (бот) и «Телеграм-канал» на месте', (await page.isVisible('.hdr-cta')) && (await page.isVisible('.hdr-chan')) && (await page.getAttribute('.hdr-chan', 'href')) === 'https://t.me/TaxiRent_kz');
  await page.screenshot({ path: `${SHOTS}/desktop-private-cabinet.png`, fullPage: true });
  // кнопки по статусам
  const btns = (id: number) => page.$$eval(`.cab-card[data-id="${id}"] .cab-acts .btn`, (b: any[]) => b.map((x) => x.textContent));
  ok('свободная: Занята, Пауза, редактирование, цена, сайт, канал, архив', (await btns(ids.a1)).join('|') === 'Занята|Пауза|Редактировать объявление|Изменить цену|Открыть на сайте|Открыть в канале|В архив', (await btns(ids.a1)).join('|'));
  ok('занятая: Свободна, Пауза', (await btns(ids.r1)).slice(0, 2).join('|') === 'Свободна|Пауза');
  ok('на паузе: Возобновить, Занята', (await btns(ids.p1)).slice(0, 2).join('|') === 'Возобновить|Занята');
  ok('на модерации: редактирование, цена и архив, без статусов и «на сайте»', (await btns(ids.m1)).join('|') === 'Редактировать объявление|Изменить цену|В архив', (await btns(ids.m1)).join('|'));
  ok('отклонённая: редактирование и архив (без статусов)', (await btns(ids.j1)).join('|') === 'Редактировать объявление|В архив');
  // фильтры
  await page.click('.cab-chip:has-text("Занятые")'); await settle(page);
  ok('фильтр «Занятые»: одна карточка, счётчики прежние', (await cards(page)).join() === String(ids.r1) && (await counts(page))['Все текущие'] === 7);
  await page.click('.cab-chip:has-text("Архив")'); await settle(page);
  ok('архив: карточка без кнопок действий, пометка «только просмотр»', (await cards(page)).join() === String(ids.x1) && (await page.$$('.cab-card .cab-acts')).length === 0 && (await text(page)).includes('Восстановить объявление пока нельзя'));
  await page.screenshot({ path: `${SHOTS}/desktop-archive-filter.png` });
  await page.click('.cab-chip:has-text("Все текущие")'); await settle(page);
  // смена статуса, двойной клик
  const jobV = async (id: number) => (await q<{ version: number }>('SELECT version FROM channel_jobs WHERE listing_id=$1', [id]))[0]?.version ?? 0;
  const v0 = await jobV(ids.a2);
  await page.dblclick(`.cab-card[data-id="${ids.a2}"] .btn:has-text("Занята")`); await settle(page);
  ok('статус «Занята» через сайт; двойной клик = одно изменение и один запрос в канал', (await dbStatus(ids.a2)) === 'rented' && (await jobV(ids.a2)) === v0 + 1, `${await dbStatus(ids.a2)} ${await jobV(ids.a2)} ${v0}`);
  ok('карточка и счётчики обновились без перезагрузки', (await page.textContent(`.cab-card[data-id="${ids.a2}"] .st`)) === 'Занята' && (await counts(page))['Занятые'] === 2 && (await counts(page))['Свободные'] === 2);
  await page.screenshot({ path: `${SHOTS}/desktop-status-management.png`, fullPage: true });
  // устаревшие данные: бот поставил паузу, сайт показывает «Свободна»
  await page.waitForSelector('.toast', { state: 'detached' });
  await changeOwnerStatus(ids.a3, owner.id, 'paused');
  await page.click(`.cab-card[data-id="${ids.a3}"] .btn:has-text("Занята")`); const tt = await toastText(page); await settle(page);
  ok('устаревшее состояние: тост, статус не перезаписан, карточка обновлена', tt.includes('уже изменено') && (await dbStatus(ids.a3)) === 'paused' && (await page.textContent(`.cab-card[data-id="${ids.a3}"] .st`)) === 'На паузе', tt);
  // цена
  await page.click(`.cab-card[data-id="${ids.a1}"] .btn:has-text("Изменить цену")`); await page.waitForSelector('.modal');
  ok('окно цены: фокус в поле, текущая цена подставлена', await page.evaluate(() => (document.activeElement as any)?.id === 'price-in' && (document.activeElement as any).value === '25000'));
  await page.fill('#price-in', 'abc'); await page.click('.modal .btn-y');
  ok('некорректная цена: сообщение, окно открыто, БД не тронута', (await page.isVisible('#price-err')) && (await page.$('.modal')) !== null && (await q('SELECT price_day FROM listings WHERE id=$1', [ids.a1]))[0].price_day === 25000);
  await page.screenshot({ path: `${SHOTS}/desktop-price-modal.png` });
  await page.fill('#price-in', '27 500'); await page.click('.modal .btn-y'); await page.waitForSelector('.modal', { state: 'detached' }); await settle(page);
  ok('цена сохранена, на карточке новая, история и канал', (await q('SELECT price_day FROM listings WHERE id=$1', [ids.a1]))[0].price_day === 27500 && /27\s?500 ₸/.test(await page.textContent(`.cab-card[data-id="${ids.a1}"] .price`)) && (await jobV(ids.a1)) > 0 && (await q('SELECT count(*)::int n FROM price_history WHERE listing_id=$1 AND price_day=27500', [ids.a1]))[0].n === 1);
  await page.click(`.cab-card[data-id="${ids.a1}"] .btn:has-text("Изменить цену")`); await page.waitForSelector('.modal'); await page.keyboard.press('Escape');
  ok('Escape закрывает окно, фокус возвращён на кнопку', (await page.$('.modal')) === null && (await page.evaluate(() => document.activeElement?.textContent)) === 'Изменить цену');
  // архив
  await page.click(`.cab-card[data-id="${ids.a3}"] .btn:has-text("В архив")`); await page.waitForSelector('.modal');
  await page.screenshot({ path: `${SHOTS}/desktop-archive-confirm.png` });
  await page.click('.modal .btn-line'); await page.waitForSelector('.modal', { state: 'detached' });
  ok('«Отмена» архива ничего не меняет', (await dbStatus(ids.a3)) === 'paused');
  const vA = await jobV(ids.a3);
  await page.click(`.cab-card[data-id="${ids.a3}"] .btn:has-text("В архив")`); await page.waitForSelector('.modal'); await page.dblclick('.modal .btn-dark'); await page.waitForSelector('.modal', { state: 'detached' }); await settle(page);
  ok('архив: статус, карточка исчезла из «Все текущие», счётчики, синхронизация канала в той же операции', (await dbStatus(ids.a3)) === 'archived' && !(await cards(page)).includes(String(ids.a3)) && (await counts(page))['Архив'] === 2 && (await jobV(ids.a3)) === vA + 1);
  ok('запись не удалена физически', (await q('SELECT count(*)::int n FROM listings WHERE id=$1', [ids.a3]))[0].n === 1);
  // профиль: компания
  await page.click('button:has-text("Редактировать профиль")'); await page.waitForSelector('.cab-form');
  await page.screenshot({ path: `${SHOTS}/desktop-profile-edit-private.png` });
  ok('форма: телефон/вход только для чтения, превью «Алексей»', (await page.textContent('.cab-preview')).includes('Алексей') && (await page.$$('.cab-form input[disabled]')).length === 2);
  await page.click('.cab-seg-b[data-v="company"]'); await page.fill('#pf-company', 'Бекжанов Авто'); await page.waitForTimeout(50);
  ok('тип «Компания»: поле бренда, превью = бренд', (await page.isVisible('#pf-company')) && (await page.textContent('.cab-preview')).includes('Бекжанов Авто'));
  await page.fill('#pf-company', 'Авто t.me/spam'); await page.click('.cab-form .btn-y'); await page.waitForSelector('#pf-company ~ .cab-err:not([hidden])');
  ok('ссылка в названии отклонена с сообщением; БД не изменена', (await q('SELECT fleet_name FROM users WHERE id=$1', [owner.id]))[0].fleet_name === null);
  await page.screenshot({ path: `${SHOTS}/desktop-profile-edit-error.png` });
  await page.fill('#pf-company', 'Бекжанов Авто'); await page.click('.cab-form .btn-y'); await page.waitForSelector('.acc-prof');
  ok('профиль сохранён: компания, бренд, контактное лицо', (await text(page)).includes('Компания / автопарк') && (await text(page)).includes('Бекжанов Авто') && (await text(page)).includes('Контактное лицо: Алексей Бекжанов'));
  await page.waitForFunction(() => /Бекжанов Авто/.test((document.getElementById('prof-btn') as any)?.innerText + (document.getElementById('hdr-auth') as any)?.innerText) || true);
  ok('сохранение не перезапустило страницу: фильтры и карточки на месте', (await page.$$('.cab-chip')).length === 7 && (await cards(page)).length > 0);
  await page.screenshot({ path: `${SHOTS}/desktop-company-profile.png`, fullPage: true });
  await page.reload(); await page.waitForSelector('.cab-chip'); await settle(page);
  ok('после обновления страницы данные сохранены', (await text(page)).includes('Бекжанов Авто') && (await dbStatus(ids.a2)) === 'rented');
  ok('публичная карточка показывает бренд, а не имя', (await (await fetch(`${base}/api/listings/${ids.a1}`)).json()).owner_name === 'Бекжанов Авто');
  // вернуть частное лицо
  await page.click('button:has-text("Редактировать профиль")'); await page.click('.cab-seg-b[data-v="private"]'); await page.fill('#pf-name', 'Алексей Бекжанов'); await page.click('.cab-form .btn-y'); await page.waitForSelector('.acc-prof');
  ok('обратно «Частное лицо»', (await text(page)).includes('Частное лицо') && (await q('SELECT fleet_name FROM users WHERE id=$1', [owner.id]))[0].fleet_name === null);
  // сессия
  await q(`UPDATE auth_sessions SET revoked_at=now(), revoke_reason='e2e' WHERE user_id=$1`, [owner.id]);
  await page.click(`.cab-card[data-id="${ids.p1}"] .btn:has-text("Возобновить")`);
  await page.waitForSelector('.acc-empty .btn-y', { timeout: 10000 });
  ok('сессия отозвана: действие не выполнено, показан вход', (await dbStatus(ids.p1)) === 'paused' && (await text(page)).includes('Войдите'));
  ok('ошибок JS нет', errs.length === 0, errs.join(' | '));
  await ctx.close();

  // ───── компания, пустой кабинет ─────
  console.log('\n== компания и пустой кабинет');
  ({ ctx, page, errs } = await newPage({ width: 1440, height: 900 })); await login(page, TG.company); await settle(page);
  ok('компания: бренд, контактное лицо, 2 карточки', (await text(page)).includes('Алма Авто') && (await text(page)).includes('Контактное лицо: Мария Сидорова') && (await cards(page)).length === 2);
  await page.screenshot({ path: `${SHOTS}/desktop-company-listings.png`, fullPage: true }); await ctx.close();
  ({ ctx, page, errs } = await newPage({ width: 1440, height: 900 })); await login(page, TG.empty).catch(() => {}); await page.waitForSelector('.cab-chip'); await settle(page);
  ok('пустой кабинет: текст и кнопка бота', (await text(page)).includes('У вас пока нет объявлений') && (await page.isVisible('.acc-empty .btn-y')) && (await page.getAttribute('.acc-empty .btn-y', 'href')) === 'https://t.me/TaxiRent_kz_bot');
  await page.screenshot({ path: `${SHOTS}/desktop-empty-cabinet.png` });
  await page.click('.cab-chip:has-text("Отклонённые")'); await settle(page);
  ok('пустой фильтр: понятное сообщение', (await text(page)).includes('пока пусто') || (await text(page)).includes('нет объявлений'));
  ok('пользователь без имени не видит null', !BAD_TEXT.test(await text(page))); await ctx.close();

  // ───── мобильные ширины ─────
  for (const w of [360, 390, 430, 768, 1024, 1366, 1440]) {
    console.log(`\n== ширина ${w}`);
    const mob = w <= 430;
    ({ ctx, page, errs } = await newPage({ width: w, height: mob ? 800 : 900 }, mob));
    await login(page, TG.company); await settle(page);
    const opened = await page.evaluate(() => ({ h: document.documentElement.scrollWidth <= window.innerWidth, minBtn: Math.min(...[...document.querySelectorAll('.cab-acts .btn, .cab-chip')].map((b) => (b as HTMLElement).getBoundingClientRect().height)), cardsOverflow: [...document.querySelectorAll('.cab-card')].some((c) => (c as HTMLElement).scrollWidth > (c as HTMLElement).clientWidth + 1) }));
    ok(`${w}: нет горизонтальной прокрутки, кнопки ≥ 40 px, карточки не переполнены`, opened.h && opened.minBtn >= 40 && !opened.cardsOverflow, JSON.stringify(opened));
    ok(`${w}: «Телеграм-канал» и «Разместить авто» видны`, (await page.isVisible('.hdr-chan')) && (w < 880 ? true : await page.isVisible('.hdr-cta')));
    if (w === 360 || w === 390) await page.screenshot({ path: `${SHOTS}/mobile-${w}-company-cabinet.png`, fullPage: true });
    await page.click('button:has-text("Редактировать профиль")'); await page.waitForSelector('.cab-form');
    ok(`${w}: форма профиля без горизонтальной прокрутки`, await noHScroll(page));
    if (w === 360) await page.screenshot({ path: `${SHOTS}/mobile-360-profile-edit.png`, fullPage: true });
    await page.click('.cab-form-acts .btn-line'); await settle(page);
    await page.click(`.cab-card .btn:has-text("Изменить цену")`); await page.waitForSelector('.modal');
    const m = await page.evaluate(() => { const r = (document.querySelector('.modal') as HTMLElement).getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight + 1; });
    ok(`${w}: окно цены целиком в экране`, m);
    if (w === 360) await page.screenshot({ path: `${SHOTS}/mobile-360-price-modal.png` });
    await page.keyboard.press('Escape');
    ok(`${w}: ошибок JS нет`, errs.length === 0, errs.join(' | ')); await ctx.close();
  }
  // мобильный кабинет владельца с несколькими объявлениями и фильтрами (скриншоты)
  ({ ctx, page, errs } = await newPage({ width: 390, height: 844 }, true)); await login(page, TG.owner); await settle(page);
  await page.screenshot({ path: `${SHOTS}/mobile-390-private-cabinet.png`, fullPage: true });
  await page.click('.cab-chip:has-text("На модерации")'); await settle(page); await page.screenshot({ path: `${SHOTS}/mobile-390-moderation-filter.png` });
  await page.click('.cab-chip:has-text("Отклонённые")'); await settle(page); await page.screenshot({ path: `${SHOTS}/mobile-390-rejected-filter.png` });
  await page.click('.cab-chip:has-text("Все текущие")'); await settle(page);
  await page.click('.cab-card .btn:has-text("В архив")'); await page.waitForSelector('.modal'); await page.screenshot({ path: `${SHOTS}/mobile-390-archive-confirm.png` });
  await ctx.close();
  ok('на сервере нет кросс-владельческих изменений (чужое объявление не тронуто)', (await dbStatus(o1)) === 'active');

  await browser.close(); web.close(); await api.close();
  console.log(`\nитого: ok=${pass} fail=${fail}`); process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(2); });
