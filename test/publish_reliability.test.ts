import './env.js';
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { pool, q } from '../src/db.js';
import { config } from '../src/config.js';
import { createBot } from '../src/bot/bot.js';
import { bootstrapAdmins } from '../src/services/adminAuth.js';
import { upsertTelegramUser } from '../src/services/listings.js';
import { car, makeAdmin, resetDb } from './helpers.js';

// ---------- имитация Telegram (сеть не используется) ----------
const ADMIN_TG = 896001;
let mid = 9000, uid = 1, msgId = 1000;
const calls: { method: string; payload: any }[] = [];
let failEdit = false;
let failSend: RegExp | null = null;
let failIf: ((method: string, payload: any) => boolean) | null = null;
const bot = createBot('123456:FAKE_TOKEN_FOR_TESTS');
(bot as any).botInfo = { id: 1, is_bot: true, first_name: 'T', username: 'tr_bot', can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false };
bot.api.config.use(async (_p, method, payload: any) => {
  calls.push({ method, payload });
  if (failIf?.(method, payload)) return { ok: false, error_code: 500, description: 'Internal Server Error' } as any;
  if (failSend && method.startsWith('send') && failSend.test(String(payload?.text ?? payload?.caption ?? ''))) return { ok: false, error_code: 500, description: 'Internal Server Error' } as any;
  if (failEdit && method === 'editMessageText') return { ok: false, error_code: 400, description: 'Bad Request: message to edit not found' } as any;
  if (method.startsWith('send')) return { ok: true, result: { message_id: ++mid, chat: { id: payload.chat_id, type: 'private' }, date: 0 } } as any;
  return { ok: true, result: true } as any;
});
const from = (id: number) => ({ id, is_bot: false, first_name: 'U' + id, username: 'user' + id });
const chat = (id: number) => ({ id, type: 'private' as const, first_name: 'U' });
const text = (id: number, t: string, extra: any = {}) => ({ update_id: uid++, message: { message_id: msgId++, date: 0, chat: chat(id), from: from(id), text: t, ...extra } });
const cmd = (id: number, c: string) => text(id, c, { entities: [{ type: 'bot_command', offset: 0, length: c.length }] });
const CARD_MSG = 4242;
const cb = (id: number, data: string, message_id = CARD_MSG) => ({ update_id: uid++, callback_query: { id: String(uid), from: from(id), chat_instance: 'c', data, message: { message_id, date: 0, chat: chat(id), text: 'x' } } });
const send = (u: any) => bot.handleUpdate(u);
const to = (chatId: number, method?: string) => calls.filter((c) => c.payload?.chat_id === chatId && (!method || c.method === method));
const kbData = (kb: any): string[] => (kb?.inline_keyboard ?? []).flat().map((b: any) => b.callback_data ?? b.url);
const lastEdit = () => calls.filter((c) => c.method === 'editMessageText').at(-1)!;
const lastAnswer = () => calls.filter((c) => c.method === 'answerCallbackQuery').at(-1)!.payload;
const row = async (id: number) => (await q('SELECT * FROM listings WHERE id=$1', [id]))[0];
const job = async (id: number) => (await q('SELECT * FROM channel_jobs WHERE listing_id=$1', [id]))[0];

let admin: any;

before(async () => {
  await resetDb();
  (config as any).channelId = '@test_channel';
  (config as any).channelShowPhone = true;
  admin = await makeAdmin(ADMIN_TG);
  await bootstrapAdmins([ADMIN_TG]);
});
beforeEach(async () => { calls.length = 0; failEdit = false; failSend = null; failIf = null; await q('DELETE FROM channel_jobs'); await q('DELETE FROM channel_posts'); });
after(async () => { await pool.end(); });




const mkUser = async (tg: number) => { const u = await upsertTelegramUser({ id: tg, username: 'u' + tg, name: 'U' }); await q('UPDATE users SET phone=$2 WHERE id=$1', [u.id, '+7701666' + String(tg).slice(-4)]); return u; };
const setPreview = (tg: number, draftId: string, extra: object = {}) => q(`INSERT INTO bot_state (tg_id, step, data) VALUES ($1,'preview',$2) ON CONFLICT (tg_id) DO UPDATE SET step='preview', data=$2`,
  [tg, { make: 'Kia', model: 'Rio', year: 2020, citySlug: 'almaty', priceDay: 12000, draftId, photos: ['f1'], ...extra }]);
const draftLeft = async (tg: number) => (await q(`SELECT count(*)::int n FROM bot_state WHERE tg_id=$1 AND step='preview'`, [tg]))[0].n === 1;
const listings = async (uid: number) => (await q('SELECT id FROM listings WHERE owner_id=$1', [uid])).length;
const adminNotified = () => calls.filter((c) => (c.method === 'sendMessage' || c.method === 'sendPhoto') && c.payload.chat_id === ADMIN_TG && /На модерацию/.test(String(c.payload.caption ?? c.payload.text))).length;
const ownerMsgs = (tg: number) => to(tg, 'sendMessage').map((c) => String(c.payload.text));
const OK = /отправлено на модерацию/, FAIL = /Не удалось сохранить/;
let logs: string[] = [];
const origErr = console.error;
before(() => { console.error = (...a: any[]) => { logs.push(a.map(String).join(' ')); }; });
after(() => { console.error = origErr; });
beforeEach(() => { logs = []; });
const noLeak = () => { const t = logs.join('\n'); assert.doesNotMatch(t, /7701666|FAKE_TOKEN|api\.telegram\.org|u89\d{4}/, 'в журнале нет токенов и персональных данных'); };

// Сводка по каждому сценарию (черновик / объявлений / админ уведомлён / сообщение владельцу) печатается в вывод теста (#SCENARIO)
const scen = async (name: string, tg: number, uid: number) => {
  const r = { draft: await draftLeft(tg), listings: await listings(uid), admin: adminNotified(), owner: ownerMsgs(tg).at(-1) ?? '(нет)' };
  origErr(`#SCENARIO ${name}: черновик=${r.draft} объявлений=${r.listings} админ=${r.admin} владельцу="${r.owner.split('\n')[0]}"`);
  return r;
};

test('1. исключение answerCallbackQuery не прерывает сохранение: объявление создано, админ уведомлён, владелец получил подтверждение', async () => {
  const u = await mkUser(896101); await setPreview(896101, 'd-ack');
  failIf = (m) => m === 'answerCallbackQuery';
  await send(cb(896101, 'pub:ok:d-ack'));
  const r = await scen('answerCallbackQuery', 896101, u.id);
  assert.deepEqual([r.draft, r.listings, r.admin], [false, 1, 1]); assert.match(r.owner, OK);
  noLeak();
});

test('2. сбой получения пользователя (до сохранения): черновик цел, объявления нет, можно повторить', async () => {
  const u = await mkUser(896102); await setPreview(896102, 'd-user');
  await q('ALTER TABLE users RENAME COLUMN phone TO phone_tmp');
  try { await send(cb(896102, 'pub:ok:d-user')); } finally { await q('ALTER TABLE users RENAME COLUMN phone_tmp TO phone'); }
  const r = await scen('user lookup', 896102, u.id);
  assert.deepEqual([r.draft, r.listings, r.admin], [true, 0, 0]); assert.match(r.owner, FAIL);
  noLeak();
  calls.length = 0;
  await send(cb(896102, 'pub:ok:d-user'));             // повторная попытка после ошибки
  const r2 = await scen('user lookup → повтор', 896102, u.id);
  assert.deepEqual([r2.draft, r2.listings, r2.admin], [false, 1, 1]); assert.match(r2.owner, OK);
});

test('3. сбой создания объявления: черновик цел, объявлений 0, админ не уведомлён, владелец видит ошибку; повтор успешен', async () => {
  const u = await mkUser(896103); await setPreview(896103, 'd-save', { citySlug: 'nowhere' });
  await send(cb(896103, 'pub:ok:d-save'));
  const r = await scen('create failed', 896103, u.id);
  assert.deepEqual([r.draft, r.listings, r.admin], [true, 0, 0]); assert.match(r.owner, FAIL);
  assert.ok(logs.some((l) => /publish\.save/.test(l))); noLeak();
  await q(`UPDATE bot_state SET data=jsonb_set(data,'{citySlug}','"almaty"') WHERE tg_id=896103`); calls.length = 0;
  await send(cb(896103, 'pub:ok:d-save'));
  const r2 = await scen('create failed → повтор', 896103, u.id);
  assert.deepEqual([r2.draft, r2.listings, r2.admin], [false, 1, 1]); assert.match(r2.owner, OK);
});

test('3б. сбой в середине транзакции (фото): откат целиком — ни объявления, ни потери черновика', async () => {
  const u = await mkUser(896104); await setPreview(896104, 'd-tx');
  await q(`ALTER TABLE photos ADD CONSTRAINT tmp_block_photos CHECK (position < 0) NOT VALID`);
  try { await send(cb(896104, 'pub:ok:d-tx')); } finally { await q('ALTER TABLE photos DROP CONSTRAINT tmp_block_photos'); }
  const r = await scen('tx rollback', 896104, u.id);
  assert.deepEqual([r.draft, r.listings, r.admin], [true, 0, 0]); assert.match(r.owner, FAIL);
  assert.equal((await q('SELECT count(*)::int n FROM listing_sources WHERE listing_id NOT IN (SELECT id FROM listings)'))[0].n, 0);
  calls.length = 0; await send(cb(896104, 'pub:ok:d-tx'));
  const r2 = await scen('tx rollback → повтор', 896104, u.id);
  assert.deepEqual([r2.draft, r2.listings, r2.admin], [false, 1, 1]);
});

test('4. сбой editMessageReplyMarkup: объявление создано, подтверждение и уведомление админу не потеряны, черновик не восстановлен', async () => {
  const u = await mkUser(896105); await setPreview(896105, 'd-kb');
  failIf = (m) => m === 'editMessageReplyMarkup';
  await send(cb(896105, 'pub:ok:d-kb'));
  const r = await scen('editMessageReplyMarkup', 896105, u.id);
  assert.deepEqual([r.draft, r.listings, r.admin], [false, 1, 1]); assert.match(r.owner, OK);
  assert.ok(!ownerMsgs(896105).some((t) => FAIL.test(t)), 'ложной ошибки нет'); noLeak();
});

test('5. сбой ctx.reply после сохранения: черновик не восстановлен, ложной ошибки нет, админ уведомлён', async () => {
  const u = await mkUser(896106); await setPreview(896106, 'd-reply');
  failIf = (m, p) => m === 'sendMessage' && p.chat_id === 896106;
  await send(cb(896106, 'pub:ok:d-reply'));
  const r = await scen('ctx.reply', 896106, u.id);
  assert.deepEqual([r.draft, r.listings, r.admin], [false, 1, 1]); assert.ok(!FAIL.test(r.owner), 'ложного сообщения об ошибке нет');
  assert.ok(logs.some((l) => /publish\.reply/.test(l))); noLeak();
});

test('6. сбой notifyAdmins (в т.ч. отправка всем админам): объявление остаётся, владелец получил подтверждение, черновик не восстановлен', async () => {
  const u = await mkUser(896107); await setPreview(896107, 'd-adm');
  failIf = (m, p) => (m === 'sendMessage' || m === 'sendPhoto') && p.chat_id === ADMIN_TG;
  await send(cb(896107, 'pub:ok:d-adm'));
  const r = await scen('notifyAdmins', 896107, u.id);
  assert.deepEqual([r.draft, r.listings], [false, 1]); assert.match(r.owner, OK);
  assert.ok(!ownerMsgs(896107).some((t) => FAIL.test(t)));
  assert.ok(logs.some((l) => /notifyAdmins/.test(l))); noLeak();
});

test('6б. ошибка подтверждения владельцу не пропускает уведомление админа и наоборот', async () => {
  const u = await mkUser(896108); await setPreview(896108, 'd-both');
  failIf = (m, p) => (m === 'sendMessage' && p.chat_id === 896108) || m === 'editMessageReplyMarkup' || m === 'answerCallbackQuery';
  await send(cb(896108, 'pub:ok:d-both'));
  const r = await scen('ack+keyboard+reply', 896108, u.id);
  assert.deepEqual([r.draft, r.listings, r.admin], [false, 1, 1]);
});

test('7. параллельная и повторная отправка: одно объявление, одно уведомление админу, остальным «неактуален»', async () => {
  const u = await mkUser(896109); await setPreview(896109, 'd-par');
  await Promise.all(Array.from({ length: 6 }, () => send(cb(896109, 'pub:ok:d-par'))));
  await send(cb(896109, 'pub:ok:d-par')); await send(cb(896109, 'pub:ok:d-par'));
  const r = await scen('parallel+repeat', 896109, u.id);
  assert.deepEqual([r.draft, r.listings, r.admin], [false, 1, 1]);
  assert.equal(ownerMsgs(896109).filter((t) => OK.test(t)).length, 1);
  assert.ok(calls.filter((c) => c.method === 'answerCallbackQuery' && c.payload.text === 'Этот предпросмотр уже неактуален').length >= 1);
});

test('7б. параллельно «Отправить» и «Отменить» одного предпросмотра: либо объявление, либо отмена — не оба', async () => {
  for (let k = 0; k < 6; k++) {
    const tg = 896120 + k; const u = await mkUser(tg); await setPreview(tg, 'd-race' + k);
    await Promise.all([send(cb(tg, `pub:ok:d-race${k}`)), send(cb(tg, `pub:no:d-race${k}`))]);
    const n = await listings(u.id);
    assert.ok(n <= 1); assert.equal(await draftLeft(tg), false);
    const cancelled = ownerMsgs(tg).includes('Отменено.');
    assert.ok(!(n === 1 && cancelled), `попытка ${k}: и создано, и отменено`);
  }
});

test('8. повторная попытка после разных ошибок: после сбоя сохранения — создаётся ровно одно объявление и одно уведомление', async () => {
  const u = await mkUser(896110); await setPreview(896110, 'd-retry');
  await q(`ALTER TABLE photos ADD CONSTRAINT tmp_block_photos2 CHECK (position < 0) NOT VALID`);
  try { await send(cb(896110, 'pub:ok:d-retry')); await send(cb(896110, 'pub:ok:d-retry')); } finally { await q('ALTER TABLE photos DROP CONSTRAINT tmp_block_photos2'); }
  assert.deepEqual([await draftLeft(896110), await listings(u.id)], [true, 0]);
  calls.length = 0;
  await send(cb(896110, 'pub:ok:d-retry')); await send(cb(896110, 'pub:ok:d-retry'));
  const r = await scen('retry', 896110, u.id);
  assert.deepEqual([r.draft, r.listings, r.admin], [false, 1, 1]);
});

test('ключ идемпотентности и draftId сохраняются: устаревшая кнопка другого черновика ничего не публикует', async () => {
  const u = await mkUser(896111); await setPreview(896111, 'd-new');
  await send(cb(896111, 'pub:ok:d-old'));
  assert.deepEqual([await draftLeft(896111), await listings(u.id)], [true, 0]);
  await send(cb(896111, 'pub:ok:d-new'));
  assert.equal((await q(`SELECT idempotency_key k FROM listings WHERE owner_id=$1`, [u.id]))[0].k, 'bot:d-new');
});
