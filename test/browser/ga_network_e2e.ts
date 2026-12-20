// Сетевая проверка GA4 «как в бою»: РЕАЛЬНЫЙ nginx (боевой конфиг репозитория, адаптированный только по портам, сертификату и корню) → РЕАЛЬНЫЙ Fastify,
// заголовки/методы/тела запросов не подменяются (статические файлы и /car/ отдаёт nginx/Fastify, а не тест). Настоящий gtag.js грузится с googletagmanager.com
// (нужен выход в сеть), а запросы сбора на google-analytics.com перехватываются и отвечают 204 — в боевое ресурс GA ничего не уходит.
// Проверяет: CSP карточки не блокирует Google tag; один page_view; фиксированный заголовок страницы; нет item_name/свободного текста/телефонов/токенов;
// отказ → нет запросов; повторное согласие в том же документе и в другой вкладке → сбор возобновляется (gcs=G101), без нового page_view.
// Без nginx или без сети — пропуск с кодом 0 и пометкой SKIP.
// Запуск:  PLAYWRIGHT_CORE=/путь/playwright-core CHROME=/usr/bin/google-chrome NODE_ENV=test npx tsx test/browser/ga_network_e2e.ts
import '../env.js';
import http from 'node:http';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool, q } from '../../src/db.js';
import { buildServer } from '../../src/api/server.js';
import { createCarListing, upsertTelegramUser } from '../../src/services/listings.js';
import { approveListing } from '../../src/services/moderation.js';
import { car, makeAdmin, resetDb } from '../helpers.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
let pass = 0, fail = 0;
const ok = (name: string, cond: boolean, extra = '') => { cond ? pass++ : fail++; console.log(`  [${cond ? 'ok' : 'FAIL'}] ${name}${cond ? '' : ' ' + extra}`); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const FLUSH = 10000;   // gtag отправляет события пачкой с задержкой (≈5–9 с после page_view) — ждём её, иначе событие «не видно»
const freePort = () => new Promise<number>((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => res(p)); }); });
const NGINX = spawnSync('sh', ['-c', 'command -v nginx']).stdout.toString().trim();

async function main() {
  if (!NGINX) { console.log('SKIP: nginx не установлен'); process.exit(0); }
  const proxyEnv = process.env.HTTPS_PROXY || process.env.https_proxy;
  // доступность googletagmanager (через прокси песочницы)
  const reach = spawnSync('sh', ['-c', 'curl -s -m 15 -o /dev/null -w "%{http_code}" "https://www.googletagmanager.com/gtag/js?id=G-CHHDME8CWG"']).stdout.toString();
  if (reach !== '200') { console.log(`SKIP: googletagmanager.com недоступен (HTTP ${reach})`); process.exit(0); }

  await resetDb();
  const admin = await makeAdmin();
  const owner = await upsertTelegramUser({ id: 960101, username: 'own_seo' });
  const mk = async (over: any) => { const id = await createCarListing(owner.id, car({ ...over })); await approveListing(id, admin.user.id); return id; };
  const act = await mk({ model: 'camry', description: 'Чистая Toyota Camry для такси.', contactPhone: '+77019990011' });
  await q(`INSERT INTO photos (listing_id, tg_file_id, position) VALUES ($1,'F',0)`, [act]);
  const api = buildServer(); await api.listen({ port: 0, host: '127.0.0.1' });
  const apiPort = (api.server.address() as any).port;

  // «Переключатель» между nginx и приложением: app — как есть; 503/504 — приложение отвечает ошибкой; down — соединение сбрасывается.
  let mode: 'app' | '503' | '504' | 'down' = 'app';
  const sw = http.createServer((req, res) => {
    if (mode === 'down') return req.socket.destroy();
    if (mode === '503' || mode === '504') { res.writeHead(Number(mode), { 'content-type': 'text/plain' }); return res.end('upstream ' + mode); }
    const pr = http.request({ host: '127.0.0.1', port: apiPort, path: req.url, method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode!, r.headers); r.pipe(res); });
    pr.on('error', () => { res.writeHead(502); res.end(); }); req.pipe(pr);
  });
  await new Promise<void>((r) => sw.listen(0, '127.0.0.1', r)); const swPort = (sw.address() as any).port;

  // nginx: боевой конфиг репозитория, меняются только порты/сертификат/корень/апстрим
  const tmp = mkdtempSync(path.join(tmpdir(), 'ga-net-'));
  for (const d of ['c', 'p', 'f', 'u', 's', 'cache', 'logs']) mkdirSync(path.join(tmp, d));
  spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(tmp, 'k.pem'), '-out', path.join(tmp, 'c.pem'), '-days', '2', '-subj', '/CN=taxirent.kz', '-addext', 'subjectAltName=DNS:taxirent.kz,DNS:www.taxirent.kz'], { stdio: 'ignore' });
  const httpsPort = await freePort(), httpPort = await freePort();
  let site = readFileSync(path.join(ROOT, 'deploy/work/nginx/taxirent.kz.conf'), 'utf8')
    .replace(/listen 80;/, `listen 127.0.0.1:${httpPort};`).replace(/listen \[::\]:80;/, '').replace(/listen 443 ssl;/, `listen 127.0.0.1:${httpsPort} ssl;`).replace(/listen \[::\]:443 ssl;/, '')
    .replace(/ssl_certificate\s+\S+;/, `ssl_certificate ${tmp}/c.pem;`).replace(/ssl_certificate_key\s+\S+;/, `ssl_certificate_key ${tmp}/k.pem;`)
    .replace(/root \/var\/www\/taxirent\/current;/, `root ${ROOT}/site;`).split('http://127.0.0.1:3200').join(`http://127.0.0.1:${swPort}`);
  const cacheConf = readFileSync(path.join(ROOT, 'deploy/work/nginx/taxirent-cache.conf'), 'utf8').replace(/\/var\/cache\/nginx[^\s;]*/g, `${tmp}/cache`);
  writeFileSync(path.join(tmp, 'site.conf'), site); writeFileSync(path.join(tmp, 'cache.conf'), cacheConf);
  writeFileSync(path.join(tmp, 'main.conf'), `daemon off; pid ${tmp}/n.pid; error_log ${tmp}/logs/e.log;\nevents {}\nhttp { include /etc/nginx/mime.types; access_log off; port_in_redirect off; client_body_temp_path ${tmp}/c; proxy_temp_path ${tmp}/p; fastcgi_temp_path ${tmp}/f; uwsgi_temp_path ${tmp}/u; scgi_temp_path ${tmp}/s;\n include ${tmp}/cache.conf; include ${tmp}/site.conf; }\n`);
  const t = spawnSync(NGINX, ['-t', '-c', path.join(tmp, 'main.conf')]); if (t.status !== 0) { console.error(t.stderr.toString()); throw new Error('nginx -t'); }
  const ng = spawn(NGINX, ['-c', path.join(tmp, 'main.conf')], { stdio: 'ignore' });
  await sleep(800);

  const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', headless: true,
    args: ['--no-sandbox', `--host-resolver-rules=MAP taxirent.kz 127.0.0.1:${httpsPort}`, '--ignore-certificate-errors'],
    ...(proxyEnv ? { proxy: { server: proxyEnv, bypass: 'taxirent.kz,127.0.0.1,localhost' } } : {}) });
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
  await ctx.addInitScript("Object.defineProperty(Navigator.prototype,'webdriver',{get:function(){return false}});window.__csp=[];document.addEventListener('securitypolicyviolation',function(e){window.__csp.push(e.violatedDirective+' '+e.blockedURI)});");
  const ext: { phase: string; url: string }[] = []; let phase = 'A';
  const collects: { phase: string; q: URLSearchParams; tab: number }[] = [];
  await ctx.route((u: URL) => !['taxirent.kz', '127.0.0.1', 'localhost'].includes(u.hostname), async (r: any) => {
    const u = new URL(r.request().url());
    ext.push({ phase, url: u.origin + u.pathname });
    if (/\/collect$/.test(u.pathname) || /google-analytics\.com|analytics\.google\.com|doubleclick/.test(u.hostname)) {
      const post = r.request().postData() || ''; const lines = post.split('\n').filter(Boolean);
      const tab = ctx.pages().findIndex((p: any) => p.url() === r.request().frame().page().url());
      if (!lines.length) collects.push({ phase, q: u.searchParams, tab }); else for (const ln of lines) { const m = new URLSearchParams(u.searchParams); for (const [k, v] of new URLSearchParams(ln)) m.set(k, v); collects.push({ phase, q: m, tab }); }
      return r.fulfill({ status: 204, body: '' });
    }
    if (u.hostname === 'www.googletagmanager.com') return r.continue();
    return r.abort();
  });
  const L = (...a: any[]) => console.log(...a);
  const cookies = async () => (await ctx.cookies()).map((c: any) => c.name).filter((n: string) => /^_ga/.test(n));
  const evs = (ph: string) => collects.filter((c) => c.phase === ph).map((c) => c.q.get('en'));
  const csp = async (p: any) => (await p.evaluate('window.__csp')) as string[];
  const waRoute = (p: any) => p.route(/\/\/(wa\.me|api\.whatsapp\.com)\//, (r: any) => r.fulfill({ status: 204, body: '' }))  /* 204 на навигацию: вкладка остаётся на карточке, чтобы пачка событий GA успела уйти */;
  const page = await ctx.newPage(); await waRoute(page);

  L('== A: до согласия');
  await page.goto('https://taxirent.kz/'); await sleep(2000);
  ok('A: баннер виден (страница отдана реальным nginx)', await page.isVisible('#cc-banner'));
  await page.goto('https://taxirent.kz/cars/'); await sleep(1200);
  ok('A: до согласия нет запросов к Google и cookie _ga', ext.length === 0 && (await cookies()).length === 0, JSON.stringify(ext));

  L('== B: согласие');
  phase = 'B'; await page.goto('https://taxirent.kz/'); await sleep(600);
  await page.click('#cc-banner button:has-text("Принять")'); await sleep(4000);
  ok('B: gtag.js загружен, ровно один page_view', ext.some((e) => e.phase === 'B' && /googletagmanager\.com\/gtag\/js/.test(e.url)) && evs('B').filter((e) => e === 'page_view').length === 1, evs('B').join(','));

  L('== C: карточка через nginx → Fastify (реальные заголовки)');
  phase = 'C'; const resp = await page.goto(`https://taxirent.kz/car/?id=${act}&utm_source=x&phone=87001234567&token=SECRET123`); await sleep(FLUSH);
  const hdr = resp.headers(); const cspH = String(hdr['content-security-policy'] || '');
  ok('C: карточку отдал Fastify (canonical на месте), статус 200', resp.status() === 200 && /rel="canonical"/.test(await page.content()));
  ok('C: заголовок CSP карточки — узкий политика GA, без unsafe-eval/рекламы', /script-src 'self' https:\/\/www\.googletagmanager\.com/.test(cspH) && /connect-src [^;]*google-analytics\.com/.test(cspH) && !/unsafe-eval|doubleclick|googleadservices/.test(cspH), cspH);
  ok('C: нарушений CSP в консоли страницы нет', (await csp(page)).length === 0, (await csp(page)).join(' | '));
  ok('C: gtag.js на карточке загружен и отправил запросы сбора', ext.some((e) => e.phase === 'C' && /gtag\/js/.test(e.url)) && evs('C').length > 0, evs('C').join(','));
  ok('C: ровно один page_view и один view_item', evs('C').filter((e) => e === 'page_view').length === 1 && evs('C').filter((e) => e === 'view_item').length === 1, evs('C').join(','));
  const wa = page.locator('button:has-text("WhatsApp"), a:has-text("WhatsApp")').first(); if (await wa.count()) { await wa.click().catch(() => {}); await sleep(FLUSH); }
  ok('C: contact_click один раз', evs('C').filter((e) => e === 'contact_click').length === 1, evs('C').join(','));
  const cEv = collects.filter((c) => c.phase === 'C');
  ok('C: view_item — только item_id (нет item_name/названия)', cEv.filter((c) => c.q.get('en') === 'view_item').every((c) => c.q.get('ep.item_id') === String(act) && ![...c.q.keys()].some((k) => /item_name|^ep\.item_name|^pr1/i.test(k))), JSON.stringify(cEv.filter((c) => c.q.get('en') === 'view_item').map((c) => c.q.toString())));
  ok('C: dt — фиксированный «Карточка автомобиля» (в <title> марка/модель объявления)', cEv.every((c) => !c.q.get('dt') || c.q.get('dt') === 'Карточка автомобиля'), [...new Set(cEv.map((c) => c.q.get('dt')))].join('|'));

  L('== D: каталог — свободный текст не уходит');
  phase = 'D1'; await page.goto('https://taxirent.kz/cars/?make=' + encodeURIComponent('Иван Иванов +7 701 111 22 33') + '&model=' + encodeURIComponent('tok_ABC123SECRET') + '&city=' + encodeURIComponent('Мой город') + '&token=SECRET123&email=a@b.kz'); await sleep(FLUSH);
  ok('D1: page_view один; событие search без search_term и city', evs('D1').filter((e) => e === 'page_view').length === 1 && collects.filter((c) => c.phase === 'D1' && c.q.get('en') === 'search').every((c) => !c.q.get('ep.search_term') && !c.q.get('ep.city')), JSON.stringify(collects.filter((c) => c.phase === 'D1').map((c) => c.q.toString())));
  phase = 'D2'; await page.goto('https://taxirent.kz/cars/?make=Toyota&model=Camry&city=almaty'); await sleep(FLUSH);
  const s2 = collects.filter((c) => c.phase === 'D2' && c.q.get('en') === 'search');
  ok('D2: подтверждённые справочником марка/модель и город уходят (Toyota Camry, almaty)', s2.length === 1 && s2[0].q.get('ep.search_term') === 'Toyota Camry' && s2[0].q.get('ep.city') === 'almaty', JSON.stringify(s2.map((c) => c.q.toString())));
  const all = collects.filter((c) => /^[BCD]/.test(c.phase)); const dump = all.map((c) => c.q.toString()).join('\n') + decodeURIComponent(all.map((c) => c.q.toString()).join('\n'));
  ok('нет token/email/телефонов/utm/свободного текста в запросах', !/SECRET123|a%40b|a@b\.kz|87001234567|7019990011|utm_source|Иван|701 111|tok_ABC|Мой город/i.test(dump), '');
  ok('dl без query (кроме ?id=); referrer пуст; gcs=G101 (реклама отказана)', all.every((c) => { const d = c.q.get('dl') || ''; return (!d.includes('?') || /\/car\/\?id=\d+$/.test(d)) && !c.q.get('dr') && c.q.get('gcs') === 'G101'; }), all.map((c) => c.q.get('dl') + ' ' + c.q.get('gcs')).join(' | '));
  const known = new Set(['Главная', 'Каталог автомобилей', 'Карточка автомобиля', 'Размещение объявления', 'Личный кабинет', 'Политика конфиденциальности', 'Условия использования', 'Удаление аккаунта', 'TaxiRent']);
  ok('dt всех запросов — из фиксированного списка заголовков', all.every((c) => !c.q.get('dt') || known.has(c.q.get('dt')!)), [...new Set(all.map((c) => c.q.get('dt')))].join('|'));
  const hosts = [...new Set(ext.map((e) => new URL(e.url).hostname))]; L('   внешние хосты:', hosts.join(', '));
  ok('нет рекламных хостов', !hosts.some((h) => /doubleclick|googleadservices|googlesyndication|facebook|yandex/.test(h)), hosts.join(','));

  L('== E: отказ → повторное согласие в ТОМ ЖЕ документе (карточка)');
  phase = 'E0'; await page.goto(`https://taxirent.kz/car/?id=${act}`); await sleep(FLUSH);
  const n0 = evs('E0').filter((e) => e === 'page_view').length;
  const click = async () => { const b = page.locator('button:has-text("WhatsApp")').first(); if (await b.count()) { await b.click().catch(() => {}); await sleep(FLUSH); } };
  phase = 'E1'; await page.click('[data-cookie-settings]'); await sleep(500); await page.click('#cc-banner button:has-text("Отклонить")'); await sleep(800); await click();
  ok('E1: после отказа запросов сбора нет, cookie _ga удалены', collects.filter((c) => c.phase === 'E1').length === 0 && (await cookies()).length === 0, evs('E1').join(','));
  phase = 'E2'; await page.click('[data-cookie-settings]'); await sleep(500); await page.click('#cc-banner button:has-text("Принять")'); await sleep(1500); await click();
  const e2 = collects.filter((c) => c.phase === 'E2');
  ok('E2: после повторного согласия contact_click доходит с gcs=G101', e2.some((c) => c.q.get('en') === 'contact_click' && c.q.get('gcs') === 'G101'), JSON.stringify(e2.map((c) => [c.q.get('en'), c.q.get('gcs')])));
  ok('E2: тег не подключался второй раз, page_view не повторён', evs('E2').filter((e) => e === 'page_view').length === 0 && ext.filter((e) => e.phase === 'E2' && /gtag\/js/.test(e.url)).length === 0, evs('E2').join(','));
  phase = 'E3'; await page.click('[data-cookie-settings]'); await sleep(500); await page.click('#cc-banner button:has-text("Отклонить")'); await sleep(800); await click();
  ok('E3: повторный отказ — снова тишина', collects.filter((c) => c.phase === 'E3').length === 0 && n0 === 1, evs('E3').join(','));

  L('== F: две вкладки');
  phase = 'F0'; await page.click('[data-cookie-settings]'); await sleep(500); await page.click('#cc-banner button:has-text("Принять")'); await sleep(2500);
  const tab2 = await ctx.newPage(); phase = 'F1'; await tab2.goto('https://taxirent.kz/privacy/'); await sleep(3000);
  const pv1 = collects.filter((c) => c.phase === 'F1' && c.q.get('en') === 'page_view').length; phase = 'F2';
  await tab2.locator('#analytics-settings button:has-text("Отключить")').click(); await sleep(1500); await click();
  ok('F2: отзыв во второй вкладке останавливает сбор в первой без перезагрузки', collects.filter((c) => c.phase === 'F2').length === 0 && (await cookies()).length === 0, evs('F2').join(','));
  phase = 'F3'; await tab2.locator('#analytics-settings button:has-text("Разрешить")').click(); await sleep(2000); await click();
  const f3 = collects.filter((c) => c.phase === 'F3' && c.tab === ctx.pages().indexOf(page));
  ok('F3: повторное согласие во второй вкладке возобновляет сбор в первой (contact_click, gcs=G101), без нового page_view', f3.some((c) => c.q.get('en') === 'contact_click' && c.q.get('gcs') === 'G101') && !f3.some((c) => c.q.get('en') === 'page_view'), JSON.stringify(collects.filter((c) => c.phase === 'F3').map((c) => [c.q.get('en'), c.q.get('gcs'), c.tab])) + ' pv1=' + pv1);
  ok('нарушений CSP ни в одной вкладке', (await csp(page)).length === 0 && (await csp(tab2)).length === 0, '');

  L('== G: итоговый отзыв и перезагрузка');
  phase = 'G'; await tab2.locator('#analytics-settings button:has-text("Отключить")').click(); await sleep(800);
  await page.goto('https://taxirent.kz/cars/'); await sleep(2500); await page.goto(`https://taxirent.kz/car/?id=${act}`); await sleep(2500);
  ok('G: после отзыва запросов к Google нет', ext.filter((e) => e.phase === 'G').length === 0 && (await cookies()).length === 0, JSON.stringify(ext.filter((e) => e.phase === 'G')));

  L('== H: альтернативные адреса и сбой приложения через реальный nginx (INDEX как в репозитории)');
  // Запросы — из самой страницы (fetch) через тот же nginx: APIRequestContext ходил бы мимо host-resolver-rules, т.е. на настоящий сайт.
  await page.goto('https://taxirent.kz/privacy/'); await sleep(500);
  const raw = async (p: string) => page.evaluate(async (pp: string) => { let m: Response; try { m = await fetch(pp, { redirect: 'manual', cache: 'no-store' }); } catch (e) { return { s: -1, h: { err: String(e) } as any, b: '' }; } if (m.type === 'opaqueredirect') { const f = await fetch(pp, { cache: 'no-store' }); return { s: 301, h: { location: new URL(f.url).pathname + new URL(f.url).search } as any, b: '' }; } const h: any = {}; m.headers.forEach((v, k) => { h[k] = v; }); return { s: m.status, h, b: await m.text() }; }, p);
  const alt = await raw('/car/index.html?id=999'); ok('H1: /car/index.html?id=999 → 301 на /car/?id=999 (не 200 с пустой заготовкой)', alt.s === 301 && /\/car\/\?id=999$/.test(alt.h['location'] || ''), `${alt.s} ${alt.h['location']}`);
  const alt2 = await raw('/car/index.html'); ok('H2: /car/index.html без id → 301 на /car/', alt2.s === 301 && /\/car\/$/.test(alt2.h['location'] || ''), `${alt2.s} ${alt2.h['location']}`);
  const nf = await raw('/car/?id=999999'); ok('H3: несуществующий id → настоящий 404 от приложения (не перехвачен) + noindex', nf.s === 404 && /noindex/.test(nf.h['x-robots-tag'] || '') && !/Retry-After/i.test(JSON.stringify(nf.h)), `${nf.s} ${nf.h['x-robots-tag']}`);
  const bad = await raw('/car/?id=abc'); ok('H4: id=abc → 404 noindex', bad.s === 404 && /noindex/.test(bad.h['x-robots-tag'] || ''), `${bad.s}`);
  const live = await raw(`/car/?id=${act}`); ok('H5: живая карточка 200, canonical на карточку', live.s === 200 && new RegExp(`rel="canonical" href="https://[^"]+/car/\\?id=${act}"`).test(live.b), `${live.s}`);
  await q(`UPDATE listings SET status='rented' WHERE id=$1`, [act]); const rn = await raw(`/car/?id=${act}`); ok('H6: rented → 200 noindex', rn.s === 200 && /noindex/.test(rn.b + (rn.h['x-robots-tag'] || '')), `${rn.s}`);
  await q(`UPDATE listings SET status='paused' WHERE id=$1`, [act]); const ps = await raw(`/car/?id=${act}`); ok('H6: paused → 200 noindex (публичный статус, как rented)', ps.s === 200 && /noindex/.test(ps.b + (ps.h['x-robots-tag'] || '')), `${ps.s}`);
  for (const st of ['blocked', 'draft']) { await q(`UPDATE listings SET status=$2 WHERE id=$1`, [act, st]).catch(() => {}); const r = await raw(`/car/?id=${act}`); ok(`H7: статус ${st} → 404`, r.s === 404, `${r.s}`); }
  await q(`UPDATE listings SET status='active' WHERE id=$1`, [act]);
  for (const m of ['503', '504', 'down'] as const) { mode = m; const r = await raw(`/car/?id=${act}`);
    ok(`H8: приложение → ${m}: клиент получает 503 + Retry-After 120 + noindex (не 200/502/504)`, r.s === 503 && r.h['retry-after'] === '120' && /noindex/.test(r.h['x-robots-tag'] || ''), `${r.s} ${r.h['retry-after']} ${r.h['x-robots-tag']}`); }
  mode = 'app'; const back = await raw(`/car/?id=${act}`); ok('H9: приложение вернулось → снова 200', back.s === 200, `${back.s}`);

  L(`\nИтого: ok=${pass} fail=${fail}`);
  await browser.close(); ng.kill('SIGTERM'); await api.close(); sw.close(); await pool.end(); rmSync(tmp, { recursive: true, force: true }); process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
