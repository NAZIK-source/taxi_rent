// Измерение Set-Cookie и фактического размера HTTP-заголовков ответов потока входа на НАСТОЯЩЕМ HTTP-сервере (не inject), с настоящими JWT.
// Запуск: NODE_ENV=test npx tsx test/tools/cookie_headers.ts            (для nginx: UPSTREAM_URL=http://127.0.0.1:PORT — идти через прокси)
import '../env.js';
import http from 'node:http';
import { config } from '../../src/config.js';
import { buildServer } from '../../src/api/server.js';
import { upsertTelegramUser, createCarListing } from '../../src/services/listings.js';
import { approveListing } from '../../src/services/moderation.js';
import { q } from '../../src/db.js';
import { confirmChallengeByBot } from '../../src/services/telegramLogin.js';
import { car, makeAdmin, resetDb } from '../helpers.js';

config.botToken = '123456:FAKE_PROBE'; config.botUsername = 'taxirent_test_bot';
export type Resp = { status: number; body: any; setCookies: string[]; headBytes: number };

/** Запрос по сырому HTTP: считаем байты заголовков ровно так, как их видит nginx (строка статуса + все строки заголовков + пустая строка). */
export function rawCall(base: string, method: string, path: string, jar: Map<string, string>, headers: Record<string, string> = {}): Promise<Resp> {
  const u = new URL(base);
  const cookie = [...jar.entries()].filter(([k]) => !(k === 'tr_rt' || k.startsWith('tr_pc_')) || path.startsWith('/api/web/auth')).map(([k, v]) => `${k}=${v}`).join('; ');
  return new Promise((resolve, reject) => {
    const req = http.request({ host: u.hostname, port: u.port, path, method, headers: { origin: base, 'x-requested-with': 'taxirent-web', 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers } }, (res) => {
      const chunks: Buffer[] = []; res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let head = `HTTP/1.1 ${res.statusCode} ${res.statusMessage}\r\n`; for (let i = 0; i < res.rawHeaders.length; i += 2) head += `${res.rawHeaders[i]}: ${res.rawHeaders[i + 1]}\r\n`; head += '\r\n';
        const setCookies = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
        for (const c of setCookies) { const [kv, ...attrs] = c.split(';'); const i = kv.indexOf('='); const k = kv.slice(0, i), v = kv.slice(i + 1); if (attrs.some((a) => /^\s*Max-Age=0$/i.test(a)) || v === '') jar.delete(k); else jar.set(k, v); }
        let body: any = null; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* пусто */ }
        resolve({ status: res.statusCode!, body, setCookies, headBytes: Buffer.byteLength(head) });
      });
    });
    req.on('error', reject); req.end(method === 'POST' ? '{}' : undefined);
  });
}
export const cookieNames = (r: Resp) => r.setCookies.map((c) => c.split('=')[0]);

async function main() {
  await resetDb();
  const app = buildServer(); await app.listen({ port: Number(process.env.API_PORT || 0), host: '127.0.0.1' });
  const direct = `http://127.0.0.1:${(app.server.address() as any).port}`;
  const base = process.env.PROXY_URL || direct;
  // «существующий пользователь Telegram»: аккаунт и опубликованное объявление созданы ботом ДО входа на сайте
  const admin = await makeAdmin();
  const tg = 990001; const owner = await upsertTelegramUser({ id: tg, username: 'probe', name: 'Проба Заголовков' });
  const lid = await createCarListing(owner.id, car({ model: 'camry', contactPhone: '+77010000000' })); await approveListing(lid, admin.user.id);
  const count = async () => ({ users: (await q('SELECT count(*)::int n FROM users'))[0].n, idents: (await q(`SELECT count(*)::int n FROM auth_identities WHERE provider='telegram' AND provider_uid=$1`, [String(tg)]))[0].n, listings: (await q('SELECT count(*)::int n FROM listings'))[0].n });
  const before = await count();
  const jar = new Map<string, string>(); const rows: [string, Resp][] = [];
  const step = async (name: string, method: string, path: string) => { const r = await rawCall(base, method, path, jar); rows.push([name, r]); return r; };
  const ch = await step('challenge', 'POST', '/api/web/auth/challenge');
  if (ch.status !== 201) { console.log('challenge вернул', ch.status); }
  else {
    await confirmChallengeByBot(ch.body.challenge_id, tg, ch.body.match_number);
    const pk = await step('poll → ok', 'POST', `/api/web/auth/challenge/${ch.body.challenge_id}/poll`);
    if (pk.status === 200) {
      const me = await step('me/listings (владелец из бота)', 'GET', '/api/web/me/listings');
      const after = await count();
      console.log('\nЕдиный аккаунт: до', JSON.stringify(before), '→ после входа', JSON.stringify(after), '| объявлений в кабинете:', me.body?.total, '| id совпадает:', me.body?.items?.[0]?.id === lid);
      await step('session', 'GET', '/api/web/session'); await step('refresh', 'POST', '/api/web/auth/refresh'); await step('logout', 'POST', '/api/web/auth/logout');
      const c2 = await step('challenge (повторный вход)', 'POST', '/api/web/auth/challenge'); await step('cancel', 'POST', `/api/web/auth/challenge/${c2.body?.challenge_id}/cancel`);
    }
  }
  console.log(`\nЦель: ${base}${process.env.PROXY_URL ? ' (через прокси)' : ''}`);
  console.log('шаг'.padEnd(30), 'HTTP'.padEnd(5), 'Set-Cookie'.padEnd(11), 'уник.имён'.padEnd(10), 'байт заголовков');
  for (const [n, r] of rows) console.log(n.padEnd(30), String(r.status).padEnd(5), String(r.setCookies.length).padEnd(11), String(new Set(cookieNames(r)).size).padEnd(10), r.headBytes, r.status !== 200 && r.status !== 201 ? JSON.stringify(r.body) : '');
  await app.close(); process.exit(0);
}
if (process.argv[1]?.endsWith('cookie_headers.ts')) main().catch((e) => { console.error(e); process.exit(1); });
