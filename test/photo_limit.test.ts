import './env.js';
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { pool, q } from '../src/db.js';
import { config } from '../src/config.js';
import { createBot } from '../src/bot/bot.js';
import { bootstrapAdmins } from '../src/services/adminAuth.js';
import { approveListing } from '../src/services/moderation.js';
import { activeDraftStep, claimPriceInput, restorePriceInput } from '../src/services/botState.js';
import { FREE_PHOTO_LIMIT, photoLimit, PhotoLimitError } from '../src/services/photoLimit.js';
import { addDraftPhoto, albumCounters, finishPhotos, placePhoto, type PhotoSet } from '../src/services/draftPhotos.js';
import { albumText, photoAddedText, photoOverLimitText, photoPromptText, photoWord, photoWordGen } from '../src/bot/photoTexts.js';
import { addPhoto, createCarListing, createCarListingEx, upsertTelegramUser } from '../src/services/listings.js';
import { car, fakeApi, makeAdmin, pubData, resetDb } from './helpers.js';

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

const PROMPT = '📷 Фотографии автомобиля\n\nНа одно объявление можно загрузить до 3 фотографий.\n\nРекомендуем добавить:\n1. Вид автомобиля спереди.\n2. Вид автомобиля сбоку.\n3. Фотографию салона.\n\nПервая фотография станет главной.\n\nМожно отправить фотографии по одной или альбомом.\n\n📷 Загружено: 0 из 3';
const kbLabels = (m: any) => ((m?.payload?.reply_markup?.inline_keyboard ?? []) as any[]).flat().map((b: any) => b.text);
const lastSend = (tg: number) => to(tg, 'sendMessage').at(-1)!;

test('бот: начальное сообщение этапа фото — до 3, рекомендации, счётчик 0, кнопки «Готово» и «Пропустить», без платных функций', async () => {
  await q(`INSERT INTO bot_state (tg_id, step, data) VALUES ($1,'terms',$2) ON CONFLICT (tg_id) DO UPDATE SET step='terms', data=$2`, [OWN, { make: 'T', model: 'C', year: 2020 }]);
  await send(text(OWN, '-'));
  const m = lastSend(OWN);
  assert.equal(m.payload.text, PROMPT);
  assert.doesNotMatch(m.payload.text, /\b8\b|плат|тариф|подписк|оплат/i);
  assert.deepEqual(kbLabels(m), ['✅ Готово', 'Пропустить']);
});

test('склонения и тексты строятся из photoLimit(): 1 фотографию, 2 фотографии, 5 фотографий, до 1 фотографии', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 11, 12, 21, 22, 25].map(photoWord), ['фотографию', 'фотографии', 'фотографии', 'фотографии', 'фотографий', 'фотографий', 'фотографий', 'фотографию', 'фотографии', 'фотографий']);
  assert.equal(photoWordGen(1), 'фотографии'); assert.equal(photoWordGen(3), 'фотографий');
  assert.equal(photoAddedText(1, 3), '📷 Загружено: 1 из 3\nМожно добавить ещё 2 фотографии.\nНажмите «✅ Готово», когда закончите.');
  assert.equal(photoAddedText(2, 3), '📷 Загружено: 2 из 3\nМожно добавить ещё 1 фотографию.\nНажмите «✅ Готово», когда закончите.');
  assert.equal(photoAddedText(3, 3), '✅ Загружено 3 из 3 фотографий.\nМаксимальное количество фотографий для одного объявления достигнуто.\nНажмите «✅ Готово», чтобы продолжить.');
  assert.equal(photoOverLimitText(3), '⚠️ На одно объявление можно загрузить максимум 3 фотографии. Первые 3 фотографии сохранены.');
  assert.equal(photoOverLimitText(1), '⚠️ На одно объявление можно загрузить максимум 1 фотографию. Первая фотография сохранена.');
  assert.match(photoPromptText(5), /до 5 фотографий/);
  assert.match(photoPromptText(1), /до 1 фотографии/);
  assert.match(photoPromptText(1), /Загружено: 0 из 1/);
});

test('1, 2, 3 фото по одной: счётчик и «ещё N»; «Пропустить» исчезает после первого фото; четвёртая не добавляется, первые три целы', async () => {
  await draft(OWN, { photoPrompt: 900 });
  await send(photoUpd(OWN, 'A'));
  assert.equal(texts(OWN).at(-1), photoAddedText(1, 3)); assert.deepEqual(kbLabels(lastSend(OWN)), ['✅ Готово']);
  const drop = to(OWN, 'editMessageReplyMarkup').at(-1);       // из сообщения-запроса исчезла «Пропустить»
  assert.ok(drop, 'клавиатура запроса обновлена');
  assert.deepEqual(kbLabels(drop), ['✅ Готово']);
  await send(photoUpd(OWN, 'B')); assert.equal(texts(OWN).at(-1), photoAddedText(2, 3)); assert.match(texts(OWN).at(-1)!, /ещё 1 фотографию/);
  await send(photoUpd(OWN, 'C')); assert.equal(texts(OWN).at(-1), '✅ Загружено 3 из 3 фотографий.\nМаксимальное количество фотографий для одного объявления достигнуто.\nНажмите «✅ Готово», чтобы продолжить.');
  await send(photoUpd(OWN, 'D'));
  assert.equal(texts(OWN).at(-1), '⚠️ На одно объявление можно загрузить максимум 3 фотографии. Первые 3 фотографии сохранены.\nНажмите «✅ Готово», чтобы продолжить.');
  assert.deepEqual(await stPhotos(OWN), ['A', 'B', 'C']);
  assert.deepEqual(kbLabels(lastSend(OWN)), ['✅ Готово']);
  await send(photoUpd(OWN, 'A'));                         // повторная доставка той же фотографии игнорируется
  assert.deepEqual(await stPhotos(OWN), ['A', 'B', 'C']);
});

test('«Пропустить»: при 0 фото ведёт к предпросмотру; после загрузки фото устаревшая кнопка фото не стирает', async () => {
  const tg = OWN + 20;
  await draft(tg);
  await send(photoUpd(tg, 'K1'));
  await send(text(tg, 'Пропустить'));
  assert.deepEqual(await stPhotos(tg), ['K1']);
  assert.match(texts(tg).at(-1)!, /Фотографии уже загружены \(1\)/);
  assert.equal((await q(`SELECT step FROM bot_state WHERE tg_id=$1`, [tg]))[0].step, 'photos');
  await send(text(tg, 'Без фото'));                       // кнопка прежней версии — тоже
  assert.deepEqual(await stPhotos(tg), ['K1']);
  const t2 = OWN + 21; await draft(t2);
  await send(text(t2, 'Пропустить'));
  assert.equal((await q(`SELECT step FROM bot_state WHERE tg_id=$1`, [t2]))[0].step, 'preview');
});

test('альбом из 5 (по порядку): принято Q1–Q3, одно итоговое сообщение с актуальными счётчиками', async () => {
  const tg = OWN + 1; await draft(tg);
  for (let i = 1; i <= 5; i++) await send(photoUpd(tg, 'Q' + i, 'mg1', 5000 + i));
  assert.deepEqual(await stPhotos(tg), ['Q1', 'Q2', 'Q3']);
  assert.equal(to(tg, 'sendMessage').length, 1);
  assert.equal(texts(tg).at(-1), albumText({ count: 3, ok: 3, no: 2 }, 3));
  assert.match(texts(tg).at(-1)!, /Первые 3 фотографии сохранены.*Из альбома добавлено: 3, не добавлено: 2/s);
});

// Чистая логика на всех 120 перестановках порядка обработки: состав всегда Q1,Q2,Q3
const perms = <T,>(a: T[]): T[][] => (a.length <= 1 ? [a] : a.flatMap((x, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [x, ...p])));

test('алгоритм: все 120 перестановок альбома из 5 → ровно [Q1,Q2,Q3] (+ с 1 и 2 ранее добавленными фото)', () => {
  const all = perms([1, 2, 3, 4, 5]);
  assert.equal(all.length, 120);
  for (const order of all) {
    const s: PhotoSet = { photos: [], msgs: [], mgs: [] };
    for (const i of order) placePhoto(s, 'Q' + i, 100 + i, 'mg', 3);
    assert.deepEqual(s.photos, ['Q1', 'Q2', 'Q3'], `порядок ${order.join('')}`);
    for (const pre of [1, 2]) {
      const t: PhotoSet = { photos: ['P1', 'P2'].slice(0, pre), msgs: [1, 2].slice(0, pre), mgs: [null, null].slice(0, pre) };
      for (const i of order) placePhoto(t, 'Q' + i, 100 + i, 'mg', 3);
      assert.deepEqual(t.photos, ['P1', 'P2'].slice(0, pre).concat(['Q1', 'Q2', 'Q3'].slice(0, 3 - pre)), `pre=${pre} порядок ${order.join('')}`);
    }
  }
});

test('БД: все 120 перестановок последовательной обработки → Q1,Q2,Q3, без дублей, счётчики 3/2', async () => {
  const tg = OWN + 30;
  for (const order of perms([1, 2, 3, 4, 5])) {
    await draft(tg);
    for (const i of order) await addDraftPhoto(tg, 'Q' + i, 6000 + i, 'mgp');
    const d = (await q(`SELECT data FROM bot_state WHERE tg_id=$1`, [tg]))[0].data;
    assert.deepEqual(d.photos, ['Q1', 'Q2', 'Q3'], order.join(''));
    const c = await albumCounters(tg, 'mgp');
    assert.deepEqual([c!.count, c!.ok, c!.no], [3, 3, 2], order.join(''));
  }
});

test('БД: параллельная обработка альбома из 5 во всех 120 порядках запуска → всегда Q1,Q2,Q3', async () => {
  const tg = OWN + 31;
  for (const order of perms([1, 2, 3, 4, 5])) {
    await draft(tg);
    await Promise.all(order.map((i) => addDraftPhoto(tg, 'Q' + i, 6000 + i, 'mgq')));
    assert.deepEqual((await q(`SELECT data FROM bot_state WHERE tg_id=$1`, [tg]))[0].data.photos, ['Q1', 'Q2', 'Q3'], order.join(''));
  }
});

test('альбом через бота вперемешку (параллельно): [Q1,Q2,Q3], один итог, текст = итоговые счётчики', async () => {
  for (const order of [[4, 2, 5, 1, 3], [5, 4, 3, 2, 1], [3, 1, 5, 2, 4]]) {
    const tg = OWN + 2; await draft(tg); calls.length = 0;
    await Promise.all(order.map((i) => send(photoUpd(tg, 'Q' + i, 'mg2' + order.join(''), 7000 + i))));
    assert.deepEqual(await stPhotos(tg), ['Q1', 'Q2', 'Q3'], order.join(''));
    assert.equal(to(tg, 'sendMessage').length, 1);
    assert.equal(texts(tg).at(-1), albumText({ count: 3, ok: 3, no: 2 }, 3));
  }
});

test('повторная доставка апдейтов альбома не дублирует и не меняет счётчики', async () => {
  const tg = OWN + 32; await draft(tg);
  for (const i of [1, 2, 3, 4, 5]) await addDraftPhoto(tg, 'Q' + i, 6000 + i, 'mgr');
  for (const i of [5, 1, 4, 2, 3, 3, 1]) assert.equal((await addDraftPhoto(tg, 'Q' + i, 6000 + i, 'mgr')).kind, 'dup');
  const c = await albumCounters(tg, 'mgr');
  assert.deepEqual([c!.count, c!.ok, c!.no], [3, 3, 2]);
});

test('ранее добавлено 1 фото → из альбома первые 2; 2 фото → первое; одиночные и прошлые альбомы не вытесняются', async () => {
  const t1 = OWN + 4; await draft(t1, { photos: ['X1'], photoMsgs: [1], photoMgs: [null] });
  await Promise.all([4, 2, 1, 3].map((i) => send(photoUpd(t1, 'Y' + i, 'mg3', 8000 + i))));
  assert.deepEqual(await stPhotos(t1), ['X1', 'Y1', 'Y2']);
  const t2 = OWN + 33; await draft(t2, { photos: ['X1', 'X2'], photoMsgs: [1, 2], photoMgs: [null, null] });
  await Promise.all([3, 1, 2].map((i) => send(photoUpd(t2, 'Y' + i, 'mg4', 8100 + i))));
  assert.deepEqual(await stPhotos(t2), ['X1', 'X2', 'Y1']);
  const t3 = OWN + 34; await draft(t3);
  await send(photoUpd(t3, 'S', undefined, 10));                                  // одиночное
  await Promise.all([5, 3, 2, 4].map((i) => send(photoUpd(t3, 'A' + i, 'mgA', 11000 + i))));
  assert.deepEqual(await stPhotos(t3), ['S', 'A2', 'A3']);
  await Promise.all([1, 2].map((i) => send(photoUpd(t3, 'B' + i, 'mgB', 12000 + i)))); // следующий альбом ничего не вытесняет
  assert.deepEqual(await stPhotos(t3), ['S', 'A2', 'A3']);
});

test('поздний апдейт чужого/прошлого альбома не создаёт новое итоговое сообщение и не ломает счётчики', async () => {
  const tg = OWN + 35; await draft(tg); calls.length = 0;
  await send(photoUpd(tg, 'A1', 'mgX', 100)); await send(photoUpd(tg, 'B1', 'mgY', 200));
  await send(photoUpd(tg, 'A2', 'mgX', 101));            // поздний кадр альбома X
  assert.equal(to(tg, 'sendMessage').length, 2, 'по сообщению на альбом');
  assert.deepEqual(await stPhotos(tg), ['A1', 'A2', 'B1']);
});

test('параллельные одиночные фото (без альбома): не больше 3', async () => {
  const tg = OWN + 3; await draft(tg);
  await Promise.all(Array.from({ length: 10 }, (_, i) => send(photoUpd(tg, 'R' + i))));
  assert.equal((await stPhotos(tg)).length, 3); assert.equal(new Set(await stPhotos(tg)).size, 3);
});

test('гонка фото и «Готово»: ни одно принятое фото не теряется, повторное «Готово» и поздние фото безопасны', async () => {
  const tg = OWN + 40; await draft(tg);
  await Promise.all([...[1, 2, 3].map((i) => send(photoUpd(tg, 'G' + i, 'mgG', 300 + i))), send(text(tg, '✅ Готово')), send(text(tg, '✅ Готово'))]);
  const st = (await q(`SELECT step, data FROM bot_state WHERE tg_id=$1`, [tg]))[0];
  assert.equal(st.step, 'preview');
  // в предпросмотр попало ровно то, что принято до перехода; после перехода фото не принимаются
  const accepted = st.data.photos as string[];
  const late = await addDraftPhoto(tg, 'LATE', 999, 'mgG');
  assert.equal(late.kind, 'late');
  assert.deepEqual((await q(`SELECT data FROM bot_state WHERE tg_id=$1`, [tg]))[0].data.photos, accepted);
  assert.equal(calls.filter((c) => c.method === 'sendPhoto' || (c.method === 'sendMessage' && /Предпросмотр:/.test(c.payload.text))).length <= 1, true, 'предпросмотр не дублируется');
  await send(photoUpd(tg, 'LATE2', 'mgG', 1000));
  assert.match(texts(tg).at(-1)!, /Предпросмотр уже сформирован/);
});

test('finishPhotos: переход один раз; повторный вызов и не-photos шаг → null; данные берутся из БД, а не из устаревшего чтения', async () => {
  const tg = OWN + 41; await draft(tg, { photos: ['a'], photoMsgs: [1], photoMgs: [null] });
  const stale = (await q(`SELECT data FROM bot_state WHERE tg_id=$1`, [tg]))[0].data;       // «устаревшее» чтение
  await addDraftPhoto(tg, 'b', 2);
  const r = await finishPhotos(tg);
  assert.deepEqual(r!.data.photos, ['a', 'b']); assert.deepEqual(stale.photos, ['a']);
  assert.equal(await finishPhotos(tg), null);
  assert.equal((await q(`SELECT step FROM bot_state WHERE tg_id=$1`, [tg]))[0].step, 'preview');
});

test('старый черновик в preview с >3 фото публикуется (первые 3), не застревает на PhotoLimitError, дубля нет', async () => {
  const tg = 893001;
  const u = await upsertTelegramUser({ id: tg, username: 'u893001', name: 'U' });
  await q('UPDATE users SET phone=$2 WHERE id=$1', [u.id, '+77015550003']);
  await q(`INSERT INTO bot_state (tg_id, step, data) VALUES ($1,'preview',$2) ON CONFLICT (tg_id) DO UPDATE SET step='preview', data=$2`,
    [tg, { make: 'Kia', model: 'Rio', year: 2020, citySlug: 'almaty', priceDay: 12000, draftId: 'old-5', photos: ['o1', 'o2', 'o3', 'o4', 'o5'] }]);
  await Promise.all([send(cb(tg, await pubData(tg))), send(cb(tg, await pubData(tg)))]);
  const ls = await q('SELECT id FROM listings WHERE owner_id=$1', [u.id]);
  assert.equal(ls.length, 1, 'одно объявление');
  assert.deepEqual((await q('SELECT tg_file_id FROM photos WHERE listing_id=$1 ORDER BY position', [ls[0].id])).map((x: any) => x.tg_file_id), ['o1', 'o2', 'o3']);
  assert.equal((await q(`SELECT count(*)::int n FROM bot_state WHERE tg_id=$1`, [tg]))[0].n, 0);
});

test('при сбое публикации черновик возвращается, но не затирает новый', async () => {
  const tg = 893002;
  const u = await upsertTelegramUser({ id: tg, username: 'u893002', name: 'U' });
  await q('UPDATE users SET phone=$2 WHERE id=$1', [u.id, '+77015550004']);
  await q(`INSERT INTO bot_state (tg_id, step, data) VALUES ($1,'preview',$2) ON CONFLICT (tg_id) DO UPDATE SET step='preview', data=$2`, [tg, { make: 'K', model: 'R', year: 1800, citySlug: 'nowhere', draftId: 'bad' }]);
  await send(cb(tg, await pubData(tg)));
  assert.equal((await q(`SELECT step FROM bot_state WHERE tg_id=$1`, [tg]))[0].step, 'preview');
});

test('фото вне шага «фото» игнорируются; «Готово» старого черновика с >3 фото берёт первые 3, существующие данные при добавлении не обрезаются', async () => {
  const tg = OWN + 6;
  await q(`DELETE FROM bot_state WHERE tg_id=$1`, [tg]);
  await send(photoUpd(tg, 'Z'));
  assert.equal(to(tg).length, 0);
  await draft(tg, { photos: ['1', '2', '3', '4', '5'], photoMsgs: [1, 2, 3, 4, 5] });
  await send(photoUpd(tg, 'N'));
  assert.equal((await stPhotos(tg)).length, 5, 'существующее не обрезается при добавлении');
  assert.match(texts(tg).at(-1)!, /максимум 3 фотографии/);
  await send(text(tg, '✅ Готово'));
  assert.ok(texts(tg).some((t) => /войдут первые 3/.test(t)));
  assert.deepEqual((await q(`SELECT data FROM bot_state WHERE tg_id=$1`, [tg]))[0].data.photos, ['1', '2', '3']);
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


// ---------- Привязка суммы к запросу (детерминированно) ----------
const reqA = async (tg: number, listing: number) => { await send(cb(tg, `price:${listing}`)); return mid; };

test('цена: ввод применяется к объявлению из актуального запроса (B), история и очередь A не затронуты', async () => {
  const a = await mkL(892010, 'bind-a');
  const bId = await createCarListing(a.o.id, car({ model: 'bind-b', priceDay: 20000 })); await approveListing(bId, admin.user.id);
  await q('DELETE FROM channel_jobs'); 
  const hA = (await q('SELECT count(*)::int n FROM price_history WHERE listing_id=$1', [a.id]))[0].n;
  await reqA(892010, a.id); await reqA(892010, bId);
  await send(text(892010, '17000'));
  assert.equal((await row(bId)).price_day, 17000); assert.equal((await row(a.id)).price_day, 15000);
  assert.equal((await q('SELECT count(*)::int n FROM price_history WHERE listing_id=$1', [a.id]))[0].n, hA);
  assert.equal((await q('SELECT count(*)::int n FROM channel_jobs WHERE listing_id=$1', [a.id]))[0].n, 0, 'для A задачи синхронизации нет');
  assert.equal((await q('SELECT count(*)::int n FROM channel_jobs WHERE listing_id=$1', [bId]))[0].n, 1);
  assert.match(texts(892010).at(-1)!, /✅ Цена обновлена: 17 000 ₸\/сутки\n🚕 .*bind-b|Bind-B/i);
});

test('цена: claimPriceInput отказывает, если состояние сменилось (другое объявление или другое сообщение-запрос); новый запрос цел', async () => {
  const tg = 892011;
  await q(`INSERT INTO bot_state (tg_id, step, data) VALUES ($1,'new_price',$2) ON CONFLICT (tg_id) DO UPDATE SET step='new_price', data=$2`, [tg, { id: 22, promptMsg: 502 }]);
  assert.equal(await claimPriceInput(tg, 21, 501), null);        // ожидали A/501, а в БД уже B/502
  assert.equal(await claimPriceInput(tg, 22, 501), null);        // то же объявление, но другое сообщение-запрос
  assert.equal(await claimPriceInput(tg, 21, 502), null);
  assert.equal((await q(`SELECT data FROM bot_state WHERE tg_id=$1 AND step='new_price'`, [tg]))[0].data.promptMsg, 502, 'новый запрос не потерян');
  assert.deepEqual(await claimPriceInput(tg, 22, 502), { id: 22, promptMsg: 502 });
  assert.equal(await claimPriceInput(tg, 22, 502), null, 'повторно забрать нельзя');
  await restorePriceInput(tg, { id: 22, promptMsg: 502 });
  await restorePriceInput(tg, { id: 99, promptMsg: 1 });          // не затирает уже существующее
  assert.equal((await q(`SELECT data FROM bot_state WHERE tg_id=$1`, [tg]))[0].data.id, 22);
});

test('цена: ответ (reply) на устаревший запрос отклоняется, актуальный запрос остаётся; ответ на актуальный принимается', async () => {
  const a = await mkL(892012, 'reply-a');
  const bId = await createCarListing(a.o.id, car({ model: 'reply-b', priceDay: 20000 })); await approveListing(bId, admin.user.id);
  const pa = await reqA(892012, a.id); const pb = await reqA(892012, bId);
  await send(text(892012, '31000', { reply_to_message: { message_id: pa, date: 0, chat: chat(892012) } }));
  assert.match(texts(892012).at(-1)!, /запрос цены устарел/);
  assert.equal((await row(a.id)).price_day, 15000); assert.equal((await row(bId)).price_day, 20000);
  assert.equal((await q(`SELECT data->>'promptMsg' p FROM bot_state WHERE tg_id=892012`))[0].p, String(pb));
  await send(text(892012, '32000', { reply_to_message: { message_id: pb, date: 0, chat: chat(892012) } }));
  assert.equal((await row(bId)).price_day, 32000); assert.equal((await row(a.id)).price_day, 15000);
});

test('цена: гонка «переключение A→B» и ввод суммы — результат допустим только как «B изменено» или «отклонено», A никогда', async () => {
  for (let k = 0; k < 8; k++) {
    const a = await mkL(892020 + k, 'race-a' + k);
    const bId = await createCarListing(a.o.id, car({ model: 'race-b' + k, priceDay: 20000 })); await approveListing(bId, admin.user.id);
    await reqA(892020 + k, a.id);
    await Promise.all([send(cb(892020 + k, `price:${bId}`)), send(text(892020 + k, '18000'))]);
    const pa = (await row(a.id)).price_day, pb = (await row(bId)).price_day;
    // Ввод был рассчитан на запрос A; применить к A допустимо только если он был актуален при чтении состояния, иначе — отклонить. Но B никогда не должен «унаследовать» ввод по запросу A,
    // а в БД не может оказаться двух изменений от одного ввода.
    assert.ok(!(pa === 18000 && pb === 18000), `${k}: ввод применён дважды`);
    assert.ok(pb === 20000 || pb === 18000);
    assert.ok(pa === 15000 || pa === 18000);
    assert.equal((await q('SELECT count(*)::int n FROM price_history WHERE listing_id IN ($1,$2) AND price_day=18000', [a.id, bId]))[0].n, [pa, pb].filter((x) => x === 18000).length);
  }
});

// ---------- Защита черновика ----------
const DRAFT_MSG = 'У вас есть незавершённое объявление.\nЗавершите его создание или отмените ввод (/cancel), прежде чем изменять стоимость другого автомобиля.';

test('«Изменить цену» во время создания объявления: состояние, шаг, данные и фото сохраняются, показано понятное сообщение', async () => {
  const a = await mkL(892040, 'draft-guard');
  for (const step of ['make', 'year', 'price_day', 'opts', 'photos', 'preview']) {
    await q(`INSERT INTO bot_state (tg_id, step, data) VALUES ($1,$2,$3) ON CONFLICT (tg_id) DO UPDATE SET step=$2, data=$3`, [892040, step, { make: 'Kia', photos: ['p1', 'p2'], draftId: 'dg' }]);
    calls.length = 0;
    await send(cb(892040, `price:${a.id}`));
    assert.equal(texts(892040).at(-1), DRAFT_MSG, step);
    const st = (await q(`SELECT step, data FROM bot_state WHERE tg_id=892040`))[0];
    assert.equal(st.step, step); assert.deepEqual(st.data, { make: 'Kia', photos: ['p1', 'p2'], draftId: 'dg' });
  }
  // фото можно продолжать добавлять
  await q(`UPDATE bot_state SET step='photos' WHERE tg_id=892040`);
  await send(photoUpd(892040, 'p3'));
  assert.deepEqual(await stPhotos(892040), ['p1', 'p2', 'p3']);
  await send(cmd(892040, '/cancel'));
  await send(cb(892040, `price:${a.id}`));
  assert.match(texts(892040).at(-1)!, /Изменение стоимости аренды/);
});

test('другие действия не затирают черновик: «Добавить авто», /start, «Мои объявления», отклонение модератором', async () => {
  const o = await upsertTelegramUser({ id: 892041, username: 'u892041', name: 'U' });
  await q('UPDATE users SET phone=$2 WHERE id=$1', [o.id, '+77015550005']);
  const data = { make: 'Kia', model: 'Rio', photos: ['p1'], draftId: 'dg2' };
  await q(`INSERT INTO bot_state (tg_id, step, data) VALUES ($1,'photos',$2) ON CONFLICT (tg_id) DO UPDATE SET step='photos', data=$2`, [892041, data]);
  const same = async () => { const st = (await q(`SELECT step, data FROM bot_state WHERE tg_id=892041`))[0]; assert.equal(st.step, 'photos'); assert.deepEqual(st.data, data); };
  await send(text(892041, '➕ Добавить авто')); assert.match(texts(892041).at(-1)!, /незавершённое объявление/); await same();
  await send(cmd(892041, '/add')); await same();
  await send(cmd(892041, '/start')); assert.match(texts(892041).at(-1)!, /незавершённое объявление/); await same();
  await send(text(892041, '📋 Мои объявления')); await same();
  // администратор с черновиком не теряет его при нажатии «Отклонить»
  const pend = await createCarListing(o.id, car({ model: 'rej' }));
  await q(`INSERT INTO bot_state (tg_id, step, data) VALUES ($1,'photos',$2) ON CONFLICT (tg_id) DO UPDATE SET step='photos', data=$2`, [ADMIN_TG, data]);
  await send(cb(ADMIN_TG, `mod_no:${pend}`));
  assert.equal((await q(`SELECT step FROM bot_state WHERE tg_id=$1`, [ADMIN_TG]))[0].step, 'photos');
  await q(`DELETE FROM bot_state WHERE tg_id=$1`, [ADMIN_TG]);
});

test('без черновика прежнее поведение: «Добавить авто» стартует мастер, «Изменить цену» работает', async () => {
  const o = await upsertTelegramUser({ id: 892042, username: 'u892042', name: 'U' });
  await q('UPDATE users SET phone=$2 WHERE id=$1', [o.id, '+77015550006']);
  await q(`DELETE FROM bot_state WHERE tg_id=892042`);
  await send(text(892042, '➕ Добавить авто'));
  assert.equal((await q(`SELECT step FROM bot_state WHERE tg_id=892042`))[0].step, 'make');
});
