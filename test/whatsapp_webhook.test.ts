import './env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

process.env.WHATSAPP_APP_SECRET = 'test-app-secret-0123456789';
process.env.WHATSAPP_VERIFY_TOKEN = 'test-verify-token-0123456789';

const { buildServer } = await import('../src/api/server.js');
const { resetDb } = await import('./helpers.js');
const { pool, q } = await import('../src/db.js');
await resetDb();
const app = buildServer();
test.after(async () => { await app.close(); await pool.end(); });

const url = '/api/webhooks/whatsapp';
const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: '1', changes: [{ field: 'messages',
  value: { messages: [{ id: 'wamid.TEST', from: '70000000000', text: { body: 'личный текст' } }] } }] }] });
const sign = (s: string) => 'sha256=' + createHmac('sha256', process.env.WHATSAPP_APP_SECRET!).update(s).digest('hex');
const post = (payload: string, signature?: string) => app.inject({ method: 'POST', url, payload,
  headers: { 'content-type': 'application/json', ...(signature ? { 'x-hub-signature-256': signature } : {}) } });
const count = async () => (await q('SELECT count(*)::int n FROM whatsapp_webhook_events'))[0].n;

test('challenge: верный токен возвращает hub.challenge, неверный — 403', async () => {
  const ok = await app.inject(`${url}?hub.mode=subscribe&hub.verify_token=${process.env.WHATSAPP_VERIFY_TOKEN}&hub.challenge=123`);
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.body, '123');
  assert.equal((await app.inject(`${url}?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=123`)).statusCode, 403);
});

test('без подписи, с неверной подписью и с изменённым телом — 401, ничего не записано', async () => {
  for (const r of [await post(body), await post(body, 'sha256=00'), await post(body + ' ', sign(body))]) assert.equal(r.statusCode, 401);
  assert.equal(await count(), 0);
});

test('повтор не обрабатывается дважды; в журнале нет текста и номера', async (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const [a, b] = await Promise.all([post(body, sign(body)), post(body, sign(body))]);
  assert.deepEqual([a.statusCode, b.statusCode], [200, 200]);
  assert.equal(await count(), 1);
  const out = log.mock.calls.map((c) => c.arguments.join(' ')).join('\n');
  assert.match(out, /новых 1, повторов 0/);
  assert.match(out, /новых 0, повторов 1/);
  assert.doesNotMatch(out, /личный|70000000000|wamid/);
});
