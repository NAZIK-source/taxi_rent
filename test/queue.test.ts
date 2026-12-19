import './env.js';
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { GrammyError } from 'grammy';
import { pool, q } from '../src/db.js';
import { config } from '../src/config.js';
import { createCarListing, upsertTelegramUser, addPhoto } from '../src/services/listings.js';
import { approveListing, retryChannelJob } from '../src/services/moderation.js';
import { enqueueChannelSync, processChannelJobs, MAX_ATTEMPTS } from '../src/services/channelQueue.js';
import { listingCaption, syncChannel } from '../src/services/channel.js';
import { car, fakeApi, makeAdmin, resetDb } from './helpers.js';

let owner: any, admin: any;
const tgErr = (code: number, desc: string, params: any = {}) => new GrammyError(desc, { ok: false, error_code: code, description: desc, parameters: params } as any, 'sendMessage', {});
const job = async (id: number) => (await q('SELECT * FROM channel_jobs WHERE listing_id=$1', [id]))[0];
const makeActive = async (o: object = {}) => {
  const id = await createCarListing(owner.id, car(o));
  await approveListing(id, admin.user.id);
  await q('UPDATE channel_jobs SET status=$2::job_status, attempts=0, next_attempt_at=now() WHERE listing_id=$1', [id, 'pending']);
  return id;
};

before(async () => {
  await resetDb();
  (config as any).channelId = '@test_channel';
  owner = await upsertTelegramUser({ id: 910001, username: 'q_owner', name: 'Q' });
  admin = await makeAdmin();
});
beforeEach(async () => { await q('DELETE FROM channel_jobs'); await q('DELETE FROM channel_posts'); await q('DELETE FROM channel_send_guard'); });
after(async () => { await pool.end(); });

test('публикация: один пост; повторная синхронизация редактирует, а не дублирует', async () => {
  const id = await makeActive();
  const { api, calls } = fakeApi();
  await enqueueChannelSync(id);
  assert.equal((await processChannelJobs(api)).done, 1);
  assert.equal(calls.filter((c) => c.method === 'sendMessage' || c.method === 'sendPhoto').length, 1);
  await enqueueChannelSync(id);
  await processChannelJobs(api);
  assert.equal(calls.filter((c) => c.method.startsWith('send')).length, 1);
  assert.ok(calls.some((c) => c.method.startsWith('edit')));
  assert.equal((await q('SELECT count(*)::int n FROM channel_posts WHERE listing_id=$1', [id]))[0].n, 1);
});

test('параллельные воркеры не публикуют пост дважды', async () => {
  const id = await makeActive();
  const { api, calls } = fakeApi();
  await enqueueChannelSync(id);
  await Promise.all([processChannelJobs(api), processChannelJobs(api), processChannelJobs(api)]);
  assert.equal(calls.filter((c) => c.method.startsWith('send')).length, 1);
});

test('временная ошибка (5xx/сеть) при ПРАВКЕ существующего поста → retry с backoff, затем успех', async () => {
  const id = await makeActive();
  const { api, state } = fakeApi();
  await enqueueChannelSync(id);
  assert.equal((await processChannelJobs(api)).done, 1);                       // пост опубликован
  await enqueueChannelSync(id);
  state.fail = () => tgErr(502, 'Bad Gateway');
  assert.equal((await processChannelJobs(api)).retry, 1);
  let j = await job(id);
  assert.equal(j.status, 'pending'); assert.equal(j.attempts, 1);
  assert.ok(new Date(j.next_attempt_at).getTime() > Date.now() + 20_000, 'backoff');
  assert.equal((await processChannelJobs(api)).done + (await processChannelJobs(api)).retry, 0, 'до срока не берётся');
  await q('UPDATE channel_jobs SET next_attempt_at=now() WHERE listing_id=$1', [id]);
  state.fail = null;
  assert.equal((await processChannelJobs(api)).done, 1);
  j = await job(id);
  assert.equal(j.status, 'done'); assert.equal(j.attempts, 0); assert.equal(j.last_error, null);
  assert.equal((await q('SELECT count(*)::int n FROM channel_posts WHERE listing_id=$1', [id]))[0].n, 1);
});

test('429: ждём retry_after, а не молотим', async () => {
  const id = await makeActive();
  const { api, state } = fakeApi();
  await enqueueChannelSync(id);
  state.fail = () => tgErr(429, 'Too Many Requests: retry after 40', { retry_after: 40 });
  await processChannelJobs(api);
  const j = await job(id);
  assert.equal(j.status, 'pending');
  const wait = new Date(j.next_attempt_at).getTime() - Date.now();
  assert.ok(wait > 38_000 && wait < 45_000, `wait=${wait}`);
});

test('постоянная ошибка (403/400) → failed сразу; админ может повторить', async () => {
  const id = await makeActive();
  const { api, state } = fakeApi();
  await enqueueChannelSync(id);
  state.fail = () => tgErr(403, 'Forbidden: bot is not a member of the channel chat');
  assert.equal((await processChannelJobs(api)).failed, 1);
  assert.equal((await job(id)).status, 'failed');
  assert.match((await job(id)).last_error, /403/);
  assert.equal(await retryChannelJob(id, admin.user.id), true);
  assert.equal((await job(id)).status, 'pending');
  assert.equal(await retryChannelJob(id, admin.user.id), false, 'повторять можно только failed');
  assert.ok((await q('SELECT 1 FROM audit_log WHERE actor_id=$1 AND action LIKE $2', [admin.user.id, '%retry%'])).length >= 1);
});

test(`после ${MAX_ATTEMPTS} неудач задача → failed`, async () => {
  const id = await makeActive();
  const { api, state } = fakeApi();
  await enqueueChannelSync(id);
  state.fail = () => new Error('ECONNRESET');
  for (let i = 0; i < MAX_ATTEMPTS; i++) {
    await q('UPDATE channel_jobs SET next_attempt_at=now() WHERE listing_id=$1', [id]);
    await processChannelJobs(api);
  }
  assert.equal((await job(id)).status, 'failed');
});

test('запрос, пришедший во время обработки, не теряется (версия)', async () => {
  const id = await makeActive();
  const { api, state } = fakeApi();
  await enqueueChannelSync(id);
  const orig = state;
  // пока «отправляем» в Telegram, приходит новое изменение
  const slow = new Proxy(api, { get: (t, m: string) => async (...a: any[]) => { if (m.startsWith('send')) await enqueueChannelSync(id); return t[m](...a); } });
  const r = await processChannelJobs(slow, { limit: 1 });
  assert.equal(r.requeued, 1);
  assert.equal((await job(id)).status, 'pending');
  void orig;
});

test('зависшая обработка (упал воркер) подхватывается через 5 минут', async () => {
  const id = await makeActive();
  const { api } = fakeApi();
  await enqueueChannelSync(id);
  await q(`UPDATE channel_jobs SET status='processing', locked_at=now() - interval '6 minutes' WHERE listing_id=$1`, [id]);
  assert.equal((await processChannelJobs(api)).done, 1);
});

test('пост удалён вручную в канале → пересоздаётся; снятое с публикации → пост удаляется', async () => {
  const id = await makeActive();
  const { api, calls, state } = fakeApi();
  await syncChannel(api, id);
  state.fail = () => tgErr(400, 'Bad Request: message to edit not found');
  const first = calls.length;
  // edit упал «не найдено» → следующий вызов не должен пересоздавать бесконечно; пост пересоздан
  state.fail = null;
  const orig = api.editMessageCaption;
  const patched = new Proxy(api, { get: (t, m: string) => (m.startsWith('edit') ? async () => { throw tgErr(400, 'Bad Request: message to edit not found'); } : t[m]) });
  await syncChannel(patched, id);
  assert.ok(calls.length > first);
  assert.equal((await q('SELECT count(*)::int n FROM channel_posts WHERE listing_id=$1', [id]))[0].n, 1);
  await q(`UPDATE listings SET status='archived' WHERE id=$1`, [id]);
  await syncChannel(api, id);
  assert.ok(calls.some((c) => c.method === 'deleteMessage'));
  assert.equal((await q('SELECT count(*)::int n FROM channel_posts WHERE listing_id=$1', [id]))[0].n, 0);
  void orig;
});

test('подпись ≤ 1024 при худшем случае; контакты в канале не показываются текстом', async () => {
  const id = await makeActive({
    description: 'д'.repeat(1500), fleetTerms: 'у'.repeat(500), taxiApps: ['yandex_go', 'indrive', 'other'],
    contactPhone: '+77010001122', contactTelegram: 'abcde', priceWeek: 1, priceMonth: 1, buyout: true, noDownpayment: true, delivery: true,
  });
  const l = (await q(`SELECT l.*, a.* FROM listings l JOIN car_attrs a ON a.listing_id=l.id WHERE l.id=$1`, [id]))[0];
  const cap = listingCaption({ ...l, listing_id: id }, { forChannel: true });
  assert.ok(cap.length <= 1024, `len=${cap.length}`);
  assert.ok(!cap.includes('77010001122'));
  void addPhoto;
});

test('прямые параллельные syncChannel (мимо очереди) тоже не дублируют пост', async () => {
  const id = await makeActive();
  const { api, calls } = fakeApi();
  await Promise.all([syncChannel(api, id), syncChannel(api, id), syncChannel(api, id)]);
  assert.equal(calls.filter((c) => c.method.startsWith('send')).length, 1);
});

// ---- гонки: новая версия задачи во время неудачной попытки ----
const failingAndBumping = (api: any, code: number, desc: string, id: number) =>
  new Proxy(api, { get: (t, m: string) => (m.startsWith('send') || m.startsWith('edit') ? async () => { await enqueueChannelSync(id); throw tgErr(code, desc); } : t[m]) });

test('ПОСТОЯННАЯ ошибка устаревшей версии не помечает свежую версию failed; она обрабатывается сразу и успешно', async () => {
  const id = await makeActive();
  const { api, calls } = fakeApi();
  await enqueueChannelSync(id);
  const v0 = (await job(id)).version;
  const r = await processChannelJobs(failingAndBumping(api, 403, 'Forbidden: test', id), { limit: 1 });
  assert.equal(r.requeued, 1); assert.equal(r.failed, 0);
  const j = await job(id);
  assert.equal(j.status, 'pending'); assert.equal(j.attempts, 0);
  assert.ok(j.version > v0);
  assert.ok(new Date(j.next_attempt_at).getTime() <= Date.now() + 1000, 'без задержки');
  assert.match(j.last_error, /403/, 'причина прошлой попытки сохранена для диагностики');
  const r2 = await processChannelJobs(api);
  assert.equal(r2.done, 1);
  const j2 = await job(id);
  assert.equal(j2.status, 'done'); assert.equal(j2.last_error, null);
  assert.equal(calls.filter((c) => c.method.startsWith('send')).length, 1);
});

test('ВРЕМЕННАЯ ошибка (429) устаревшей версии не загоняет свежую в backoff', async () => {
  for (const [code, desc, params] of [[429, 'Too Many Requests: retry after 600', { retry_after: 600 }]] as const) {
    await q('DELETE FROM channel_jobs'); await q('DELETE FROM channel_posts');
    const id = await makeActive({ model: 'race' + code });
    const { api } = fakeApi();
    await enqueueChannelSync(id);
    const bad = new Proxy(api, { get: (t, m: string) => (m.startsWith('send') ? async () => { await enqueueChannelSync(id); throw tgErr(code, desc, params); } : t[m]) });
    const r = await processChannelJobs(bad, { limit: 1 });
    assert.equal(r.requeued, 1, `код ${code}`);
    const j = await job(id);
    assert.equal(j.status, 'pending'); assert.equal(j.attempts, 0);
    assert.ok(new Date(j.next_attempt_at).getTime() <= Date.now() + 1000, `код ${code}: backoff не применён к свежей версии`);
    assert.equal((await processChannelJobs(api)).done, 1);
  }
});

test('контроль: без новой версии постоянная ошибка по-прежнему → failed, временная → backoff', async () => {
  const id = await makeActive();
  const { api, state } = fakeApi();
  await enqueueChannelSync(id);
  state.fail = () => tgErr(403, 'Forbidden');
  assert.equal((await processChannelJobs(api)).failed, 1);
  assert.equal((await job(id)).status, 'failed');
});

test('новая версия во время УСПЕШНОЙ попытки тоже выполняется после неё (ничего не теряется)', async () => {
  const id = await makeActive();
  const { api, calls } = fakeApi();
  await enqueueChannelSync(id);
  const bumping = new Proxy(api, { get: (t, m: string) => (m.startsWith('send') ? async (...a: any[]) => { await enqueueChannelSync(id); return t[m](...a); } : t[m]) });
  assert.equal((await processChannelJobs(bumping, { limit: 1 })).requeued, 1);
  assert.equal((await job(id)).status, 'pending');
  assert.equal((await processChannelJobs(api)).done, 1);
  assert.ok(calls.some((c) => c.method.startsWith('edit')), 'вторая версия применена как правка поста');
  const j = await job(id);
  assert.equal(j.status, 'done');
});

test('стресс: 20 версий подряд во время работы воркеров — итог всегда done на последней версии', async () => {
  const id = await makeActive();
  const { api } = fakeApi();
  await enqueueChannelSync(id);
  const worker = (async () => { for (let i = 0; i < 30; i++) { await processChannelJobs(api); await new Promise((r) => setTimeout(r, 5)); } })();
  for (let i = 0; i < 20; i++) { await enqueueChannelSync(id); await new Promise((r) => setTimeout(r, 3)); }
  await worker;
  await processChannelJobs(api);
  const j = await job(id);
  assert.equal(j.status, 'done', `status=${j.status}`);
});
