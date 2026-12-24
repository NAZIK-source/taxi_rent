// Калькуляторы сайта: совпадение формул с ботом, крайние значения, страницы, навигация, соцсети, SEO, sitemap.
import './env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { pool } from '../src/db.js';
import { buildSitemap } from '../src/services/seo.js';
import { config } from '../src/config.js';
import * as bot from '../src/services/calculators.js';
// @ts-ignore — браузерный модуль без типов
import * as web from '../site/assets/js/calc-core.js';

const page = (p: string) => readFileSync(new URL('../site/' + p, import.meta.url), 'utf8');
const PAGES = ['calculator/index.html', 'calculator/driver/index.html', 'calculator/owner/index.html'];
const ALL = ['index.html', 'cars/index.html', 'car/index.html', 'account/index.html', 'place/index.html', 'privacy/index.html', 'terms/index.html', 'delete-account/index.html', ...PAGES];
test.after(async () => { await pool.end(); });

// детерминированный генератор для случайных проверок
let seed = 12345; const rnd = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
const pick = (a: number, b: number, int = false) => { const x = a + rnd() * (b - a); return int ? Math.round(x) : Math.round(x * 100) / 100; };

test('W1: справочник шагов сайта совпадает с ботом (ключи, единицы, границы, значения по умолчанию)', () => {
  const strip = (s: any[]) => s.map(({ key, unit, min, max, def }) => ({ key, unit, min, max, def }));
  assert.deepEqual(strip(web.DRIVER_STEPS), strip(bot.DRIVER_STEPS)); assert.deepEqual(strip(web.OWNER_STEPS), strip(bot.OWNER_STEPS));
  assert.equal(web.MONTH_DAYS, bot.MONTH_DAYS);
});

test('W2: driverCalc/ownerCalc сайта дают те же числа, что бот, на 4000 случайных и крайних наборов', () => {
  const dr = () => ({ revenue: pick(0, 10_000_000), workDays: pick(1, 30, true), rent: pick(0, 1_000_000), rentDays: pick(0, 30, true), fuel: pick(0, 1_000_000), commission: pick(0, 99), tax: pick(0, 99), other: pick(0, 10_000_000) });
  const ow = () => ({ carPrice: pick(1, 1_000_000_000), rentDay: pick(0, 1_000_000), downtime: pick(0, 30, true), service: pick(0, 10_000_000), otherYear: pick(0, 100_000_000), tax: pick(0, 99), deprec: pick(0, 100) });
  const dEdge = [{ revenue: 0, workDays: 1, rent: 0, rentDays: 0, fuel: 0, commission: 0, tax: 0, other: 0 }, { revenue: 10_000_000, workDays: 30, rent: 1_000_000, rentDays: 30, fuel: 1_000_000, commission: 99, tax: 99, other: 10_000_000 }];
  const oEdge = [{ carPrice: 1, rentDay: 0, downtime: 30, service: 0, otherYear: 0, tax: 0, deprec: 0 }, { carPrice: 1_000_000_000, rentDay: 1_000_000, downtime: 0, service: 10_000_000, otherYear: 100_000_000, tax: 99, deprec: 100 }];
  for (const i of [...dEdge, ...Array.from({ length: 2000 }, dr)]) { assert.deepEqual(web.driverCalc(i), bot.driverCalc(i)); }
  for (const i of [...oEdge, ...Array.from({ length: 2000 }, ow)]) { assert.deepEqual(web.ownerCalc(i), bot.ownerCalc(i)); }
});

test('W3: разбор значений, деньги и проценты на сайте и в боте совпадают; числа из текста бота = числа сайта', () => {
  const raws = ['35000', '35 000 ₸', '35к', '35 тыс', '9 млн', '12,5 млн', '0', '-5', '−5', '', ' ', 'abc', '1e3', '15%', '12,5', '1000000000', '1000000001', '0,001', '١٢٣', '9'.repeat(40), '35000 дн.'];
  for (const k of ['driver', 'owner'] as const) for (const s of bot.stepsOf(k)) for (const raw of raws) assert.equal(web.parseAmount(raw, s), bot.parseAmount(raw, s), `${s.key} «${raw}»`);
  for (const n of [0, 1, -1, 999, 1000, 1234567, -1234567, 0.49, 0.5, 1e9, NaN]) { assert.equal(web.money(n), bot.money(n)); assert.equal(web.pct(n), bot.pct(n)); }
  const d = { revenue: 35000, workDays: 26, rent: 10000, rentDays: 26, fuel: 6000, commission: 10, tax: 3, other: 5000 }; const wd = web.driverCalc(d); const bt = bot.driverText(d);
  for (const v of [wd.gross, wd.commission, wd.rent, wd.fuel, wd.tax, wd.other, wd.net, wd.netPerWorkDay, wd.breakEvenDay]) assert.ok(bt.includes(web.money(v)), `в тексте бота нет ${web.money(v)}`);
  const o = { carPrice: 9_000_000, rentDay: 14000, downtime: 4, service: 20000, otherYear: 150000, tax: 3, deprec: 10 }; const wo = web.ownerCalc(o); const ot = bot.ownerText(o);
  for (const v of [wo.revenue, wo.tax, wo.service, wo.otherMonth, wo.cash, wo.depMonth, wo.afterDep]) assert.ok(ot.includes(web.money(v)), `в тексте бота нет ${web.money(v)}`);
  for (const v of [wo.yieldYear, wo.yieldYearAfterDep, wo.occupancy]) assert.ok(ot.includes(web.pct(v)));
});

test('W4: нулевые, отрицательные и некорректные значения — понятная ошибка; допустимые крайние — конечные числа', () => {
  const d = Object.fromEntries(web.DRIVER_STEPS.map((s: any) => [s.key, s]));
  assert.match(web.errorOf(d.revenue, ''), /Введите значение/); assert.match(web.errorOf(d.revenue, '-100'), /отрицательным/); assert.match(web.errorOf(d.revenue, '−100'), /отрицательным/);
  assert.match(web.errorOf(d.revenue, 'abc'), /от 0 до 10 000 000 ₸/); assert.match(web.errorOf(d.revenue, '10000001'), /до 10 000 000/);
  assert.match(web.errorOf(d.workDays, '0'), /от 1 до 30/); assert.match(web.errorOf(d.workDays, '31'), /от 1 до 30/); assert.match(web.errorOf(d.workDays, '2,5'), /целое число/); assert.match(web.errorOf(d.workDays, '1e1'), /целое число/);
  assert.match(web.errorOf(d.commission, '100'), /от 0 до 99/); assert.match(web.errorOf(d.commission, '15 %%'), /процент/); assert.equal(web.errorOf(d.commission, '15%'), null); assert.equal(web.errorOf(d.revenue, '0'), null);
  const o = Object.fromEntries(web.OWNER_STEPS.map((s: any) => [s.key, s]));
  assert.match(web.errorOf(o.carPrice, '0'), /от 1 до/); assert.match(web.errorOf(o.deprec, '101'), /от 0 до 100/); assert.match(web.errorOf(o.downtime, '31'), /от 0 до 30/);
  // допустимые границы: нет NaN/Infinity, нет деления на ноль
  const flat = (x: any) => Object.values(x).filter((v) => v !== null);
  for (const w of [1, 30]) for (const c of [0, 99]) for (const t of [0, 99]) assert.ok(flat(web.driverCalc({ revenue: 0, workDays: w, rent: 0, rentDays: 0, fuel: 0, commission: c, tax: t, other: 0 })).every(Number.isFinite));
  for (const price of [1, 1e9]) for (const dt of [0, 30]) assert.ok(flat(web.ownerCalc({ carPrice: price, rentDay: 0, downtime: dt, service: 0, otherYear: 0, tax: 0, deprec: 0 })).every(Number.isFinite));
  assert.equal(web.ownerCalc({ carPrice: 9e6, rentDay: 0, downtime: 0, service: 0, otherYear: 0, tax: 0, deprec: 10 }).paybackYears, null, 'нет дохода — не окупается');
  assert.ok(web.driverCalc({ revenue: 0, workDays: 26, rent: 10000, rentDays: 26, fuel: 0, commission: 0, tax: 0, other: 0 }).net < 0, 'убыток считается отрицательным числом');
});

test('W5: у каждой страницы уникальные title, description, H1 и canonical на свой адрес; индексация разрешена', () => {
  const seen = { t: new Set<string>(), d: new Set<string>(), h: new Set<string>() };
  for (const f of PAGES) {
    const h = page(f); const path = '/' + f.replace(/index\.html$/, '');
    const t = h.match(/<title>([^<]+)<\/title>/)![1], d = h.match(/<meta name="description" content="([^"]+)"/)![1], h1 = h.match(/<h1>([^<]+)<\/h1>/)![1];
    assert.equal((h.match(/<h1>/g) ?? []).length, 1, f + ': один H1');
    assert.equal(h.match(/<link rel="canonical" href="([^"]+)"/)![1], 'https://taxirent.kz' + path); assert.equal(h.match(/property="og:url" content="([^"]+)"/)![1], 'https://taxirent.kz' + path);
    assert.ok(t.length >= 30 && t.length <= 75, `${f}: title ${t.length}`); assert.ok(d.length >= 90 && d.length <= 200, `${f}: description ${d.length}`);
    assert.match(h, /<meta name="robots" content="index, follow/); assert.doesNotMatch(h, /noindex/);
    for (const [k, v] of [['t', t], ['d', d], ['h', h1]] as const) { assert.ok(!seen[k].has(v), `${f}: повтор ${k}`); seen[k].add(v); }
    const ld = JSON.parse(h.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)![1]); assert.ok(JSON.stringify(ld).includes('BreadcrumbList'));
    assert.match(h, /<html lang="ru">/); assert.match(h, /Kazakhstan|Казахстан/);
  }
  assert.match(page(PAGES[1]), /WebApplication/);
});

test('W6: sitemap содержит три страницы калькуляторов', async () => {
  const x = await buildSitemap(); const base = new URL(config.siteUrl).origin;
  for (const p of ['/calculator/', '/calculator/driver/', '/calculator/owner/']) assert.ok(x.includes(`<loc>${base}${p}</loc>`), p);
});

test('W7: поля страниц = шаги бота; идентификаторы уникальны; у полей есть подписи; значения-примеры допустимы', () => {
  for (const [f, steps] of [['calculator/driver/index.html', web.DRIVER_STEPS], ['calculator/owner/index.html', web.OWNER_STEPS]] as const) {
    const h = page(f);
    const keys = [...h.matchAll(/<input[^>]*data-k="(\w+)"[^>]*value="([^"]*)"/g)];
    assert.deepEqual(keys.map((m) => m[1]).sort(), steps.map((s: any) => s.key).sort(), f);
    for (const m of keys) { const s = steps.find((x: any) => x.key === m[1]); assert.notEqual(web.parseAmount(m[2], s), null, `${f}: пример ${m[1]}=${m[2]}`); assert.match(h, new RegExp(`<label for="f-${m[1]}">`)); }
    const ids = [...h.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]); assert.equal(new Set(ids).size, ids.length, f + ': id уникальны');
    assert.match(h, /не гарантирует доход или прибыль/); assert.doesNotMatch(h, /гарантированн|гарантируем|100% прибыл|точно заработа/i);
    assert.match(h, /aria-live="polite"/); assert.match(h, /name="viewport"/);
  }
  assert.match(page('calculator/driver/index.html'), /href="\/cars\/">Найти авто в каталоге</);
  assert.match(page('calculator/owner/index.html'), /<a class="btn btn-y" href="\/place\/">Разместить авто бесплатно<\/a>/);
});

test('W8: «Калькуляторы» в шапке, мобильном меню и подвале всех страниц; блок соцсетей — вертикальный, с нужными ссылками', () => {
  const SOC = [['https://www.instagram.com/taxirent.kz/', 'Instagram'], ['https://www.tiktok.com/@taxirent.kz', 'TikTok'], ['https://t.me/TaxiRent_kz', 'Telegram'], ['https://www.threads.com/@taxirent.kz', 'Threads']];
  for (const f of ALL) {
    const h = page(f);
    assert.ok((h.match(/<a href="\/calculator\/"(?: aria-current="page")?>Калькуляторы<\/a>/g) ?? []).length >= 3, `${f}: шапка, мобильное меню и подвал`);
    const soc = h.match(/<div class="ftr-soc">([\s\S]*?)<\/div>/)?.[1]; assert.ok(soc, f + ': нет блока соцсетей'); assert.match(soc!, /<h3>Мы в социальных сетях<\/h3>/);
    assert.ok(h.indexOf('class="ftr-soc"') > h.indexOf('<footer class="ftr">') && h.indexOf('class="ftr-soc"') < h.indexOf('</footer>'), f + ': блок внутри подвала');
    const links = [...soc!.matchAll(/<li><a href="([^"]+)" target="_blank" rel="noopener" aria-label="[^"]+"><svg[\s\S]*?<\/svg><span>([^<]+)<\/span><\/a><\/li>/g)].map((m) => [m[1], m[2]]);
    assert.deepEqual(links, SOC, f); assert.match(soc!, /<ul>/);
  }
  const css = readFileSync(new URL('../site/assets/css/style.css', import.meta.url), 'utf8');
  assert.match(css, /\.ftr-soc ul \{[^}]*display: grid/);
});

test('W9: внутренние ссылки страниц калькуляторов ведут на существующие страницы и файлы; JS без innerHTML', () => {
  for (const f of PAGES) {
    const h = page(f);
    for (const m of h.matchAll(/(?:href|src)="(\/[^"#?]*)(?:[?#][^"]*)?"/g)) {
      const p = m[1]; if (/^\/(account|api)\//.test(p) || p === '/') continue;
      const file = p.endsWith('/') ? p + 'index.html' : p; assert.ok(existsSync(new URL('../site' + file, import.meta.url)), `${f}: нет ${p}`);
    }
    for (const m of h.matchAll(/href="(https:\/\/[^"]+)"/g)) assert.ok(/^https:\/\/(t\.me|wa\.me|www\.instagram\.com|www\.tiktok\.com|www\.threads\.com|taxirent\.kz)\//.test(m[1]), m[1]);
  }
  const js = readFileSync(new URL('../site/assets/js/calculator.js', import.meta.url), 'utf8'); assert.doesNotMatch(js, /innerHTML|eval\(|document\.write/);
});
