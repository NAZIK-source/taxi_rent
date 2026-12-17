import './env.js';
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { pool, q } from '../src/db.js';
import { config } from '../src/config.js';
import { createBot } from '../src/bot/bot.js';
import { bootstrapAdmins } from '../src/services/adminAuth.js';
import { approveListing } from '../src/services/moderation.js';
import { FREE_PHOTO_LIMIT, photoLimit, PhotoLimitError } from '../src/services/photoLimit.js';
import { addPhoto, createCarListing, createCarListingEx, upsertTelegramUser } from '../src/services/listings.js';
import { car, fakeApi, makeAdmin, resetDb } from './helpers.js';

// ---------- имитация Telegram (сеть не используется) ----------
const ADMIN_TG = 890001;
let mid = 9000, uid = 1, msgId = 1000;
const calls: { method: string; payload: any }[] = [];
let failEdit = false;
const bot = createBot('123456:FAKE_TOKEN_FOR_TESTS');
(bot as any).botInfo = { id: 1, is_bot: true, first_name: 'T', username: 'tr_bot', can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false };
bot.api.config.use(async (_p, method, payload: any) => {
  calls.push({ method, payload });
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
beforeEach(async () => { calls.length = 0; failEdit = false; await q('DELETE FROM channel_jobs'); await q('DELETE FROM channel_posts'); });
after(async () => { await pool.end(); });


const OWN = 891001;
const photoUpd = (id: number, fileId: string, mg?: string, mid?: number) => ({ update_id: uid++, message: { message_id: mid ?? msgId++, date: 0, chat: chat(id), from: from(id),
  photo: [{ file_id: fileId + '_s', file_unique_id: 'u' + fileId, width: 90, height: 90 }, { file_id: fileId, file_unique_id: 'u' + fileId, width: 1280, height: 960 }], ...(mg ? { media_group_id: mg } : {}) } });
const draft = async (tg: number, extra: object = {}) => {
  await q(`INSERT INTO bot_state (tg_id, step, data) VALUES ($1,'photos',$2) ON CONFLICT (tg_id) DO UPDATE SET step='photos', data=$2`,
    [tg, { make: 'Toyota', model: 'Camry', year: 2020, citySlug: 'almaty', priceDay: 15000, draftId: 'd-' + tg, ...extra }]);
};
const stPhotos = async (tg: number) => (await q(`SELECT data FROM bot_state WHERE tg_id=$1`, [tg]))[0]?.data?.photos ?? [];
const texts = (tg: number) => to(tg).filter((c) => c.method === 'sendMessage' || c.method === 'editMessageText').map((c) => String(c.payload.text));

test('константа лимита = 3, единая для бота и сервера', () => {
  assert.equal(FREE_PHOTO_LIMIT, 3);
  assert.equal(photoLimit(), 3);
  assert.equal(photoLimit({ listingId: 1 }), 3);
});

test('бот: запрос фото — «до 3», без упоминания 8 и платных функций', async () => {
  await q(`INSERT INTO bot_state (tg_id, step, data) VALUES ($1,'terms',$2) ON CONFLICT (tg_id) DO UPDATE SET step='terms', data=$2`, [OWN, { make: 'T', model: 'C', year: 2020 }]);
  await send(text(OWN, '-'));
  const t = texts(OWN).at(-1)!;
  assert.equal(t, '📷 Фотографии автомобиля\n\nДобавьте до 3 фотографий.\nПервая фотография станет главной.');
  assert.doesNotMatch(t, /8|плат|тариф|подписк/i);
});

test('1, 2, 3 фото по одной; четвёртая не добавляется, первые три целы', async () => {
  await draft(OWN);
  await send(photoUpd(OWN, 'A')); assert.equal(texts(OWN).at(-1), '✅ Добавлено фотографий: 1 из 3');
  await send(photoUpd(OWN, 'B')); assert.equal(texts(OWN).at(-1), '✅ Добавлено фотографий: 2 из 3');
  await send(photoUpd(OWN, 'C')); assert.equal(texts(OWN).at(-1), '✅ Добавлено 3 из 3 фотографий.\nНажмите «Готово», чтобы продолжить.');
  await send(photoUpd(OWN, 'D'));
  assert.match(texts(OWN).at(-1)!, /Лимит — 3 из 3.*не добавлена, первые 3 сохранены/s);
  assert.deepEqual(await stPhotos(OWN), ['A', 'B', 'C']);
  const kb = to(OWN, 'sendMessage').at(-1)!.payload.reply_markup;
  assert.ok(JSON.stringify(kb).includes('✅ Готово'));
  await send(photoUpd(OWN, 'A'));                         // повтор той же фотографии игнорируется
  assert.deepEqual(await stPhotos(OWN), ['A', 'B', 'C']);
});

test('альбом из 5: принято первые 3, одно сообщение-итог, порядок и отсутствие дублей', async () => {
  await draft(OWN + 1);
  const base = 5000;
  for (let i = 0; i < 5; i++) await send(photoUpd(OWN + 1, 'P' + i, 'mg1', base + i));
  assert.deepEqual(await stPhotos(OWN + 1), ['P0', 'P1', 'P2']);
  assert.equal(to(OWN + 1, 'sendMessage').length, 1, 'одно сообщение на весь альбом');
  const last = texts(OWN + 1).at(-1)!;
  assert.match(last, /Добавлено 3 из 3 фотографий/);
  assert.match(last, /принято первых: 3, не добавлено: 2 \(лимит 3\)/);
  assert.match(last, /Нажмите «Готово»/);
});

test('альбом приходит параллельно и вперемешку: ровно 3, без дублей, порядок по message_id, один итог', async () => {
  const tg = OWN + 2;
  await draft(tg);
  const ids = [4, 2, 5, 1, 3];
  await Promise.all(ids.map((i) => send(photoUpd(tg, 'Q' + i, 'mg2', 7000 + i))));
  const ph: string[] = await stPhotos(tg);
  assert.equal(ph.length, 3);
  assert.equal(new Set(ph).size, 3);
  const nums = ph.map((x) => Number(x.slice(1)));
  assert.deepEqual(nums, [...nums].sort((a, b) => a - b), 'порядок по message_id');
  assert.equal(to(tg, 'sendMessage').length, 1);
  const st = (await q(`SELECT data FROM bot_state WHERE tg_id=$1`, [tg]))[0].data;
  assert.equal(st.album.ok, 3); assert.equal(st.album.no, 2);
  // итоговый текст соответствует итоговым счётчикам
  assert.match(texts(tg).at(-1)!, /принято первых: 3, не добавлено: 2/);
});

test('параллельные одиночные фото (без альбома): не больше 3', async () => {
  const tg = OWN + 3;
  await draft(tg);
  await Promise.all(Array.from({ length: 10 }, (_, i) => send(photoUpd(tg, 'R' + i))));
  assert.equal((await stPhotos(tg)).length, 3);
  assert.equal(new Set(await stPhotos(tg)).size, 3);
});

test('фото в альбоме после 1–2 уже добавленных: добирает до 3', async () => {
  const tg = OWN + 4;
  await draft(tg, { photos: ['X1'], photoMsgs: [1] });
  for (let i = 0; i < 4; i++) await send(photoUpd(tg, 'Y' + i, 'mg3', 8000 + i));
  assert.deepEqual(await stPhotos(tg), ['X1', 'Y0', 'Y1']);
  assert.match(texts(tg).at(-1)!, /Добавлено 3 из 3.*принято первых: 2, не добавлено: 2/s);
});

test('два альбома подряд: у каждого свой итог', async () => {
  const tg = OWN + 5;
  await draft(tg);
  await send(photoUpd(tg, 'S0', 'mgA', 9001)); await send(photoUpd(tg, 'S1', 'mgA', 9002));
  await send(photoUpd(tg, 'T0', 'mgB', 9003)); await send(photoUpd(tg, 'T1', 'mgB', 9004));
  assert.deepEqual(await stPhotos(tg), ['S0', 'S1', 'T0']);
  assert.equal(to(tg, 'sendMessage').length, 2);
});

test('фото вне шага «фото» игнорируются; Готово: старый черновик с >3 фото не теряется, берутся первые 3', async () => {
  const tg = OWN + 6;
  await q(`DELETE FROM bot_state WHERE tg_id=$1`, [tg]);
  await send(photoUpd(tg, 'Z'));
  assert.equal(to(tg).length, 0);
  await draft(tg, { photos: ['1', '2', '3', '4', '5'], photoMsgs: [1, 2, 3, 4, 5] });
  await send(photoUpd(tg, 'N'));                          // ещё одно — лимит уже превышен, не добавляется
  assert.equal((await stPhotos(tg)).length, 5, 'существующее не обрезается при добавлении');
  assert.match(texts(tg).at(-1)!, /Лимит/);
  await send(text(tg, '✅ Готово'));
  assert.ok(texts(tg).some((t) => /войдут первые 3/.test(t)));
  assert.deepEqual(await stPhotos(tg), ['1', '2', '3']);
});

test('сервер: createCarListingEx отклоняет >3 фото и ничего не создаёт; 3 фото — можно', async () => {
  const o = await upsertTelegramUser({ id: 891100, username: 'u891100', name: 'U' });
  const before = (await q('SELECT count(*)::int n FROM listings WHERE owner_id=$1', [o.id]))[0].n;
  await assert.rejects(() => createCarListingEx(o.id, car({ model: 'p4' }), { photoFileIds: ['a', 'b', 'c', 'd'] }), PhotoLimitError);
  assert.equal((await q('SELECT count(*)::int n FROM listings WHERE owner_id=$1', [o.id]))[0].n, before);
  const r = await createCarListingEx(o.id, car({ model: 'p3' }), { photoFileIds: ['a', 'b', 'c'] });
  assert.equal((await q('SELECT count(*)::int n FROM photos WHERE listing_id=$1', [r.id]))[0].n, 3);
});

test('сервер: addPhoto — лимит, параллельные вызовы, существующие фото не трогаются', async () => {
  const o = await upsertTelegramUser({ id: 891101, username: 'u891101', name: 'U' });
  const id = await createCarListing(o.id, car({ model: 'ap' }));
  const rs = await Promise.all(Array.from({ length: 8 }, (_, i) => addPhoto(id, 'F' + i)));
  assert.equal(rs.filter(Boolean).length, 3);
  const rows = await q('SELECT position FROM photos WHERE listing_id=$1 ORDER BY position', [id]);
  assert.deepEqual(rows.map((r: any) => r.position), [0, 1, 2]);
  assert.equal(await addPhoto(id, 'X'), false);
  assert.equal(await addPhoto(999999, 'X'), false);
  // существующее объявление с 5 фото (создано до лимита): ничего не удаляется, новое не добавляется
  const old = await createCarListing(o.id, car({ model: 'legacy' }));
  for (let i = 0; i < 5; i++) await q('INSERT INTO photos (listing_id, tg_file_id, position) VALUES ($1,$2,$3)', [old, 'L' + i, i]);
  assert.equal(await addPhoto(old, 'N'), false);
  assert.equal((await q('SELECT count(*)::int n FROM photos WHERE listing_id=$1', [old]))[0].n, 5);
});

test('публикация из бота: 3 фото сохраняются в объявлении, главное — первое', async () => {
  const tg = 891102;
  const u = await upsertTelegramUser({ id: tg, username: 'u891102', name: 'U' });
  await q('UPDATE users SET phone=$2 WHERE id=$1', [u.id, '+77015550002']);
  await draft(tg);
  for (const f of ['M1', 'M2', 'M3', 'M4']) await send(photoUpd(tg, f));
  const r = await createCarListingEx(u.id, car({ model: 'pub' }), { photoFileIds: (await stPhotos(tg)) });
  assert.deepEqual((await q('SELECT tg_file_id FROM photos WHERE listing_id=$1 ORDER BY position', [r.id])).map((x: any) => x.tg_file_id), ['M1', 'M2', 'M3']);
});

// ---------- ЗАДАЧА 2: устаревшая отмена цены ----------
const mkL = async (tg: number, model: string) => {
  const o = await upsertTelegramUser({ id: tg, username: 'u' + tg, name: 'U' });
  const id = await createCarListing(o.id, car({ model, priceDay: 15000 }));
  await approveListing(id, admin.user.id);
  return { o, id };
};

test('отмена цены: старая кнопка не отменяет новый ввод того же объявления', async () => {
  const { o, id } = await mkL(892001, 'cancel-old');
  await send(cb(892001, `price:${id}`));
  const p1 = mid;                                                    // id сообщения-запроса (мок увеличивает mid)
  await send(cb(892001, `price:${id}`));
  const p2 = mid;
  assert.notEqual(p1, p2);
  assert.equal((await q(`SELECT data->>'promptMsg' p FROM bot_state WHERE tg_id=892001`))[0].p, String(p2));
  assert.ok(calls.some((c) => c.method === 'editMessageReplyMarkup' && c.payload.message_id === p1), 'у старого запроса снята кнопка');
  await send(cb(892001, `pc:${id}`, p1));                            // старая «Отмена»
  assert.match(lastAnswer().text, /неактуально/);
  assert.equal((await q(`SELECT count(*)::int n FROM bot_state WHERE tg_id=892001 AND step='new_price'`))[0].n, 1, 'новый ввод жив');
  await send(text(892001, '16100'));
  assert.equal((await row(id)).price_day, 16100);
});

test('отмена цены: актуальная кнопка работает, повторная — нет; ввод после отмены цену не меняет', async () => {
  const { id } = await mkL(892002, 'cancel-ok');
  await send(cb(892002, `price:${id}`));
  const p = mid;
  await send(cb(892002, `pc:${id}`, p));
  assert.equal(lastAnswer().text, 'Отменено');
  await send(cb(892002, `pc:${id}`, p));
  assert.match(lastAnswer().text, /неактуально/);
  await send(text(892002, '19999'));
  assert.equal((await row(id)).price_day, 15000);
});

test('отмена цены: переключение между объявлениями — старая отмена не трогает новый ввод, цена применяется к нужному объявлению', async () => {
  const a = await mkL(892003, 'sw-a');
  const bId = await createCarListing(a.o.id, car({ model: 'sw-b', priceDay: 20000 }));
  await approveListing(bId, admin.user.id);
  await send(cb(892003, `price:${a.id}`)); const pa = mid;
  await send(cb(892003, `price:${bId}`)); const pb = mid;
  await send(cb(892003, `pc:${a.id}`, pa));                          // отмена запроса по A
  assert.match(lastAnswer().text, /неактуально/);
  await send(cb(892003, `pc:${bId}`, pa));                           // id B, но сообщение A — тоже не подходит
  assert.match(lastAnswer().text, /неактуально/);
  assert.equal((await q(`SELECT count(*)::int n FROM bot_state WHERE tg_id=892003 AND step='new_price'`))[0].n, 1);
  await send(text(892003, '17000'));
  assert.equal((await row(bId)).price_day, 17000);
  assert.equal((await row(a.id)).price_day, 15000, 'цена не применилась к другому объявлению');
  void pb;
});

test('отмена цены: чужая «Отмена» не затрагивает состояние другого пользователя', async () => {
  const { id } = await mkL(892004, 'cancel-foreign');
  await send(cb(892004, `price:${id}`)); const p = mid;
  await send(cb(892005, `pc:${id}`, p));
  assert.match(lastAnswer().text, /неактуально/);
  assert.equal((await q(`SELECT count(*)::int n FROM bot_state WHERE tg_id=892004 AND step='new_price'`))[0].n, 1);
});

test('смена цены: сбой не затирает новый ввод; параллельные «открыть цену» и ввод не смешивают объявления', async () => {
  const a = await mkL(892006, 'race-a');
  const bId = await createCarListing(a.o.id, car({ model: 'race-b', priceDay: 20000 }));
  await approveListing(bId, admin.user.id);
  await send(cb(892006, `price:${a.id}`));
  await Promise.all([send(cb(892006, `price:${bId}`)), send(text(892006, '18000'))]);
  const pa = (await row(a.id)).price_day, pb = (await row(bId)).price_day;
  // цена применена не более чем к одному объявлению и только к тому, чей запрос был актуален в момент ввода
  assert.ok((pa === 15000 && pb === 20000) || (pa === 18000 && pb === 20000) || (pa === 15000 && pb === 18000), `${pa}/${pb}`);
});
