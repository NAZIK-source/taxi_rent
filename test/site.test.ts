import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import net from 'node:net';

/** Статические проверки сайта (site/): файлы, ссылки на ресурсы, синтаксис JS, отсутствие зашитых данных, безопасность dev-сервера. */
const SITE = join(process.cwd(), 'site');
const walk = (d: string): string[] => readdirSync(d).flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : [p]; });
const files = walk(SITE);
const html = files.filter((f) => f.endsWith('.html'));
const js = files.filter((f) => f.endsWith('.js'));

test('site: обязательные страницы и ресурсы на месте', () => {
  for (const f of ['index.html', 'cars/index.html', 'car/index.html', 'assets/css/style.css', 'assets/js/api.js', 'assets/js/ui.js']) assert.ok(existsSync(join(SITE, f)), f);
});

test('site: локальные ссылки и скрипты в HTML указывают на существующие файлы', () => {
  for (const f of html) {
    const src = readFileSync(f, 'utf8');
    for (const m of src.matchAll(/(?:href|src)="(\/[^"#?]*)/g)) {
      const p = m[1];
      if (p.startsWith('/api/')) continue;
      const target = p.endsWith('/') ? join(SITE, p, 'index.html') : join(SITE, p);
      assert.ok(existsSync(target), `${relative(SITE, f)} → ${p}`);
    }
    assert.match(src, /<meta name="viewport"/, `${f}: viewport`);
    assert.match(src, /<html lang="ru">/);
  }
});

test('site: все JS-модули синтаксически корректны', () => {
  for (const f of js) {
    const r = spawnSync(process.execPath, ['--input-type=module', '--check'], { input: readFileSync(f) });
    assert.equal(r.status, 0, `${relative(SITE, f)}: ${r.stderr}`);
  }
});

test('site: нет зашитых объявлений и цен — данные только из API', () => {
  for (const f of [...html, ...js]) {
    const src = readFileSync(f, 'utf8');
    assert.doesNotMatch(src, /\d[\d ]{2,}\s?₸/, `${relative(SITE, f)}: цена в коде`);
    assert.doesNotMatch(src, /lorem ipsum|отзыв(ы)? клиентов|★{3,}/i, `${relative(SITE, f)}: фиктивный контент`);
  }
});

test('site: данные из API вставляются как текст (нет innerHTML/insertAdjacentHTML/eval)', () => {
  for (const f of js) assert.doesNotMatch(readFileSync(f, 'utf8'), /innerHTML|insertAdjacentHTML|outerHTML|document\.write|\beval\(|new Function/, relative(SITE, f));
});

test('site-dev: отдаёт страницы, не выходит за site/, при недоступном API отвечает 502', async () => {
  const port = await new Promise<number>((res) => { const l = net.createServer(); l.listen(0, '127.0.0.1', () => { const p = (l.address() as net.AddressInfo).port; l.close(() => res(p)); }); });
  const srv = spawn(process.execPath, ['scripts/site-dev.mjs'], { env: { ...process.env, SITE_PORT: String(port), API_URL: 'http://127.0.0.1:9' }, stdio: 'ignore' });
  try {
    const base = `http://127.0.0.1:${port}`;
    let up = false;
    for (let i = 0; i < 150 && !up; i++) { try { await fetch(base + '/'); up = true; } catch { await new Promise((r) => setTimeout(r, 100)); } }
    assert.ok(up, 'dev-сервер не поднялся за 15 с');
    assert.equal((await fetch(base + '/')).status, 200);
    assert.equal((await fetch(base + '/cars/')).status, 200);
    assert.equal((await fetch(base + '/cars', { redirect: 'manual' })).status, 301);
    assert.equal((await fetch(base + '/nope')).status, 404);
    assert.ok([400, 403, 404].includes((await fetch(base + '/%2e%2e/package.json')).status), 'выход за корень закрыт');
    const raw = await new Promise<string>((res) => { const s = net.connect(port, '127.0.0.1', () => s.write('GET /../package.json HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')); let d = ''; s.on('data', (c: Buffer) => (d += c)); s.on('close', () => res(d)); });
    assert.doesNotMatch(raw, /"name"\s*:/, 'package.json не отдаётся');
    assert.equal((await fetch(base + '/api/meta')).status, 502);
    assert.equal((await fetch(base + '/', { method: 'POST' })).status, 405);
  } finally { srv.kill(); }
});

test('site: hero-фото подключено, файлы существуют и укладываются в бюджет', () => {
  const cfg = readFileSync(join(SITE, 'assets/js/config.js'), 'utf8');
  for (const name of ['HERO_IMAGE', 'HERO_IMAGE_SM']) {
    const m = cfg.match(new RegExp(`export const ${name} = '([^']+)'`));
    assert.ok(m, `${name} задан`);
    const f = join(SITE, m![1]);
    assert.ok(existsSync(f), m![1]);
    assert.ok(statSync(f).size <= 350 * 1024, `${m![1]} ≤ 350 КБ`);
  }
});

test('навигация: «Разместить авто» в шапке и мобильном меню ведёт на /place/; явные ссылки на бота сохранены', () => {
  for (const f of ['', 'cars/', 'car/', 'account/', 'place/']) {
    const html = readFileSync(join('site', f, 'index.html'), 'utf8');
    assert.equal((html.match(/<a class="btn btn-y btn-sm hdr-cta" href="\/place\/">Разместить авто<\/a>/g) ?? []).length, 1, `${f}: кнопка в шапке`);
    assert.equal((html.match(/<a class="btn btn-y" href="\/place\/">Разместить авто<\/a>/g) ?? []).length, 1, `${f}: кнопка в мобильном меню`);
    assert.ok(!/>Разместить авто<\/a>/.test(html.replace(/<a class="btn btn-y(?: btn-sm hdr-cta)?" href="\/place\/">Разместить авто<\/a>/g, '')), `${f}: других кнопок на бота под этим текстом нет`);
    assert.match(html, /data-bot-href="https:\/\/t\.me\/TaxiRent_kz_bot"[^>]*>Telegram-бот<\/a>/, `${f}: ссылка на бота в подвале осталась`);
  }
  assert.match(readFileSync('site/assets/js/cabinet.js', 'utf8'), /'Редактировать объявление'/);
});
