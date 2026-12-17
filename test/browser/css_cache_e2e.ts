// Проверка обновления CSS в браузере, где уже закэширован style.css ПРЕЖНЕГО релиза (assets отдаются с max-age=3600, как в nginx).
// НЕ входит в npm test. Запуск:
//   PREV=/tmp/site-prev/site OLDHTML=/tmp/site-dd/site PLAYWRIGHT_CORE=... CHROME=... NODE_ENV=test npx tsx test/browser/css_cache_e2e.ts
// PREV — сайт предыдущего релиза (1f75cd6); OLDHTML — выпуск с дефектом (HTML без версии у CSS, dd1d7ae); текущий сайт берётся из ../../site.
import http from 'node:http';
import { readFileSync, existsSync, statSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { chromium, devices } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const NEW = path.resolve(new URL('../../site', import.meta.url).pathname);
const PREV = process.env.PREV!, OLDHTML = process.env.OLDHTML!;
const SHOTS = process.env.SHOTS || '/tmp/taxirent-css-shots'; mkdirSync(SHOTS, { recursive: true });
let pass = 0, fail = 0;
const ok = (n: string, c: boolean, extra = '') => { c ? pass++ : fail++; console.log(`  [${c ? 'ok' : 'FAIL'}] ${n}${c ? '' : ' ' + extra}`); };

let root = PREV; const cssHits: string[] = [];
const srv = http.createServer((req, res) => {
  const u = new URL(req.url!, 'http://x');
  if (u.pathname.startsWith('/api/')) { res.writeHead(404, { 'content-type': 'application/json' }); return res.end('{}'); }
  if (u.pathname.endsWith('.css')) cssHits.push(req.url!);
  let f = path.join(root, u.pathname); if (existsSync(f) && statSync(f).isDirectory()) f = path.join(f, 'index.html');
  if (!existsSync(f)) { res.writeHead(404); return res.end('nf'); }
  const ext = path.extname(f);
  res.writeHead(200, { 'content-type': ext === '.js' ? 'text/javascript' : ext === '.css' ? 'text/css' : ext === '.html' ? 'text/html; charset=utf-8' : 'application/octet-stream',
    'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=3600' });     // как в nginx: /assets/ — 1 час
  res.end(readFileSync(f));
});

const PAGES = ['/', '/cars/', '/car/?id=1', '/account/'];
const measure = (pg: any) => pg.evaluate(() => {
  const ov = document.querySelector('.modal-ov') as HTMLElement | null, m = document.querySelector('.modal') as HTMLElement | null;
  if (!ov || !m) return null;
  const r = m.getBoundingClientRect(), o = ov.getBoundingClientRect(), el = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
  return { pos: getComputedStyle(ov).position, scrollY: Math.round(scrollY), inView: r.top >= 0 && r.bottom <= innerHeight + 0.5 && r.left >= 0 && r.right <= innerWidth + 0.5, topHit: !!el && !!el.closest('.modal'), covers: o.height >= innerHeight - 1 && o.width >= innerWidth - 1, modalTop: Math.round(r.top + scrollY), docH: document.documentElement.scrollHeight };
});
const chan = (pg: any) => pg.evaluate(() => {
  const c = document.querySelector('.hdr .hdr-chan') as HTMLElement | null, a = document.querySelector('#hdr-auth [data-login], #prof-btn') as HTMLElement | null;
  if (!c || !a) return null; const r = c.getBoundingClientRect(), ar = a.getBoundingClientRect();
  return { text: (c.textContent || '').trim(), vis: r.width > 0 && r.left >= 0 && r.right <= innerWidth, ownRow: r.top >= ar.bottom - 1, color: getComputedStyle(c).color, hscroll: document.documentElement.scrollWidth > innerWidth };
});

async function main() {
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r)); const base = `http://127.0.0.1:${(srv.address() as any).port}`;
  const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox'] });
  const profiles: [string, any][] = [['Android Chrome (Pixel 7, 412 px)', devices['Pixel 7']], ['мобильный 360 px', { viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2, userAgent: devices['Pixel 7'].userAgent }], ['десктоп 1440 px', { viewport: { width: 1440, height: 900 } }]];
  for (const [label, opt] of profiles) {
    console.log(`\n== ${label}`);
    const ctx = await browser.newContext(opt); await ctx.addInitScript('window.__name = (f) => f;');
    const pg = await ctx.newPage(); const mob = !!opt.isMobile;
    const open = async () => { await (mob ? pg.tap('[data-login]') : pg.click('[data-login]')); await pg.waitForSelector('.modal'); await pg.waitForTimeout(150); };
    // 1. прежний релиз: в кэше браузера остаётся style.css без ?v
    root = PREV; cssHits.length = 0; await pg.goto(base + '/'); await pg.waitForLoadState('load');
    ok('кэш прежнего релиза: style.css загружен и закэширован (max-age=3600)', cssHits.length === 1 && cssHits[0] === '/assets/css/style.css', cssHits.join());
    // 2. выпуск dd1d7ae: новый HTML и auth.js, URL CSS прежний — воспроизведение дефекта
    root = OLDHTML; cssHits.length = 0; await pg.goto(base + '/'); await pg.waitForSelector('[data-login]');
    ok('воспроизведение: браузер взял CSS из кэша, не запрашивая сервер', cssHits.length === 0, cssHits.join());
    await open(); const bug = await measure(pg);
    ok('воспроизведение: с устаревшим CSS окно НЕ поверх страницы (дефект подтверждён)', !!bug && bug.pos !== 'fixed', JSON.stringify(bug));
    await pg.screenshot({ path: `${SHOTS}/${mob ? 'mobile' : 'desktop'}-stale-css-bug.png` });
    // 3. исправление: HTML с ?v= — тот же браузер, тот же кэш
    root = NEW; cssHits.length = 0; await pg.goto(base + '/'); await pg.waitForSelector('[data-login]');
    ok('исправление: браузер запросил CSS по новому URL (?v=)', cssHits.length === 1 && /^\/assets\/css\/style\.css\?v=[0-9a-f]{10}$/.test(cssHits[0]), cssHits.join());
    for (const url of PAGES) {
      cssHits.length = 0; await pg.goto(base + url); await pg.waitForSelector('[data-login]'); await pg.waitForTimeout(150);
      const c = await chan(pg);
      ok(`${url}: «Телеграм-канал» виден, на мобильном под шапкой, цвет ссылки из нового CSS, без горизонтального скролла`, !!c && c.text === 'Телеграм-канал' && c.vis && (!mob || opt.viewport?.width >= 560 || c.ownRow || (opt.viewport ?? devices['Pixel 7'].viewport).width >= 560) && c.color === 'rgb(20, 112, 159)' && !c.hscroll, JSON.stringify(c));
      await open(); const m = await measure(pg);
      ok(`${url}: окно входа поверх страницы — fixed, закрывает экран, внутри экрана, по центру сверху, без прокрутки`, !!m && m.pos === 'fixed' && m.covers && m.inView && m.topHit && m.scrollY === 0, JSON.stringify(m));
      if (url === '/') await pg.screenshot({ path: `${SHOTS}/${mob ? (opt.viewport.width === 360 ? 'mobile360' : 'android') : 'desktop'}-fixed.png` });
      await pg.keyboard.press('Escape'); ok(`${url}: Escape закрывает окно, страница не сдвинута`, (await pg.$('.modal')) === null && (await pg.evaluate(() => Math.round(scrollY))) === 0);
    }
    await ctx.close();
  }
  await browser.close(); srv.close(); console.log(`\nИтого: ok=${pass} fail=${fail}`); process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
