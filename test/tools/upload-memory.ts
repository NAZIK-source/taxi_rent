// Замер памяти при худшей нагрузке на загрузку фото: 3 параллельные загрузки ~8,8 МБ / 23,9 Мпикс (максимум по лимитам) + 4-я сверх лимита слотов.
// Запуск (готовит 4 файла /tmp/bigimg/big{0..3}.jpg отдельно; см. отчёт):
//   sh -c 'echo $$ > /sys/fs/cgroup/memory/t320/cgroup.procs; exec node --max-old-space-size=192 --import tsx test/tools/upload-memory.ts'
// Печатает пик RSS процесса и (если доступно) пик cgroup. Только тестовая БД и временный каталог.
import '../env.js';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pool, q } from '../../src/db.js';
import { config } from '../../src/config.js';
import { buildServer } from '../../src/api/server.js';
import { upsertTelegramUser } from '../../src/services/listings.js';
import { confirmChallengeByBot } from '../../src/services/telegramLogin.js';
import { resetDb } from '../helpers.js';

const root = mkdtempSync(join(tmpdir(), 'mem-')); process.env.PHOTO_STORAGE_DIR = root; process.env.WEB_LISTINGS_ENABLED = '1';
config.botToken = '123456:FAKE'; config.botUsername = 'x_bot';
await resetDb();
const app = buildServer();
const O = { origin: 'https://taxirent.test', 'x-requested-with': 'taxirent-web', 'sec-fetch-site': 'same-origin' };
async function user(n: number) {
  const jar = new Map<string, string>(); const addr = `10.99.0.${n + 1}`;
  const ck = () => [...jar].filter(([k]) => k === 'tr_at').map(([k, v]) => `${k}=${v}`).join('; ');
  const save = (r: any) => { for (const c of ([] as string[]).concat(r.headers['set-cookie'] ?? [])) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1)); } };
  const tg = 9_980_000 + n; await upsertTelegramUser({ id: tg, username: 'm' + tg, name: 'Mem' });
  const ch = await app.inject({ method: 'POST', url: '/api/web/auth/challenge', headers: O, payload: {}, remoteAddress: addr }); save(ch); const b = ch.json();
  const pc = [...jar].filter(([k]) => k.startsWith('tr_pc_')).map(([k, v]) => `${k}=${v}`).join('; ');
  await confirmChallengeByBot(b.challenge_id, tg, b.match_number);
  const po = await app.inject({ method: 'POST', url: `/api/web/auth/challenge/${b.challenge_id}/poll`, headers: { ...O, cookie: pc }, payload: {}, remoteAddress: addr }); save(po);
  return { upload: (draft: string, data: Buffer) => app.inject({ method: 'POST', url: `/api/web/me/staged-photos?draft=${draft}`, headers: { ...O, cookie: ck(), 'content-type': 'image/jpeg' }, payload: data, remoteAddress: addr }) };
}
const users = await Promise.all([0, 1, 2, 3].map(user));
const imgs = [0, 1, 2, 3].map((i) => readFileSync(`/tmp/bigimg/big${i}.jpg`));
global.gc?.();
let peak = 0; const base = process.memoryUsage().rss;
const t = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 20);
const started = Date.now();
const rs = await Promise.all(users.map((u, i) => u.upload(`00000000-0000-4000-8000-00000000000${i}`, imgs[i])));
clearInterval(t); peak = Math.max(peak, process.memoryUsage().rss);
console.log('статусы:', rs.map((r) => r.statusCode).join(' '), '| время', Date.now() - started, 'мс');
console.log('RSS до:', (base / 1048576).toFixed(0), 'МБ, пик:', (peak / 1048576).toFixed(0), 'МБ, heapUsed:', (process.memoryUsage().heapUsed / 1048576).toFixed(0), 'МБ');
try { console.log('cgroup пик:', (Number(readFileSync('/sys/fs/cgroup/memory/t320/memory.max_usage_in_bytes', 'utf8')) / 1048576).toFixed(0), 'МБ, отказов лимита:', readFileSync('/sys/fs/cgroup/memory/t320/memory.failcnt', 'utf8').trim()); } catch { /* нет cgroup */ }
console.log('файлов на диске:', readdirSync(root, { recursive: true }).length, '| в БД:', (await q('SELECT count(*)::int n FROM photo_staging'))[0].n);
await app.close(); await pool.end(); rmSync(root, { recursive: true, force: true });
