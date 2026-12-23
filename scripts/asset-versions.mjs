// Версии статики. Запуск: `node scripts/asset-versions.mjs` — переписывает ?v= в HTML и в импортах JS; `--check` — только проверка (код возврата 1 при расхождении).
// Версия JS-модуля = sha256(его текст без ?v= + версии всех его импортов)[:10]: правка общего модуля (ui.js, auth.js…) меняет URL всех зависящих от него модулей и страниц,
// поэтому браузер с кэшем прошлого релиза (assets кэшируются на 1 час) не смешает новый cabinet.js со старым ui.js. CSS: sha256 файла[:10].
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../site/', import.meta.url));
export const PAGES = ['index.html', 'cars/index.html', 'car/index.html', 'account/index.html', 'place/index.html', 'special/index.html', 'special/place/index.html', 'privacy/index.html', 'terms/index.html', 'delete-account/index.html', 'calculator/index.html', 'calculator/driver/index.html', 'calculator/owner/index.html', 'admin/whatsapp/index.html', 'admin/landlords/index.html', 'admin/index.html', 'admin/moderation/index.html'];
const jsDir = root + 'assets/js/';
const IMPORT = /(from\s+'\.\/([\w-]+\.js))(\?v=[0-9a-f]+)?'/g;
const sha = (s) => createHash('sha256').update(s).digest('hex').slice(0, 10);
const UNUSED = new Set(['account.js']);                      // старый модуль, нигде не подключён

export function computeVersions() {
  const files = readdirSync(jsDir).filter((f) => f.endsWith('.js') && !UNUSED.has(f));
  const norm = Object.fromEntries(files.map((f) => [f, readFileSync(jsDir + f, 'utf8').replace(IMPORT, "$1'")]));
  const deps = Object.fromEntries(files.map((f) => [f, [...norm[f].matchAll(IMPORT)].map((m) => m[2])]));
  const memo = {}, stack = new Set();
  const ver = (f) => {
    if (memo[f]) return memo[f];
    if (stack.has(f)) throw new Error('циклический импорт: ' + f);
    stack.add(f);
    memo[f] = sha(norm[f] + '\n' + deps[f].map((d) => d + ':' + ver(d)).sort().join('\n'));
    stack.delete(f);
    return memo[f];
  };
  const js = Object.fromEntries(files.map((f) => [f, ver(f)]));
  return { js, css: sha(readFileSync(root + 'assets/css/style.css')), norm };
}

export function expected() {
  const { js, css, norm } = computeVersions();
  const out = {};
  for (const f of Object.keys(js)) out['assets/js/' + f] = norm[f].replace(IMPORT, (_m, a, name) => `${a}?v=${js[name]}'`);
  for (const p of PAGES) {
    out[p] = readFileSync(root + p, 'utf8')
      .replace(/(href="\/assets\/css\/style\.css)(\?v=[0-9a-f]+)?"/g, `$1?v=${css}"`)
      .replace(/(<script[^>]+src="\/assets\/js\/([\w-]+\.js))(\?v=[0-9a-f]+)?"/g, (_m, a, name) => `${a}?v=${js[name]}"`);
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes('--check'); let bad = 0;
  for (const [p, text] of Object.entries(expected())) {
    if (readFileSync(root + p, 'utf8') === text) continue;
    bad++; if (check) console.log('устарела версия: ' + p); else { writeFileSync(root + p, text); console.log('обновлено: ' + p); }
  }
  if (check && bad) process.exit(1);
  console.log(check ? 'версии актуальны' : 'готово');
}
