// Версия URL style.css в HTML должна совпадать с хэшем файла: иначе браузеры (assets кэшируются на 1 час) показывают новую вёрстку со старым CSS.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const site = (p: string) => new URL('../site/' + p, import.meta.url);
const hash = createHash('sha256').update(readFileSync(site('assets/css/style.css'))).digest('hex').slice(0, 10);

for (const page of ['index.html', 'cars/index.html', 'car/index.html', 'account/index.html']) {
  test(`${page}: style.css подключён с версией по хэшу файла (${hash})`, () => {
    const html = readFileSync(site(page), 'utf8');
    const links = [...html.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="([^"]*style\.css[^"]*)"/g)].map((m) => m[1]);
    assert.deepEqual(links, [`/assets/css/style.css?v=${hash}`], 'после любой правки style.css обновите ?v= во всех четырёх страницах (sha256 файла, первые 10 символов)');
  });
}

const jsHash = createHash('sha256').update(readFileSync(site('assets/js/cabinet.js'))).digest('hex').slice(0, 10);
test(`account: cabinet.js подключён с версией по хэшу файла (${jsHash}); прежний account.js не используется`, () => {
  const html = readFileSync(site('account/index.html'), 'utf8');
  const scripts = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(scripts.includes(`/assets/js/cabinet.js?v=${jsHash}`), 'после правки cabinet.js обновите ?v= в account/index.html (sha256 файла, первые 10 символов)');
  assert.ok(!scripts.some((x) => x.includes('account.js')), 'account.js (кэшируется браузерами на час) заменён версионируемым cabinet.js');
});
