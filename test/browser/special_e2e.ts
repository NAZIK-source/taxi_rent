// Полный цикл спецтехники в настоящем браузере: админка → подтверждение владельцем → модерация → публикация → правка → статистика → архив.
//   PLAYWRIGHT_CORE=$(npm root -g)/playwright CHROME=/opt/pw-browsers/chromium WEB_LISTINGS_ENABLED=1 npx tsx test/browser/special_e2e.ts
import '../env.js';
import http from 'node:http';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, statSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
process.env.PHOTO_STORAGE_DIR = mkdtempSync(path.join(tmpdir(), 'sp-'));
const { config } = await import('../../src/config.js');
config.botToken = '123456:FAKE_E2E'; config.botUsername = 'taxirent_test_bot';
const { q } = await import('../../src/db.js');
const { buildServer } = await import('../../src/api/server.js');
const { upsertTelegramUser } = await import('../../src/services/listings.js');
const { confirmChallengeByBot } = await import('../../src/services/telegramLogin.js');
const { makeAdmin, resetDb } = await import('../helpers.js');
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE!);
const SITE = path.resolve('site');
await resetDb();
const admin: any = await makeAdmin();
const fakeBot: any = { api: new Proxy({}, { get: () => async () => ({ message_id: 1, chat: { id: 1 } }) }) };
const api = buildServer(fakeBot); await api.listen({ port: 0, host: '127.0.0.1' });
const apiPort = (api.server.address() as any).port;
const web = http.createServer((req, res) => {
  const u = new URL(req.url!, 'http://x');
  if (u.pathname.startsWith('/api/')) {
    const pr = http.request({ host: '127.0.0.1', port: apiPort, path: req.url, method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode!, r.headers); r.pipe(res); });
    return void req.pipe(pr);
  }
  let f = path.join(SITE, u.pathname);
  if (existsSync(f) && statSync(f).isDirectory()) f = path.join(f, 'index.html');
  if (!existsSync(f)) { res.writeHead(404); return res.end(); }
  const types: Record<string, string> = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml' };
  res.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream' });
  res.end(readFileSync(f));
});
await new Promise<void>((r) => web.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(web.address() as any).port}`;
const browser = await chromium.launch({ executablePath: process.env.CHROME, args: ['--no-sandbox'] });
const errs: string[] = [];
async function open(vp = { width: 1280, height: 900 }) {
  const ctx = await browser.newContext({ viewport: vp, acceptDownloads: true, userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130 Safari/537.36' });
  await ctx.addInitScript('window.__name = (f) => f;');
  await ctx.route(/wa\.me|t\.me|^tel:/, (r: any) => r.abort());
  const page = await ctx.newPage();
  page.setDefaultTimeout(20_000);
  page.on('pageerror', (e: any) => errs.push(String(e)));
  return page;
}
async function login(page: any, tg: number) {
  await page.goto(base + '/special/place/');
  await page.click('#splace .btn-y'); await page.click('.modal .btn-y'); await page.waitForSelector('.matchnum');
  const num = Number(await page.textContent('.matchnum'));
  const id = (await q<{ id: string }>(`SELECT id FROM auth_challenges WHERE status='pending' ORDER BY created_at DESC LIMIT 1`))[0].id;
  await confirmChallengeByBot(id, tg, num);
  await page.waitForSelector('#splace form, #splace .state .btn-y', { timeout: 20_000 });
  await page.waitForTimeout(3000);
}
const step = (t: string) => console.log('✓ ' + t);
const pic = path.join(process.env.PHOTO_STORAGE_DIR!, '..', `sp-${process.pid}.jpg`);
writeFileSync(pic, await sharp({ create: { width: 800, height: 600, channels: 3, background: '#8a9aa8' } }).jpeg().toBuffer());

const owner = await upsertTelegramUser({ id: 970001, username: 'own', name: 'Алексей' });
await q(`UPDATE users SET phone='+77010000000' WHERE id=$1`, [owner.id]);
const adm = await open(); await login(adm, Number(admin.tgId ?? admin.telegramId ?? 700001));
const own = await open(); await login(own, 970001);

async function fill(page: any, make: string) {
  await page.waitForSelector('form.sp-form');
  await page.selectOption('[name=category]', 'truck-crane');
  await page.fill('[name=make]', make); await page.fill('[name=model]', 'QY25K'); await page.fill('[name=year]', '2020');
  await page.fill('[name=price_shift]', '100000'); await page.fill('[name=spec_capacityT]', '25');
  await page.setInputFiles('input[type=file]', pic); await page.waitForSelector('.sp-thumb');
}

// 1. админка: черновик за арендодателя с аккаунтом
await adm.goto(base + '/admin/landlords/');
await adm.fill('#find-phone', '+77010000000'); await adm.press('#find-phone', 'Enter');
await adm.click('text=Добавить спецтехнику'); await fill(adm, 'XCMG');
await adm.click('form.sp-form button[type=submit]'); await adm.waitForSelector('text=Черновик сохранён');
step('админка: черновик за арендодателя с аккаунтом');
// 1б. карточка без аккаунта: создать, добавить технику, изменить
await adm.goto(base + '/admin/landlords/');
await adm.fill('#np-name', 'ТОО Тест'); await adm.fill('#np-phone', '+77020000000'); await adm.fill('#np-consent', 'по телефону');
await adm.click('#newp button[type=submit], #newp button:not([type=button])');
await adm.click('text=Добавить спецтехнику'); await fill(adm, 'Zoomlion');
await adm.click('form.sp-form button[type=submit]'); await adm.waitForSelector('text=Черновик сохранён');
await adm.goto(base + '/admin/landlords/'); await adm.click('#plist >> text=ТОО Тест');
await adm.click('#detail >> text=Изменить'); await adm.waitForSelector('.sp-thumb');
await adm.fill('[name=price_shift]', '110000'); await adm.click('form.sp-form button[type=submit]'); await adm.waitForSelector('text=Черновик сохранён');
assert.equal((await q(`SELECT l.price_shift FROM listings l WHERE l.prospect_id IS NOT NULL`))[0].price_shift, 110000);
step('админка: карточка без аккаунта — создание и правка черновика');

// 2. владелец подтверждает, админ одобряет
const status = async () => (await q<{ id: string; status: string }>(`SELECT id, status::text AS status FROM listings WHERE owner_id=$1 AND section='special'`, [owner.id]))[0];
await own.goto(base + '/account/');
await own.click('#cab-special >> text=Подтвердить и отправить на модерацию'); await own.click('text=Принимаю и отправляю');
await own.waitForSelector('#cab-special >> text=На модерации');
assert.equal((await status()).status, 'pending');
step('владелец подтвердил черновик → на модерации');
const approve = async () => {
  await adm.goto(base + '/admin/moderation/');
  await adm.locator('.md-card', { hasText: 'XCMG' }).first().locator('text=Одобрить').click();
  for (let i = 0; i < 50 && (await status()).status !== 'active'; i++) await adm.waitForTimeout(200);
  assert.equal((await status()).status, 'active');
};
await approve(); step('модерация в админке → опубликовано');
const id = Number((await status()).id);

// 3. закрытый раздел: владелец не видит каталог, админ видит; статистика не пишется
const events = async () => (await q(`SELECT type, channel, is_unique FROM listing_events WHERE listing_id=$1 ORDER BY id`, [id]));
await adm.goto(base + '/special/'); await adm.waitForSelector('.grid .card'); await adm.waitForTimeout(2500);
await adm.click('.grid .card'); await adm.waitForSelector('.sp-detail');
await own.goto(base + '/special/'); await own.waitForSelector('text=Раздел скоро откроется');
await adm.waitForTimeout(1000);
assert.deepEqual(await events(), []);
step('раздел закрыт: посетителю заглушка, админу предпросмотр, статистика не пишется');

// 4. правка владельцем → повторная модерация
await own.goto(base + '/special/place/?edit=' + id); await own.waitForSelector('.sp-thumb');
await own.fill('[name=price_shift]', '120000'); await own.check('[name=accept_terms]'); await own.click('form.sp-form button[type=submit]');
await own.waitForSelector('text=Отправлено на модерацию');
assert.equal((await status()).status, 'pending');
await approve(); step('правка → на модерацию → снова опубликовано');

// 5. статистика при открытом разделе
config.specialPublic = true;
const anon = await open({ width: 390, height: 800 });
await anon.goto(base + '/special/'); await anon.waitForSelector('.grid .card');
await anon.locator('.grid .card').first().scrollIntoViewIfNeeded(); await anon.waitForTimeout(3000);
await anon.click('.grid .card'); await anon.waitForSelector('.sp-detail');
for (const name of ['WhatsApp', 'Позвонить', 'WhatsApp']) {
  await anon.click(`.sp-contacts >> text=${name}`).catch(() => {}); await anon.waitForTimeout(1500);
  if (!anon.url().startsWith(base + '/special/')) await anon.goto(base + '/special/?id=' + id);
  await anon.waitForSelector('.sp-contacts');
}
await anon.waitForTimeout(1500);
const ev = await events();
const count = (t: string) => ev.filter((e: any) => e.type === t).length;
console.log('  события:', JSON.stringify(ev.map((e: any) => [e.type, e.channel, e.is_unique])));
assert.ok(count('impression') >= 1, 'показ'); assert.ok(count('click') >= 1, 'переход'); assert.ok(count('view') >= 1, 'просмотр');
assert.ok(count('contact') >= 2, 'контакты');
assert.equal(ev.filter((e: any) => e.type === 'contact' && e.channel === 'whatsapp' && e.is_unique).length, 1, 'повторный клик не уникален');
step('статистика: показ, переход, просмотр, контакты');
await own.goto(base + '/account/'); await own.click('text=Показать статистику');
await own.waitForSelector('text=XCMG QY25K 2020');
const [dl] = await Promise.all([own.waitForEvent('download'), own.click('text=Скачать Excel')]);
assert.ok(statSync(await dl.path()).size > 3000);
const mine = await own.evaluate(async () => (await fetch('/api/web/me/stats?period=30d', { headers: { 'X-Requested-With': 'taxirent-web' } })).text());
assert.match(mine, /XCMG/);
await adm.goto(base + '/admin/stats/');
await adm.locator('select[aria-label="Раздел"]').selectOption('special');
await adm.waitForSelector('text=XCMG QY25K 2020');
step('статистика в кабинете, админке и Excel');

// 6. архив
await own.goto(base + '/account/'); await own.click('#cab-special >> text=В архив'); await own.click('#cab-special .cab-acts >> button:has-text("В архив")');
for (let i = 0; i < 50 && (await status()).status !== 'archived'; i++) await own.waitForTimeout(200);
assert.equal((await status()).status, 'archived');
assert.equal((await fetch(`${base}/api/special/listings/${id}`)).status, 404);
assert.equal((await events()).length, ev.length);
step('архив: снято из каталога, статистика сохранена');
assert.deepEqual(errs, []);
console.log('ГОТОВО');
await browser.close(); web.close(); await api.close(); process.exit(0);
