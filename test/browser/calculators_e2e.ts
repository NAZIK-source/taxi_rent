// Браузерная проверка калькуляторов в настоящем Chrome: расчёт, правка полей, ошибки, мобильная вёрстка, подвал, ссылки. БД не нужна.
// Запуск: PLAYWRIGHT_CORE=/путь/к/playwright-core CHROME=/usr/bin/google-chrome SHOTS=/tmp/shots npx tsx test/browser/calculators_e2e.ts
import http from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { driverCalc, ownerCalc, money } from '../../src/services/calculators.js';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const SITE = path.resolve(new URL('../../site', import.meta.url).pathname); const SHOTS = process.env.SHOTS || '';
let pass = 0, fail = 0;
const ok = (name: string, cond: boolean, extra = '') => { cond ? pass++ : fail++; console.log(`  [${cond ? 'ok' : 'FAIL'}] ${name}${cond ? '' : ' ' + extra}`); };
const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.webmanifest': 'application/json' };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent((req.url ?? '/').split('?')[0]); if (p.startsWith('/api/')) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":"x"}'); }
  let f = path.join(SITE, p); if (existsSync(f) && statSync(f).isDirectory()) f = path.join(f, 'index.html');
  if (!f.startsWith(SITE) || !existsSync(f)) { res.writeHead(404); return res.end('404'); }
  res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream' }); res.end(readFileSync(f));
});
const num = (s: string) => s;

async function main() {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r)); const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  for (const [label, vp] of [['desktop', { width: 1280, height: 900 }], ['mobile', { width: 390, height: 844 }]] as const) {
    const ctx = await browser.newContext({ viewport: vp, isMobile: label === 'mobile', hasTouch: label === 'mobile', deviceScaleFactor: label === 'mobile' ? 2 : 1 });
    const pg = await ctx.newPage(); const errs: string[] = [];
    pg.on('pageerror', (e: Error) => errs.push(e.message)); pg.on('console', (m: any) => { if (m.type() === 'error' && !/401|404|Failed to load resource/.test(m.text())) errs.push(m.text()); });
    // ---- водитель ----
    await pg.goto(base + '/calculator/driver/'); await pg.waitForSelector('.kc-big');
    const d0 = driverCalc({ revenue: 35000, workDays: 26, rent: 10000, rentDays: 26, fuel: 6000, commission: 0, tax: 0, other: 0 });
    ok(`${label}: водитель — пример совпадает с формулой бота`, (await pg.textContent('.kc-big')) === money(d0.net), await pg.textContent('.kc-big'));
    ok(`${label}: разбивка доходов и расходов (таблица)`, (await pg.locator('.kc-tbl tr').count()) >= 8 && /Итого на руки/.test(await pg.textContent('.kc-tbl')));
    await pg.fill('#f-revenue', '40к'); await pg.fill('#f-commission', '15%'); await pg.fill('#f-tax', '3'); await pg.fill('#f-other', '5 000');
    const d1 = driverCalc({ revenue: 40000, workDays: 26, rent: 10000, rentDays: 26, fuel: 6000, commission: 15, tax: 3, other: 5000 });
    ok(`${label}: правка всех полей пересчитывает по формулам бота`, (await pg.textContent('.kc-big')) === money(d1.net), await pg.textContent('.kc-big'));
    ok(`${label}: итог в таблице = итог крупно`, (await pg.locator('.kc-tot td').first().textContent()) === money(d1.net));
    await pg.fill('#f-workDays', '0'); ok(`${label}: 0 рабочих дней — ошибка, результат скрыт`, /от 1 до 30/.test(await pg.textContent('#e-workDays')) && (await pg.locator('.kc-big').count()) === 0 && (await pg.getAttribute('#f-workDays', 'aria-invalid')) === 'true');
    await pg.fill('#f-workDays', '26'); await pg.fill('#f-revenue', '-5'); ok(`${label}: отрицательное значение отклонено`, /отрицательным/.test(await pg.textContent('#e-revenue')));
    await pg.fill('#f-revenue', 'abc'); ok(`${label}: нечисловой ввод отклонён`, /Введите сумму/.test(await pg.textContent('#e-revenue')));
    await pg.fill('#f-revenue', ''); ok(`${label}: пустое поле — «Введите значение»`, /Введите значение/.test(await pg.textContent('#e-revenue')));
    await pg.fill('#f-revenue', '0'); const d2 = driverCalc({ revenue: 0, workDays: 26, rent: 10000, rentDays: 26, fuel: 6000, commission: 15, tax: 3, other: 5000 });
    ok(`${label}: нулевая выручка — убыток показан со знаком минус и предупреждением`, (await pg.textContent('.kc-big')) === money(d2.net) && /в минус/.test(await pg.textContent('.kc-warn')));
    await pg.click('#kc-reset'); ok(`${label}: «Вернуть пример» восстанавливает расчёт`, (await pg.textContent('.kc-big')) === money(d0.net));
    ok(`${label}: нет горизонтальной прокрутки`, await pg.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    ok(`${label}: ссылка на каталог`, (await pg.getAttribute('a.btn-y[href="/cars/"]', 'href')) === '/cars/');
    if (label === 'mobile') { ok('mobile: нижняя панель с итогом', await pg.isVisible('#kc-sticky') && (await pg.textContent('#kc-sticky .kc-sv')) === money(d0.net));
      ok('mobile: поля ≥ 44px по высоте', await pg.evaluate(() => [...document.querySelectorAll('.kc-in .inp')].every((e) => e.getBoundingClientRect().height >= 44)));
      ok('mobile: у числовых полей цифровая клавиатура', (await pg.getAttribute('#f-workDays', 'inputmode')) === 'numeric'); }
    else ok('desktop: нижняя панель скрыта', !(await pg.isVisible('#kc-sticky')));
    if (SHOTS) { await pg.screenshot({ path: `${SHOTS}/driver-${label}-top.png` }); await pg.locator('#kc-out').scrollIntoViewIfNeeded(); await pg.waitForTimeout(500); await pg.screenshot({ path: `${SHOTS}/driver-${label}-result.png` }); }
    // подвал
    const soc = await pg.evaluate(() => [...document.querySelectorAll('.ftr-soc a')].map((a) => { const r = a.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), href: (a as HTMLAnchorElement).href, svg: !!a.querySelector('svg') }; }));
    ok(`${label}: соцсети — вертикально, по порядку, с иконками`, soc.length === 3 && soc.every((s: any) => s.svg && s.x === soc[0].x) && soc[0].y < soc[1].y && soc[1].y < soc[2].y, JSON.stringify(soc));
    ok(`${label}: ссылки соцсетей`, JSON.stringify(soc.map((s: any) => s.href)) === JSON.stringify(['https://www.instagram.com/taxirent.kz/', 'https://www.tiktok.com/@taxirent.kz', 'https://t.me/TaxiRent_kz', 'https://www.threads.com/@taxirent.kz']));
    // ---- владелец ----
    await pg.goto(base + '/calculator/owner/'); await pg.waitForSelector('.kc-big');
    const o0 = ownerCalc({ carPrice: 9e6, rentDay: 14000, downtime: 4, service: 20000, otherYear: 150000, tax: 0, deprec: 10 });
    ok(`${label}: владелец — пример совпадает с формулой бота`, (await pg.textContent('.kc-big')) === money(o0.cash), await pg.textContent('.kc-big'));
    await pg.fill('#f-carPrice', '12 млн'); await pg.fill('#f-rentDay', '16000'); await pg.fill('#f-downtime', '6'); await pg.fill('#f-tax', '4'); await pg.fill('#f-deprec', '12,5');
    const o1 = ownerCalc({ carPrice: 12e6, rentDay: 16000, downtime: 6, service: 20000, otherYear: 150000, tax: 4, deprec: 12.5 });
    ok(`${label}: правка полей владельца`, (await pg.textContent('.kc-big')) === money(o1.cash), await pg.textContent('.kc-big'));
    await pg.fill('#f-carPrice', '0'); ok(`${label}: стоимость 0 — ошибка`, /от 1 до/.test(await pg.textContent('#e-carPrice')));
    await pg.fill('#f-carPrice', '9 млн'); await pg.fill('#f-downtime', '31'); ok(`${label}: простой 31 — ошибка`, /от 0 до 30/.test(await pg.textContent('#e-downtime')));
    await pg.fill('#f-downtime', '30'); ok(`${label}: простой 30 — доход ≤ 0, без NaN`, !/NaN|Infinity|undefined/.test(await pg.textContent('#kc-out')) && /не окупается/.test(await pg.textContent('#kc-out')));
    await pg.click('#kc-reset');
    const cta = pg.locator('a.btn-y', { hasText: 'Разместить авто бесплатно' }); ok(`${label}: кнопка «Разместить авто бесплатно» → /place/`, (await cta.getAttribute('href')) === '/place/');
    ok(`${label}: нет горизонтальной прокрутки (владелец)`, await pg.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    if (SHOTS) { await pg.screenshot({ path: `${SHOTS}/owner-${label}-top.png` }); await pg.locator('#kc-out').scrollIntoViewIfNeeded(); await pg.waitForTimeout(500); await pg.screenshot({ path: `${SHOTS}/owner-${label}-result.png` }); }
    // ---- хаб, навигация ----
    await pg.goto(base + '/calculator/'); ok(`${label}: хаб — две плитки со ссылками`, (await pg.locator('.kc-tile a').evaluateAll((a: any[]) => a.map((x) => x.getAttribute('href')))).join() === '/calculator/driver/,/calculator/owner/');
    if (SHOTS) await pg.screenshot({ path: `${SHOTS}/hub-${label}.png` });
    await pg.goto(base + '/'); if (label === 'mobile') { await pg.click('#burger'); ok('mobile: «Калькуляторы» в мобильном меню', await pg.isVisible('#mnav a[href="/calculator/"]')); await pg.click('#mnav a[href="/calculator/"]'); }
    else { ok('desktop: «Калькуляторы» в шапке', await pg.isVisible('.nav a[href="/calculator/"]')); await pg.click('.nav a[href="/calculator/"]'); }
    await pg.waitForURL('**/calculator/'); ok(`${label}: переход из навигации`, /\/calculator\/$/.test(pg.url()));
    if (SHOTS && label === 'desktop') { await pg.goto(base + '/'); await pg.locator('footer').screenshot({ path: `${SHOTS}/footer-${label}.png` }); }
    if (SHOTS && label === 'mobile') { await pg.goto(base + '/cars/'); await pg.locator('footer').screenshot({ path: `${SHOTS}/footer-${label}.png` }); }
    ok(`${label}: нет ошибок в консоли`, errs.length === 0, errs.join(' | '));
    await ctx.close();
  }
  await browser.close(); server.close(); console.log(`\nИтого: ${pass} ok, ${fail} FAIL`); process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
