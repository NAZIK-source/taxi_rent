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
root = PREV; hits.length = 0; await pg.goto(base + '/account/'); await pg.waitForSelector('.acc-empty');
ok('прежний релиз закэширован: account.js, style.css, auth.js загружены', hits.some((h) => h.includes('account.js')) && hits.some((h) => h.startsWith('/assets/css/style.css')), hits.join());
root = NEW; hits.length = 0; await pg.goto(base + '/account/'); await pg.waitForSelector('.acc-empty');
ok('новый релиз: запрошены cabinet.js?v= и style.css?v= (не из кэша)', hits.some((h) => /cabinet\.js\?v=[0-9a-f]{10}/.test(h)) && hits.some((h) => /style\.css\?v=[0-9a-f]{10}/.test(h)), hits.join());
ok('неизменившиеся auth.js/ui.js берутся из кэша без запроса', !hits.some((h) => h.includes('/auth.js') || h.includes('/ui.js')), hits.join());
ok('новый CSS применён (.cab-chip, .cab-card)', await pg.evaluate(() => { const e = document.createElement('button'); e.className = 'cab-chip'; document.body.append(e); const ok1 = getComputedStyle(e).minHeight === '44px'; e.remove(); return ok1; }));
ok('старый account.js не загружался; ошибок JS нет', !hits.some((h) => h.includes('account.js')) && errs.length === 0, errs.join());
await browser.close(); srv.close(); console.log(`итого: ok=${pass} fail=${fail}`); process.exit(fail ? 1 : 0);
