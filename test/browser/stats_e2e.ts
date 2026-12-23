// Реальные клики в Chrome → listing_events → кабинет, админка, Excel. НЕ входит в npm test.
// Запуск: PLAYWRIGHT_CORE=... CHROME=... NODE_ENV=test npx tsx test/browser/stats_e2e.ts
import '../env.js';
import http from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { config } from '../../src/config.js';
import { pool, q } from '../../src/db.js';
import { buildServer } from '../../src/api/server.js';
import { createCarListing, upsertTelegramUser } from '../../src/services/listings.js';
import { approveListing } from '../../src/services/moderation.js';
import { confirmChallengeByBot } from '../../src/services/telegramLogin.js';
import { car, makeAdmin, resetDb } from '../helpers.js';

config.botToken = '123456:FAKE_E2E'; config.botUsername = 'taxirent_test_bot';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const SITE = path.resolve(new URL('../../site', import.meta.url).pathname);
let pass = 0, fail = 0;
const eq = (name: string, got: unknown, want: unknown) => { const ok = JSON.stringify(got) === JSON.stringify(want); ok ? pass++ : fail++; console.log(`  [${ok ? 'ok' : 'FAIL'}] ${name}${ok ? '' : ` got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`); };
const UA = (n: string) => `Mozilla/5.0 (Linux; Android 14; ${n}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36`;

async function main() {
  await resetDb();
  const admin = (await makeAdmin()).user.id;
  const A = await upsertTelegramUser({ id: 980001, username: 'owner_a', name: 'Владелец А' });
  const B = await upsertTelegramUser({ id: 980002, username: 'owner_b', name: 'Владелец Б' });
  const one = await createCarListing(A.id, car({ phone: '+77010000001', telegram: 'owner_a' }) as any);
  const two = await createCarListing(B.id, car({ model: 'rio', make: 'kia' }) as any);
  await approveListing(one, admin); await approveListing(two, admin);
  await q(`UPDATE listings SET contact_phone='+77010000001', contact_telegram='owner_a' WHERE id=$1`, [one]);
  await q(`UPDATE listings SET contact_phone='+77010000002', contact_telegram='owner_b' WHERE id=$1`, [two]);
  const api = buildServer(); await api.listen({ port: 0, host: '127.0.0.1' });
  const apiPort = (api.server.address() as any).port;
  const web = http.createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    if (u.pathname.startsWith('/api/') || u.pathname === '/car/') {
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
  const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  const errs: string[] = [];
  async function visitor(name: string) {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, userAgent: UA(name), acceptDownloads: true });
    const p = await ctx.newPage(); p.on('pageerror', (e: any) => errs.push(e.message));
    await p.route(/^https:\/\/(wa\.me|t\.me)\//, (r: any) => r.fulfill({ status: 204 }));   // 204: переход начат, страница остаётся
    return p;
  }
  const nav: string[] = [];
  async function press(p: any, kind: string, double = false) {
    const b = p.locator(`#contacts button[data-kind="${kind}"]`);
    const resp = p.waitForResponse((r: any) => r.url().includes('/contact'));
    if (double) await b.dblclick(); else await b.click();
    nav.push(`${(await resp).status()} ${kind}`);
    await p.waitForTimeout(2300);                     // дольше окна технического дубля (2 с) и паузы кнопки
  }

  // посетитель А пришёл по ссылке из канала
  const a = await visitor('A');
  await a.goto(`${base}/cars/?src=tg`); await a.waitForTimeout(2000);                  // показы
  const card = a.locator(`a[href*="/car/?id=${one}"]`).first();
  await card.scrollIntoViewIfNeeded(); await a.waitForTimeout(2000); await card.click();   // вторая карточка ниже экрана: показ только после прокрутки
  await a.waitForSelector('#contacts'); await a.waitForTimeout(800);
  await press(a, 'whatsapp', true); await press(a, 'whatsapp'); await press(a, 'telegram'); await press(a, 'call');   // звонок последним: после tel: headless Chrome не принимает клики
  // посетитель Б: прямой заход с сайта, перезагрузка, один WhatsApp
  const b = await visitor('B');
  await b.goto(`${base}/car/?id=${two}`); await b.waitForSelector('#contacts'); await b.reload(); await b.waitForSelector('#contacts'); await b.waitForTimeout(800);
  await press(b, 'whatsapp');

  console.log('  contact responses:', nav.join(', '));
  const rows = await q<any>(`SELECT listing_id::int l, type, coalesce(channel,'-') ch, source, count(*)::int n, count(*) FILTER (WHERE is_unique)::int u FROM listing_events GROUP BY 1,2,3,4 ORDER BY 1,2,3`);
  const got = rows.map((r) => `${r.l === one ? 1 : 2} ${r.type} ${r.ch} ${r.source} ${r.n}/${r.u}`);
  eq('события в БД без двойного счёта', got.sort(), [
    '1 click - telegram 1/0', '1 contact call telegram 1/1', '1 contact telegram telegram 1/1', '1 contact whatsapp telegram 2/1',
    '1 impression - telegram 1/0', '1 view - telegram 1/0', '2 contact whatsapp site 1/1', '2 impression - telegram 1/0', '2 view - site 1/0'].sort());

  // история до сбора: без источника и уникальности
  await q(`INSERT INTO listing_events (listing_id, owner_id, type, channel, day, created_at) VALUES ($1,$2,'contact','call','2026-01-05','2026-01-05')`, [one, A.id]);

  async function screen(user: number | null, tg: number, url: string, api: string) {
    await q('DELETE FROM auth_throttle');
    const p = await visitor(`login-${tg}`);
    await p.goto(`${base}/account/`); await p.click('.acc-empty .btn-y'); await p.click('.modal .btn-y'); await p.waitForSelector('.matchnum');
    const num = Number(await p.textContent('.matchnum'));
    const cid = (await q<any>(`SELECT id FROM auth_challenges WHERE status='pending' ORDER BY created_at DESC LIMIT 1`))[0].id;
    await confirmChallengeByBot(cid, tg, num); await p.waitForSelector('.cab-chip', { timeout: 15000 });
    await p.goto(base + url);
    if (user) await p.click('text=Показать статистику');
    await p.waitForSelector('[aria-label="Период"]'); await p.selectOption('[aria-label="Период"]', 'all'); await p.waitForTimeout(1200);
    const json = await p.evaluate(async (u: string) => (await fetch(u, { headers: { 'X-Requested-With': 'taxirent-web' } })).json(), `${api}?period=all`);
    const tiles = await p.locator('.st-tiles dd').allTextContents();
    const [d] = await Promise.all([p.waitForEvent('download'), p.click('text=Скачать Excel')]);
    const wb = new ExcelJS.Workbook(); await wb.xlsx.readFile(await d.path());
    return { json, tiles, wb, p };
  }
  const KEYS = ['impressions', 'clicks', 'views', 'visitors', 'contacts', 'contactsUnique', 'contactsUnknown', 'whatsapp', 'whatsappUnique', 'call', 'callUnique', 'telegram', 'telegramUnique', 'conversion', 'whatsappUnknown', 'callUnknown', 'telegramUnknown'];
  const xl = (ws: any, n: number) => KEYS.map((_, i) => { const v = ws.getRow(n).getCell(i + 2).value; return v === 'нет данных' ? null : v; });
  const vals = (m: any) => KEYS.map((k) => m[k]);
  const s = (x: any) => (x === null ? '—' : x.toLocaleString('ru-RU'));
  const pair = (t: number, u: number | null, k: number) => `${s(t)} / ${k && u !== null ? '≥ ' : ''}${s(u)}`;
  const shown = (m: any) => [s(m.impressions), s(m.clicks), s(m.views), s(m.visitors), pair(m.contacts, m.contactsUnique, m.contactsUnknown), pair(m.whatsapp, m.whatsappUnique, m.whatsappUnknown), pair(m.call, m.callUnique, m.callUnknown), pair(m.telegram, m.telegramUnique, m.telegramUnknown), m.conversion === null ? '—' : `${s(m.conversion)}%`];
  async function check(name: string, r: Awaited<ReturnType<typeof screen>>) {
    eq(`${name}: экран = API`, r.tiles, shown(r.json.total));
    eq(`${name}: Excel «Итого» = API`, xl(r.wb.worksheets[0], 2), vals(r.json.total));
    eq(`${name}: Excel строки = API`, r.json.rows.map((_: any, i: number) => xl(r.wb.worksheets[1], i + 2)), r.json.rows.map(vals));
    eq(`${name}: Excel по дням = API`, r.json.days.map((_: any, i: number) => xl(r.wb.worksheets[2], i + 2)), r.json.days.map(vals));
    for (const k of ['views', 'contacts', 'whatsapp', 'call', 'telegram']) {
      const sum = (list: any[]) => list.reduce((n, x) => n + x[k], 0);
      eq(`${name}: ${k} — итог = сумма строк = сумма дней`, [sum(r.json.rows), sum(r.json.days)], [r.json.total[k], r.json.total[k]]);
    }
  }
  const ca = await screen(A.id, 980001, '/account/', '/api/web/me/stats');
  const cb = await screen(B.id, 980002, '/account/', '/api/web/me/stats');
  const adm = await screen(null, 700001, '/admin/stats/', '/api/web/admin/stats');
  await check('кабинет А', ca); await check('кабинет Б', cb); await check('админка', adm);
  for (const k of ['impressions', 'clicks', 'views', 'contacts', 'contactsUnique', 'whatsapp', 'call', 'telegram'])
    eq(`админ = А + Б: ${k}`, adm.json.total[k], (ca.json.total[k] ?? 0) + (cb.json.total[k] ?? 0));
  eq('кабинет А: цифры', vals(ca.json.total), [1, 1, 1, 1, 5, 3, 1, 2, 1, 2, 1, 1, 1, 100, 0, 1, 0]);
  eq('кабинет Б: цифры', vals(cb.json.total), [1, 0, 1, 1, 1, 1, 0, 1, 1, 0, 0, 0, 0, 100, 0, 0, 0]);
  eq('просмотры кабинета и админки не включают входы владельцев и админа', (await q<any>(`SELECT count(*)::int n FROM listing_events`))[0].n, 11);
  eq('contact_events = новые клики (прежний учёт не расходится)', (await q<any>('SELECT count(*)::int n FROM contact_events'))[0].n, 5);
  eq('ошибок JS нет', errs, []);
  console.log(`\n${pass} ok, ${fail} fail`);
  await browser.close(); web.close(); await api.close(); await pool.end();
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
