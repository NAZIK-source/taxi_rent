import './env.js';
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { pool, q } from '../src/db.js';
import { config } from '../src/config.js';
import { createBot } from '../src/bot/bot.js';
import { bootstrapAdmins } from '../src/services/adminAuth.js';
import { approveListing } from '../src/services/moderation.js';
import { createCarListing, upsertTelegramUser } from '../src/services/listings.js';
import { car, makeAdmin, pubData, resetDb } from './helpers.js';

// ---------- имитация Telegram (сеть не используется) ----------
const ADMIN_TG = 894001;
let mid = 9000, uid = 1, msgId = 1000;
const calls: { method: string; payload: any }[] = [];
let failEdit = false;
let failSend: RegExp | null = null;
const bot = createBot('123456:FAKE_TOKEN_FOR_TESTS');
(bot as any).botInfo = { id: 1, is_bot: true, first_name: 'T', username: 'tr_bot', can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false };
bot.api.config.use(async (_p, method, payload: any) => {
  calls.push({ method, payload });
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
beforeEach(async () => { calls.length = 0; failEdit = false; failSend = null; await q('DELETE FROM channel_jobs'); await q('DELETE FROM channel_posts'); });
after(async () => { await pool.end(); });



const photoUpd = (id: number, fileId: string) => ({ update_id: uid++, message: { message_id: msgId++, date: 0, chat: chat(id), from: from(id),
  photo: [{ file_id: fileId + '_s', file_unique_id: 'u' + fileId, width: 90, height: 90 }, { file_id: fileId, file_unique_id: 'u' + fileId, width: 1280, height: 960 }] } });
const texts = (tg: number) => to(tg).filter((c) => c.method === 'sendMessage' || c.method === 'editMessageText').map((c) => String(c.payload.text));
const STALE = 'Этот предпросмотр уже неактуален';
const mkUser = async (tg: number) => { const u = await upsertTelegramUser({ id: tg, username: 'u' + tg, name: 'U' }); await q('UPDATE users SET phone=$2 WHERE id=$1', [u.id, '+7701555' + String(tg).slice(-4)]); return u; };
const setSt = (tg: number, step: string, data: object) => q(`INSERT INTO bot_state (tg_id, step, data) VALUES ($1,$2,$3) ON CONFLICT (tg_id) DO UPDATE SET step=$2, data=$3`, [tg, step, data]);
const st = async (tg: number) => (await q(`SELECT step, data FROM bot_state WHERE tg_id=$1`, [tg]))[0];
const prev = (draftId: string, extra: object = {}) => ({ make: 'Kia', model: 'Rio', year: 2020, citySlug: 'almaty', priceDay: 12000, draftId, photos: [], ...extra });
const listingsOf = async (userId: number) => (await q('SELECT id, title FROM listings WHERE owner_id=$1', [userId])).length;
const noKb = (m = 'editMessageReplyMarkup') => calls.filter((c) => c.method === m && (c.payload.reply_markup?.inline_keyboard ?? [[1]]).flat().length === 0).length;

test('callback_data кнопок предпросмотра ≤ 64 байт и содержит draftId', async () => {
  const u = await mkUser(895001);
  const id = '123e4567-e89b-12d3-a456-426614174000';
  await setSt(895001, 'preview', prev(id));
  await send(text(895001, 'любой текст'));        // повторный показ актуального предпросмотра
  const m = to(895001, 'sendMessage').at(-1)!.payload.reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data);
  assert.deepEqual(m, [`pub:ok:${id}`, `pub:no:${id}`]);
  for (const d of m) assert.ok(Buffer.byteLength(d) <= 64, d);
  void u;
});

test('успешная отправка актуального предпросмотра: одно объявление, кнопки убраны, повтор и параллельные нажатия — без дублей', async () => {
  const u = await mkUser(895002);
  await setSt(895002, 'preview', prev('draft-ok-0001', { photos: ['f1', 'f2'] }));
  const data = 'pub:ok:draft-ok-0001';
  await Promise.all([send(cb(895002, data)), send(cb(895002, data)), send(cb(895002, data))]);
  await send(cb(895002, data));
  assert.equal(await listingsOf(u.id), 1);
  assert.equal((await q('SELECT count(*)::int n FROM photos WHERE listing_id=(SELECT id FROM listings WHERE owner_id=$1)', [u.id]))[0].n, 2);
  assert.ok(noKb() >= 1, 'кнопки обработанного предпросмотра убраны');
  assert.ok(texts(895002).some((t) => /отправлено на модерацию/.test(t)));
  assert.equal((await q(`SELECT count(*)::int n FROM bot_state WHERE tg_id=895002`))[0].n, 0);
  assert.ok(calls.some((c) => c.method === 'answerCallbackQuery' && c.payload.text === STALE), 'повтор — «неактуален»');
});

test('старая отмена A при создании B (шаги мастера, фото): черновик B цел', async () => {
  await mkUser(895003);
  for (const step of ['make', 'year', 'opts', 'photos']) {
    const d = prev('draft-B', { photos: ['b1', 'b2'], step });
    await setSt(895003, step, d);
    calls.length = 0;
    await send(cb(895003, 'pub:no:draft-A'));
    const s = await st(895003);
    assert.equal(s.step, step); assert.deepEqual(s.data, d);
    assert.equal(calls.filter((c) => c.method === 'answerCallbackQuery').at(-1)!.payload.text, STALE);
    assert.equal(to(895003, 'sendMessage').length, 0, 'ничего не отправлено/не отменено');
  }
});

test('старая отмена A при preview B: preview B цел; старая отправка A при preview B: ничего не опубликовано', async () => {
  const u = await mkUser(895004);
  const d = prev('draft-B2', { photos: ['x'] });
  await setSt(895004, 'preview', d);
  await send(cb(895004, 'pub:no:draft-A2'));
  assert.deepEqual((await st(895004)).data, d); assert.equal((await st(895004)).step, 'preview');
  await send(cb(895004, 'pub:ok:draft-A2'));
  assert.equal(await listingsOf(u.id), 0, 'другой черновик не опубликован');
  assert.deepEqual((await st(895004)).data, d);
  // актуальная отмена работает
  await send(cb(895004, 'pub:no:draft-B2'));
  assert.equal(await st(895004), undefined);
  assert.ok(texts(895004).includes('Отменено.')); assert.ok(noKb() >= 1);
  await send(cb(895004, 'pub:no:draft-B2'));              // повтор
  assert.equal(await listingsOf(u.id), 0);
});

test('старая отмена/отправка при активном вводе цены: запрос цены не прерывается', async () => {
  const a = await mkUser(895005);
  const id = await createCarListing(a.id, car({ model: 'np', priceDay: 15000 })); await approveListing(id, admin.user.id);
  await send(cb(895005, `price:${id}`));
  const before = await st(895005);
  assert.equal(before.step, 'new_price');
  await send(cb(895005, 'pub:no:draft-old')); await send(cb(895005, 'pub:ok:draft-old')); await send(cb(895005, 'pub:no')); await send(cb(895005, 'pub:ok'));
  assert.deepEqual(await st(895005), before);
  assert.equal(await listingsOf(a.id), 1);
  await send(text(895005, '16000'));
  assert.equal((await q('SELECT price_day FROM listings WHERE id=$1', [id]))[0].price_day, 16000);
});

test('старые callback без draftId (pub:ok / pub:no): состояние не меняется, объявление не создаётся; актуальный preview показывается заново с новыми кнопками', async () => {
  const u = await mkUser(895006);
  const d = prev('draft-cur', { photos: ['f'] });
  await setSt(895006, 'preview', d);
  for (const old of ['pub:ok', 'pub:no']) {
    calls.length = 0;
    await send(cb(895006, old));
    assert.equal(calls.filter((c) => c.method === 'answerCallbackQuery').at(-1)!.payload.text, STALE);
    assert.deepEqual((await st(895006)).data, d); assert.equal((await st(895006)).step, 'preview');
    assert.equal(await listingsOf(u.id), 0);
    const re = calls.find((c) => c.method === 'sendPhoto')!;
    assert.deepEqual(re.payload.reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data), ['pub:ok:draft-cur', 'pub:no:draft-cur']);
    assert.ok(noKb() >= 1, 'у старого сообщения кнопки убраны');
  }
  // без preview: ничего не ломается и ничего не показывается
  await q('DELETE FROM bot_state WHERE tg_id=895006'); calls.length = 0;
  await send(cb(895006, 'pub:ok'));
  assert.equal(to(895006, 'sendPhoto').length + to(895006, 'sendMessage').length, 0);
  // после чего новое нажатие по свежим кнопкам продолжает старый черновик
  await setSt(895006, 'preview', d);
  await send(cb(895006, 'pub:ok:draft-cur'));
  assert.equal(await listingsOf(u.id), 1);
});

test('черновик старой версии без draftId в preview: показывается с присвоенным идентификатором и публикуется', async () => {
  const u = await mkUser(895007);
  const d: any = prev('x', { photos: ['f'] }); delete d.draftId;
  await setSt(895007, 'preview', d);
  await send(cb(895007, 'pub:ok'));
  const id = (await st(895007)).data.draftId;
  assert.match(id, /^[0-9a-f-]{36}$/);
  await send(cb(895007, `pub:ok:${id}`));
  assert.equal(await listingsOf(u.id), 1);
});

test('ошибка Telegram при показе предпросмотра: черновик и фото сохраняются, «Готово» можно нажать снова', async () => {
  const u = await mkUser(895008);
  await setSt(895008, 'photos', { make: 'Kia', model: 'Rio', year: 2020, citySlug: 'almaty', priceDay: 12000, draftId: 'draft-tg', photos: ['p1', 'p2'], photoMsgs: [1, 2], photoMgs: [null, null] });
  failSend = /Предпросмотр:/;
  await send(text(895008, '✅ Готово'));
  assert.ok(texts(895008).some((t) => /Не удалось показать предпросмотр/.test(t)));
  let s = await st(895008);
  assert.equal(s.step, 'photos'); assert.deepEqual(s.data.photos, ['p1', 'p2']); assert.equal(s.data.draftId, 'draft-tg');
  failSend = null; calls.length = 0;
  await send(text(895008, '✅ Готово'));
  s = await st(895008);
  assert.equal(s.step, 'preview');
  assert.deepEqual(to(895008, 'sendPhoto').at(-1)!.payload.reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data), ['pub:ok:draft-tg', 'pub:no:draft-tg']);
  await send(cb(895008, 'pub:ok:draft-tg'));
  assert.equal(await listingsOf(u.id), 1);
  assert.equal((await q('SELECT count(*)::int n FROM photos WHERE listing_id=(SELECT id FROM listings WHERE owner_id=$1)', [u.id]))[0].n, 2);
});

test('предпросмотр в состоянии preview можно получить повторно любым текстом; «Готово» не дублирует его', async () => {
  await mkUser(895009);
  await setSt(895009, 'preview', prev('draft-re', { photos: ['f'] }));
  await send(text(895009, '✅ Готово'));
  assert.equal(to(895009, 'sendPhoto').length, 0);
  assert.match(texts(895009).at(-1)!, /Предпросмотр уже сформирован/);
  await send(text(895009, 'где предпросмотр?'));
  assert.equal(to(895009, 'sendPhoto').length, 1);
});

test('сбой публикации: черновик возвращается, повторное нажатие тех же кнопок снова работает; кнопки не убираются до успеха', async () => {
  const u = await mkUser(895010);
  await setSt(895010, 'preview', prev('draft-fail', { citySlug: 'nowhere' }));
  await send(cb(895010, 'pub:ok:draft-fail'));
  assert.equal((await st(895010)).step, 'preview'); assert.equal(noKb(), 0);
  await q(`UPDATE bot_state SET data=jsonb_set(data,'{citySlug}','"almaty"') WHERE tg_id=895010`);
  await send(cb(895010, 'pub:ok:draft-fail'));
  assert.equal(await listingsOf(u.id), 1);
});
