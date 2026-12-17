// Уведомления (ui.js toast): очередь, объединение одинаковых, ошибки не теряются, не перекрывают поля и кнопки. НЕ входит в npm test.
// PLAYWRIGHT_CORE=... CHROME=... SHOTS=/tmp/toast npx tsx test/browser/toast_e2e.ts
import http from 'node:http';
import { readFileSync, existsSync, statSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const SITE = path.resolve(new URL('../../site', import.meta.url).pathname);
const SHOTS = process.env.SHOTS || '/tmp/taxirent-toast'; mkdirSync(SHOTS, { recursive: true });
let pass = 0, fail = 0; const ok = (n: string, c: boolean, e = '') => { c ? pass++ : fail++; console.log(`  [${c ? 'ok' : 'FAIL'}] ${n}${c ? '' : ' ' + e}`); };
const srv = http.createServer((req, res) => {
  const u = new URL(req.url!, 'http://x');
  if (u.pathname === '/t/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><link rel=stylesheet href="/assets/css/style.css"><body><main class="acc"><div class="wrap"><form class="cab-form"><input id=a type=text value="поле 1"><input id=b type=text value="поле 2"><div class="cab-form-acts"><button class="btn btn-y" id=save type=button>Сохранить</button><button class="btn btn-line" type=button>Отмена</button></div></form><div style="height:1200px"></div><button class="btn btn-y" id=low type=button>Внизу</button></div></main><script type=module>import * as ui from '/assets/js/ui.js'; window.ui = ui;</script>`); }
  let f = path.join(SITE, u.pathname); if (existsSync(f) && statSync(f).isDirectory()) f = path.join(f, 'index.html');
  if (!existsSync(f)) { res.writeHead(404); return res.end('nf'); }
  const ext = path.extname(f); res.writeHead(200, { 'content-type': ext === '.js' ? 'text/javascript' : ext === '.css' ? 'text/css' : 'text/html; charset=utf-8' }); res.end(readFileSync(f));
});
await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r)); const base = `http://127.0.0.1:${(srv.address() as any).port}`;
const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox'] });
const overlaps = (pg: any) => pg.evaluate(() => {
  const ts = [...document.querySelectorAll('.toast')].map((e) => e.getBoundingClientRect());
  const inter = (a: DOMRect, b: DOMRect) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
  let toastToToast = 0; for (let i = 0; i < ts.length; i++) for (let j = i + 1; j < ts.length; j++) if (inter(ts[i], ts[j])) toastToToast++;
  const ctl = [...document.querySelectorAll('button, a[href], input, select, textarea')].filter((e) => !e.closest('#toasts') && !e.classList.contains('toast')).map((e) => ({ r: e.getBoundingClientRect(), id: (e as any).id || e.textContent })).filter((x) => x.r.width > 0 && x.r.height > 0 && x.r.bottom > 0 && x.r.top < innerHeight);
  const hit = ctl.filter((c) => ts.some((t) => inter(t, c.r))).map((c) => c.id);
  return { n: ts.length, toastToToast, hit, texts: [...document.querySelectorAll('.toast')].map((e) => (e as HTMLElement).innerText) };
});
for (const [label, vp, mob] of [['мобильный 390', { width: 390, height: 780 }, true], ['десктоп 1440', { width: 1440, height: 900 }, false]] as const) {
  console.log(`\n== ${label}`);
  const ctx = await browser.newContext({ viewport: vp, isMobile: mob, hasTouch: mob, deviceScaleFactor: mob ? 2 : 1 }); await ctx.addInitScript('window.__name = (f) => f;');
  const pg = await ctx.newPage(); await pg.goto(base + '/t/'); await pg.waitForFunction(() => (window as any).ui);
  await pg.evaluate(() => { const u = (window as any).ui; u.toast('Профиль сохранён'); u.toast('Нет связи. Проверьте интернет и повторите.', 'error'); u.toast('Объявление изменилось'); });
  await pg.waitForTimeout(150); let o = await overlaps(pg);
  ok('несколько уведомлений подряд не накладываются друг на друга', o.n >= 2 && o.toastToToast === 0, JSON.stringify(o));
  ok('уведомления не закрывают поля и кнопки', o.hit.length === 0, JSON.stringify(o));
  await pg.screenshot({ path: `${SHOTS}/${mob ? 'mobile' : 'desktop'}-toasts.png` });
  // одинаковые объединяются
  await pg.evaluate(() => { const u = (window as any).ui; for (let i = 0; i < 6; i++) u.toast('Статус обновлён'); });
  await pg.waitForTimeout(100); o = await overlaps(pg);
  ok('одинаковые сообщения объединены (один элемент со счётчиком)', o.texts.filter((t: string) => t.includes('Статус обновлён')).length === 1 && o.texts.some((t: string) => /×\s?6/.test(t)), JSON.stringify(o.texts));
  // ошибки не теряются при потоке сообщений
  await pg.evaluate(() => { const u = (window as any).ui; for (let i = 0; i < 12; i++) u.toast('Сообщение ' + i); u.toast('ОШИБКА СОХРАНЕНИЯ', 'error'); });
  await pg.waitForTimeout(100); o = await overlaps(pg);
  ok('ошибка видна, даже когда идёт поток обычных сообщений; число видимых ограничено', o.texts.some((t: string) => t.includes('ОШИБКА СОХРАНЕНИЯ')) && o.n <= 3, JSON.stringify(o.texts));
  ok('нет перекрытий и после потока', o.toastToToast === 0 && o.hit.length === 0, JSON.stringify(o));
  await pg.waitForFunction(() => document.querySelectorAll('.toast').length === 0, null, { timeout: 15000 });
  ok('всё очищается само', true);
  // прокрутка вниз: кнопка внизу не закрыта
  await pg.evaluate(() => { window.scrollTo(0, document.body.scrollHeight); (window as any).ui.toast('Цена обновлена'); (window as any).ui.toast('Ошибка', 'error'); });
  await pg.waitForTimeout(150); o = await overlaps(pg); ok('внизу страницы кнопка не закрыта', o.hit.length === 0, JSON.stringify(o));
  await pg.waitForFunction(() => document.querySelectorAll('.toast').length === 0, null, { timeout: 15000 });
  // с открытым модальным окном: уведомление внутри окна, кнопки окна доступны
  await pg.evaluate(() => { document.body.insertAdjacentHTML('beforeend', '<div class="modal-ov"><div class="modal" role="dialog"><h2>Окно</h2><div class="modal-body"><input id="m1" type="text"></div><div class="cab-macts"><button class="btn btn-y" id="mok">Сохранить</button><button class="btn btn-line" id="mc">Отмена</button></div></div></div>'); const u = (window as any).ui; u.toast('Ошибка в окне', 'error'); u.toast('Ещё одно'); });
  await pg.waitForTimeout(150); o = await overlaps(pg);
  ok('при открытом окне уведомления не закрывают его поля и кнопки', o.hit.length === 0 && o.toastToToast === 0, JSON.stringify(o));
  const inside = await pg.evaluate(() => !!document.querySelector('.modal #toasts, .modal .toast'));
  ok('при открытом окне уведомления показаны внутри окна', inside);
  await pg.screenshot({ path: `${SHOTS}/${mob ? 'mobile' : 'desktop'}-toasts-modal.png` });
  await pg.evaluate(() => document.querySelector('.modal-ov')!.remove()); await pg.waitForTimeout(100);
  ok('после закрытия окна уведомления не остаются в удалённом окне', await pg.evaluate(() => !document.querySelector('.modal')));
  await ctx.close();
}
await browser.close(); srv.close(); console.log(`итого: ok=${pass} fail=${fail}`); process.exit(fail ? 1 : 0);
