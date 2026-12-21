// Версия URL style.css в HTML должна совпадать с хэшем файла: иначе браузеры (assets кэшируются на 1 час) показывают новую вёрстку со старым CSS.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const site = (p: string) => new URL('../site/' + p, import.meta.url);
const hash = createHash('sha256').update(readFileSync(site('assets/css/style.css'))).digest('hex').slice(0, 10);

for (const page of ['index.html', 'cars/index.html', 'car/index.html', 'account/index.html', 'place/index.html', 'privacy/index.html', 'terms/index.html', 'delete-account/index.html', 'calculator/index.html', 'calculator/driver/index.html', 'calculator/owner/index.html']) {
  test(`${page}: style.css подключён с версией по хэшу файла (${hash})`, () => {
    const html = readFileSync(site(page), 'utf8');
    const links = [...html.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="([^"]*style\.css[^"]*)"/g)].map((m) => m[1]);
    assert.deepEqual(links, [`/assets/css/style.css?v=${hash}`], 'после любой правки style.css обновите ?v= во всех четырёх страницах (sha256 файла, первые 10 символов)');
  });
}

// Версии JS: хэш модуля учитывает хэши всех его импортов (общие ui.js/auth.js), HTML и импорты обязаны совпадать с вычисленными.
// После любой правки статики выполните: node scripts/asset-versions.mjs
// @ts-ignore — .mjs без типов
import { expected, computeVersions } from '../scripts/asset-versions.mjs';
import { readdirSync } from 'node:fs';

test('версии статики актуальны: HTML, импорты модулей и CSS совпадают с хэшами файлов (node scripts/asset-versions.mjs)', () => {
  for (const [p, text] of Object.entries(expected() as Record<string, string>)) {
    assert.equal(readFileSync(site(p), 'utf8'), text, `${p}: устаревшая версия — запустите node scripts/asset-versions.mjs`);
  }
});

test('изменение общего модуля меняет версию всех зависящих модулей и страниц (кэш прошлого релиза не смешивается с новым)', () => {
  const v = computeVersions().js as Record<string, string>;
  assert.ok(v['ui.js'] && v['cabinet.js'] && v['car.js'] && v['level.js']);
  const html = readFileSync(site('account/index.html'), 'utf8');
  assert.ok(html.includes(`/assets/js/cabinet.js?v=${v['cabinet.js']}`) && html.includes(`/assets/js/auth.js?v=${v['auth.js']}`));
});

test('все относительные импорты в модулях версионированы; account.js не подключён', () => {
  for (const f of readdirSync(site('assets/js')).filter((x) => x.endsWith('.js') && x !== 'account.js')) {
    const src = readFileSync(site('assets/js/' + f), 'utf8');
    for (const m of src.matchAll(/from\s+'(\.\/[^']+)'/g)) assert.match(m[1], /^\.\/[\w-]+\.js\?v=[0-9a-f]{10}$/, `${f}: ${m[1]}`);
  }
  for (const page of PAGES_LIST) assert.ok(!readFileSync(site(page), 'utf8').includes('account.js'));
});
const PAGES_LIST = ['index.html', 'cars/index.html', 'car/index.html', 'account/index.html', 'place/index.html', 'privacy/index.html', 'terms/index.html', 'delete-account/index.html', 'calculator/index.html', 'calculator/driver/index.html', 'calculator/owner/index.html'];
