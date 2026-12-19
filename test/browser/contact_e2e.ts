// Браузерная проверка кнопок связи в настоящем Chrome. НЕ входит в npm test (нужны Chrome и playwright-core).
// Внешние переходы перехватываются: tel: и wa.me/t.me не открываются по-настоящему, звонков и сообщений нет, сеть не используется.
// БД — только тестовая (*_test). Запуск:  PLAYWRIGHT_CORE=/путь/к/node_modules/playwright-core  CHROME=/usr/bin/google-chrome  NODE_ENV=test npx tsx test/browser/contact_e2e.ts
import '../env.js';

/** WhatsApp-ссылка теперь с готовым текстом (?text=…, содержит «TaxiRent»); остальные ссылки — точное совпадение. */
const same = (u: string, e: string) => u === e || (e.startsWith('https://wa.me/') && u.startsWith(e + '?text=') && /TaxiRent/.test(decodeURIComponent(u.slice(e.length + 6))));
import http from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pool, q } from '../../src/db.js';
import { buildServer } from '../../src/api/server.js';
import { createCarListing, upsertTelegramUser } from '../../src/services/listings.js';
import { approveListing } from '../../src/services/moderation.js';
import { car, makeAdmin, resetDb } from '../helpers.js';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const SITE = path.resolve(new URL('../../site', import.meta.url).pathname);
const PHONE = '+77019990011', DIG = '77019990011', TG = 'owner_priv_tg';
let pass = 0, fail = 0;
const ok = (name: string, cond: boolean, extra = '') => { cond ? pass++ : fail++; console.log(`  [${cond ? 'ok' : 'FAIL'}] ${name}${cond ? '' : ' ' + extra}`); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  await resetDb();
  const admin = await makeAdmin();
  const owner = await upsertTelegramUser({ id: 960001, username: 'own_e2e' });
  const mk = async (over: any, approve = true) => { const id = await createCarListing(owner.id, car({ ...over })); if (approve) await approveListing(id, admin.user.id); return id; };
  const full = await mk({ contactPhone: PHONE, contactTelegram: TG });
  const tgOnly = await mk({ model: 'tgonly', contactPhone: undefined, contactTelegram: 'only_tg_user' });
  const none = await mk({ model: 'nocontact', contactPhone: undefined, contactTelegram: undefined });
  const rented = await mk({ model: 'rented', contactPhone: PHONE, contactTelegram: TG }); await q(`UPDATE listings SET status='rented' WHERE id=$1`, [rented]);
  const events = async (id: number) => (await q('SELECT count(*)::int n FROM contact_events WHERE listing_id=$1', [id]))[0].n as number;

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

  async function open(ctx: any, id: number) {
    const page = await ctx.newPage();
    const nav: string[] = []; const external: string[] = []; const logs: string[] = [];
    const cdp = await ctx.newCDPSession(page); await cdp.send('Page.enable');
    cdp.on('Page.frameRequestedNavigation', (e: any) => { if (!e.url.startsWith(base)) nav.push(e.url); });
    page.on('console', (m: any) => logs.push(m.text()));
    await page.route('https://wa.me/**', (r: any) => { external.push(r.request().url()); r.fulfill({ status: 200, contentType: 'text/html', body: 'wa stub' }); });
    await page.route('https://t.me/**', (r: any) => { external.push(r.request().url()); r.fulfill({ status: 200, contentType: 'text/html', body: 'tg stub' }); });
    await page.addInitScript(() => { (window as any).__opens = 0; const o = window.open; window.open = function (...a: any[]) { (window as any).__opens++; return (o as any).apply(window, a); } as any; });
    const html: string[] = []; page.on('response', async (r: any) => { if (r.url().includes('/car/')) html.push(await r.text().catch(() => '')); });
    await page.goto(`${base}/car/?id=${id}`); await page.waitForSelector('h1');
    return { page, nav, external, logs, html };
  }
  const leaks = (s: string) => /7701999|owner_priv_tg|only_tg_user/.test(s);

  for (const [label, ctxOpts, mobile] of [
    ['desktop 1280×800', { viewport: { width: 1280, height: 800 } }, false],
    ['мобильный 390×844 (touch)', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }, true],
  ] as const) {
    console.log(`== ${label}`);
    const ctx = await browser.newContext({ ...ctxOpts, locale: 'ru-RU' });
    const press = async (page: any, kind: string) => {
      if (mobile) { await page.click('#mbar button'); await page.waitForSelector('.sheet .cbtn'); await page.click(`.sheet [data-kind=${kind}]`); }
      else await page.click(`#contacts [data-kind=${kind}]`);
    };
    const evBase = await events(full);
    // до нажатия: контактов нет в HTML и в DOM
    { const t = await open(ctx, full);
      ok('до нажатия: в HTML страницы и в DOM нет телефона и username', !leaks(t.html.join('')) && !leaks(await t.page.content()));
      ok('до нажатия: три кнопки связи', (await t.page.locator(mobile ? '#mbar button' : '#contacts .cbtn').count()) === (mobile ? 1 : 3));
      ok('до нажатия: просмотр страницы событий не создаёт', (await events(full)) === evBase); 
      await t.page.close(); }
    for (const [kind, expect] of [['call', `tel:+${DIG}`], ['whatsapp', `https://wa.me/${DIG}`], ['telegram', `https://t.me/${TG}`]] as const) {
      const before = await events(full);
      const t = await open(ctx, full);
      await press(t.page, kind); await sleep(700);
      ok(`${kind}: ровно один переход на ${kind === 'call' ? 'tel:' : new URL(expect).host}`, t.nav.length === 1 && same(t.nav[0], expect), JSON.stringify(t.nav));
      if (kind !== 'call') ok(`${kind}: к внешнему адресу один запрос (заглушка)`, t.external.length === 1 && same(t.external[0], expect), JSON.stringify(t.external));
      ok(`${kind}: window.open не вызывался`, (await t.page.evaluate(() => (window as any).__opens).catch(() => 0)) === 0);
      ok(`${kind}: одно событие contact_events`, (await events(full)) === before + 1);
      if (kind === 'call') {
        ok('call: остаёмся на странице объявления', t.page.url().startsWith(`${base}/car/`));
        await sleep(1200);
        ok('call: после паузы кнопки снова доступны', await t.page.locator('.cbtn').evaluateAll((bs: any[]) => bs.length > 0 && bs.every((b) => !b.disabled && /Позвонить|WhatsApp|Telegram/.test(b.textContent))));
      } else ok(`${kind}: переход в этой же вкладке, новых вкладок нет`, ctx.pages().length === 1 && t.page.url().startsWith(expect), `${ctx.pages().length} ${t.page.url()}`);
      if (kind === 'call') ok('call: новых вкладок нет', ctx.pages().length === 1);
      ok(`${kind}: в консоли нет контактов`, !leaks(t.logs.join('\n')));
      await t.page.close();
    }
    // быстрые повторные нажатия
    { const before = await events(full); const t = await open(ctx, full);
      if (mobile) { await t.page.click('#mbar button'); await t.page.waitForSelector('.sheet .cbtn'); }
      const sel = mobile ? '.sheet [data-kind=telegram]' : '#contacts [data-kind=telegram]';
      await t.page.evaluate((s: string) => { const b = document.querySelector(s) as HTMLElement; b.click(); b.click(); b.click(); b.click(); }, sel);
      await sleep(900);
      ok('быстрые 4 клика подряд: один переход и одно событие', t.nav.length === 1 && (await events(full)) === before + 1, `nav=${t.nav.length}`);
      await t.page.close(); }
    // ошибки
    for (const [name, status, re, abort] of [['404', 404, /недоступен/, false], ['429', 429, /Слишком много/, false], ['500 (не JSON)', 502, /Не удалось получить/, false], ['обрыв сети', 0, /Не удалось получить/, true]] as const) {
      const before = await events(full); const t = await open(ctx, full);
      await t.page.route('**/api/listings/*/contact', (r: any) => abort ? r.abort() : r.fulfill({ status, contentType: status === 502 ? 'text/html' : 'application/json', body: status === 502 ? '<h1>Bad Gateway</h1>' : JSON.stringify({ error: 'x' }) }));
      if (mobile) { await t.page.click('#mbar button'); await t.page.waitForSelector('.sheet .cbtn'); }
      const sel = mobile ? '.sheet [data-kind=whatsapp]' : '#contacts [data-kind=whatsapp]';
      await t.page.click(sel); await t.page.waitForSelector('.cerr');
      const msg = await t.page.locator('.cerr').first().innerText();
      ok(`ошибка ${name}: сообщение показано`, re.test(msg), msg);
      ok(`ошибка ${name}: перехода нет, события нет`, t.nav.length === 0 && (await events(full)) === before);
      ok(`ошибка ${name}: кнопки восстановлены и подписаны`, (await t.page.locator(mobile ? '.sheet .cbtn' : '#contacts .cbtn').evaluateAll((bs: any[]) => bs.every((b) => !b.disabled && /Позвонить|WhatsApp|Telegram/.test(b.textContent)))));
      ok(`ошибка ${name}: нет телефона/username в странице и консоли`, !leaks(await t.page.content()) && !leaks(t.logs.join('\n')));
      await t.page.unroute('**/api/listings/*/contact');
      await t.page.click(sel); await sleep(700);
      ok(`ошибка ${name}: повторное нажатие после восстановления работает (один переход)`, t.nav.length === 1 && same(t.nav[0], `https://wa.me/${DIG}`));
      ok(`ошибка ${name}: при новом нажатии прежнее сообщение убрано`, (await t.page.locator('.cerr').count().catch(() => 0)) === 0);
      await t.page.close();
    }
    // отсутствие контактов
    { const t = await open(ctx, tgOnly);
      const kinds = await t.page.locator('.cbtn').evaluateAll((bs: any[]) => bs.map((b) => b.dataset.kind));
      if (mobile) { await t.page.click('#mbar button'); await t.page.waitForSelector('.sheet .cbtn'); }
      const inSheet = await t.page.locator('.cbtn').evaluateAll((bs: any[]) => bs.map((b) => b.dataset.kind));
      ok('только Telegram: показана одна кнопка Telegram', JSON.stringify([...new Set(inSheet)]) === '["telegram"]', JSON.stringify([kinds, inSheet]));
      await t.page.close(); }
    { const t = await open(ctx, none);
      ok('без контактов: кнопок нет, понятная подпись, нижней панели нет', (await t.page.locator('.cbtn').count()) === 0 && (await t.page.locator('#mbar').count()) === 0 && /не указал способ связи/.test(await t.page.locator('.aside').innerText()));
      await t.page.close(); }
    { const t = await open(ctx, rented);
      ok('сдано (rented): кнопок нет, контакты не запрашиваются', (await t.page.locator('.cbtn').count()) === 0 && (await events(rented)) === 0 && !leaks(await t.page.content()));
      await t.page.close(); }
    await ctx.close();
  }
  await browser.close(); await api.close(); web.close(); await pool.end();
  console.log(`\nИтого: ok=${pass}, ошибок=${fail}`); process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(2); });
