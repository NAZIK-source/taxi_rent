import './env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

process.env.WHATSAPP_APP_SECRET = 'test-app-secret-0123456789';
process.env.WHATSAPP_VERIFY_TOKEN = 'test-verify-token-0123456789';

process.env.WHATSAPP_DATA_KEY = 'd'.repeat(40);
process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
process.env.WHATSAPP_PHONE_NUMBER_ID = '1';

const { buildServer } = await import('../src/api/server.js');
const { config } = await import('../src/config.js');
const wa = await import('../src/services/whatsapp.js');
const { createSession } = await import('../src/services/sessions.js');
const { resetDb, makeAdmin } = await import('./helpers.js');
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

test('переписка: зашифрована, только admin, отправка — по подтверждению и один раз', async () => {
  const row = (await q('SELECT * FROM whatsapp_messages'))[0];
  assert.ok(!row.body_enc.toString('utf8').includes('личный') && !row.phone_enc.toString('utf8').includes('7000000'));
  const base = '/api/web/admin/whatsapp';
  assert.equal((await app.inject(`${base}/chats`)).statusCode, 401);
  const { user } = await makeAdmin();
  const session = await createSession(user.id, { method: 'telegram_bot' });
  const csrf = { origin: 'https://taxirent.test', 'x-taxirent-client': 'web' };
  const headers = { cookie: `tr_at=${session.accessToken}`, ...csrf };
  const [chat] = (await app.inject({ url: `${base}/chats`, headers })).json().items;
  assert.equal(chat.last.text, 'личный текст');
  const payload = { text: 'ответ' }, drafts = `${base}/chats/${chat.contact}/drafts`;
  assert.equal((await app.inject({ method: 'POST', url: drafts, headers: { cookie: headers.cookie }, payload })).statusCode, 403);   // без CSRF
  const draft = (await app.inject({ method: 'POST', url: drafts, headers, payload })).json();
  const send = (payload: object) => app.inject({ method: 'POST', url: `${base}/drafts/${draft.id}/send`, headers, payload });
  assert.equal((await send({})).statusCode, 400);
  assert.equal((await send({ confirm: true })).statusCode, 503);   // отправка выключена по умолчанию

  (config as any).whatsappSendEnabled = true;
  let calls = 0;
  const http = (async () => { calls++; return new Response(JSON.stringify({ messages: [{ id: 'wamid.OUT' }] })); }) as typeof fetch;
  const r = await Promise.all([wa.sendDraft(draft.id, user.id, http), wa.sendDraft(draft.id, user.id, http)]);
  assert.deepEqual(r.sort(), ['not_draft', 'sent']);
  assert.equal(calls, 1);

  // неизвестный исход блокирует следующие отправки в чат, пока админ не отметит результат
  const lost = await wa.createDraft(chat.contact, 'два', user.id);
  assert.equal(await wa.sendDraft(lost!, user.id, (async () => { throw new Error('net'); }) as typeof fetch), 'unknown');
  const next = await wa.createDraft(chat.contact, 'два', user.id);
  assert.equal(await wa.sendDraft(next!, user.id, http), 'unresolved');
  assert.equal(calls, 1);
  assert.ok(await wa.resolveUnknown(lost!, false, user.id));
  assert.equal(await wa.sendDraft(next!, user.id, http), 'sent');

  await q(`UPDATE whatsapp_messages SET created_at = now() - interval '25 hours' WHERE direction='in'`);
  const late = await wa.createDraft(chat.contact, 'поздно', user.id);
  assert.equal(await wa.sendDraft(late!, user.id, http), 'window_closed');
  assert.equal(calls, 2);

  await makeAdmin(700002);   // последнего администратора снять нельзя
  await q(`DELETE FROM user_roles WHERE user_id=$1 AND role='admin'`, [user.id]);   // роль читается из БД на каждом запросе
  assert.equal((await app.inject({ url: `${base}/chats`, headers })).statusCode, 403);
});
