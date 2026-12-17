// Обновление кабинета в браузере с закэшированным прежним релизом (assets: max-age=3600, HTML: no-cache). НЕ входит в npm test.
// PREV=/tmp/site-ebf/site (git archive ebf46fc site) PLAYWRIGHT_CORE=... CHROME=... npx tsx test/browser/cabinet_cache_e2e.ts
import http from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const NEW = path.resolve(new URL('../../site', import.meta.url).pathname), PREV = process.env.PREV!;
let pass = 0, fail = 0; const ok = (n: string, c: boolean, e = '') => { c ? pass++ : fail++; console.log(`  [${c ? 'ok' : 'FAIL'}] ${n}${c ? '' : ' ' + e}`); };
let root = PREV; const hits: string[] = [];
const srv = http.createServer((req, res) => {
  const u = new URL(req.url!, 'http://x');
  if (u.pathname.startsWith('/api/')) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{}'); }
  if (/\.(js|css)$/.test(u.pathname)) hits.push(req.url!);
  let f = path.join(root, u.pathname); if (existsSync(f) && statSync(f).isDirectory()) f = path.join(f, 'index.html');
  if (!existsSync(f)) { res.writeHead(404); return res.end('nf'); }
  const ext = path.extname(f);
  res.writeHead(200, { 'content-type': ext === '.js' ? 'text/javascript' : ext === '.css' ? 'text/css' : 'text/html; charset=utf-8', 'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=3600' });
  res.end(readFileSync(f));
});
await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r)); const base = `http://127.0.0.1:${(srv.address() as any).port}`;
const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox'] });
const ctx = await browser.newContext({ viewport: { width: 390, height: 800 }, isMobile: true }); const pg = await ctx.newPage(); const errs: string[] = [];
pg.on('pageerror', (e: any) => errs.push(String(e)));
// Релиз afe8fc4 → этот: изменились общие модули (ui.js, auth.js) и CSS. Старый браузерный кэш (1 час) не должен смешиваться с новым кодом.
const pages: Array<[string, string, string]> = [['/account/', '.acc-empty', 'account'], ['/', '.hero, h1', 'главная'], ['/cars/', 'h1', 'каталог']];
for (const [url, sel, name] of pages) {
  const ctxN = await browser.newContext({ viewport: { width: 390, height: 800 }, isMobile: true }); const pg = await ctxN.newPage(); pg.on('pageerror', (e: any) => errs.push(String(e)));   // чистый кэш на каждую страницу
  root = PREV; hits.length = 0; await pg.goto(base + url); await pg.waitForSelector(sel);
  ok(`${name}: прежний релиз закэширован (ui.js без версии, style.css)`, hits.some((h) => h === '/assets/js/ui.js') && hits.some((h) => h.startsWith('/assets/css/style.css')), hits.join());
  root = NEW; hits.length = 0; await pg.goto(base + url); await pg.waitForSelector(sel); await pg.waitForTimeout(300);
  const uiReq = hits.filter((h) => h.includes('/ui.js')), authReq = hits.filter((h) => h.includes('/auth.js'));
  ok(`${name}: ui.js и auth.js запрошены с новой версией (не из кэша), по одному экземпляру`, uiReq.length === 1 && /ui\.js\?v=[0-9a-f]{10}/.test(uiReq[0]) && authReq.length === 1 && /auth\.js\?v=[0-9a-f]{10}/.test(authReq[0]), hits.join());
  ok(`${name}: ни один модуль не взят по старому адресу без версии`, !hits.some((h) => /\.js$/.test(h)), hits.join());
  ok(`${name}: новый CSS применён`, await pg.evaluate(() => { const e = document.createElement('span'); e.className = 'toast toast-error'; document.body.append(e); const v = getComputedStyle(e).display === 'flex'; e.remove(); return v; }));
}
ok('на странице автомобиля тоже: новые car.js/ui.js, без ошибок', await (async () => { const c2 = await browser.newContext({ viewport: { width: 390, height: 800 } }); const pg = await c2.newPage(); pg.on('pageerror', (e: any) => errs.push(String(e))); root = PREV; await pg.goto(base + '/car/?id=1'); root = NEW; hits.length = 0; await pg.goto(base + '/car/?id=1'); await pg.waitForTimeout(400); return hits.some((h) => /car\.js\?v=/.test(h)) && hits.some((h) => /ui\.js\?v=/.test(h)) && !hits.some((h) => /\.js$/.test(h)); })(), hits.join());
ok('ошибок JS нет', errs.length === 0, errs.join());
await browser.close(); srv.close(); console.log(`итого: ok=${pass} fail=${fail}`); process.exit(fail ? 1 : 0);
