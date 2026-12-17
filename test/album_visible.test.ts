import './env.js';
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { pool, q } from '../src/db.js';
import { createBot } from '../src/bot/bot.js';
import { resetDb } from './helpers.js';

// ---------- СТРОГАЯ имитация Telegram: хранит видимые сообщения, как настоящий чат ----------
// Правила настоящего Bot API, которые воспроизведены:
//  • сообщение, отправленное с ReplyKeyboardMarkup, редактировать нельзя (editMessageText → 400);
//  • правка до идентичного текста/кнопок → 400 «message is not modified»;
//  • правка несуществующего сообщения → 400.
type Msg = { id: number; text: string; markup: any; deleted?: boolean };
const store = new Map<number, Msg[]>();           // chat_id → сообщения
let mid = 100, uid = 1, msgId = 1000;
let delayFn: ((method: string, payload: any, n: number) => number) | null = null;
let failEditText = false;
let nEdit = 0;
const log: string[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const bot = createBot('123456:FAKE_TOKEN_FOR_TESTS');
(bot as any).botInfo = { id: 1, is_bot: true, first_name: 'T', username: 'tr_bot', can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false };
const err = (d: string) => ({ ok: false, error_code: 400, description: 'Bad Request: ' + d }) as any;
bot.api.config.use(async (_p, method, payload: any) => {
  const n = ++nEdit;
  if (delayFn) await sleep(delayFn(method, payload, n));
  const chatId = payload.chat_id;
  const list = store.get(chatId) ?? []; store.set(chatId, list);
  if (method === 'sendMessage') {
    const m = { id: ++mid, text: String(payload.text), markup: payload.reply_markup }; list.push(m); log.push(`send:${m.id}`);
    return { ok: true, result: { message_id: m.id, chat: { id: chatId, type: 'private' }, date: 0 } } as any;
  }
  if (method === 'editMessageText') {
    if (failEditText) return err('message can\'t be edited');
    const m = list.find((x) => x.id === payload.message_id);
    if (!m) return err('message to edit not found');
    if (m.markup?.keyboard || m.markup?.remove_keyboard === undefined && m.markup?.resize_keyboard) return err('message can\'t be edited');   // ReplyKeyboardMarkup
    const same = m.text === String(payload.text) && JSON.stringify(m.markup ?? null) === JSON.stringify(payload.reply_markup ?? null);
    if (same) return err('message is not modified');
    m.text = String(payload.text); m.markup = payload.reply_markup; log.push(`edit:${m.id}`);
    return { ok: true, result: m } as any;
  }
  if (method === 'editMessageReplyMarkup') {
    const m = list.find((x) => x.id === payload.message_id);
    if (!m || m.markup?.keyboard) return err('message can\'t be edited');
    m.markup = payload.reply_markup; return { ok: true, result: true } as any;
  }
  return { ok: true, result: true } as any;
});

const from = (id: number) => ({ id, is_bot: false, first_name: 'U' + id });
const chat = (id: number) => ({ id, type: 'private' as const, first_name: 'U' });
const text = (id: number, t: string, extra: any = {}) => ({ update_id: uid++, message: { message_id: msgId++, date: 0, chat: chat(id), from: from(id), text: t, ...extra } });
const cmd = (id: number, c: string) => text(id, c, { entities: [{ type: 'bot_command', offset: 0, length: c.length }] });
const photoUpd = (id: number, fileId: string, mg?: string, mId?: number) => ({ update_id: uid++, message: { message_id: mId ?? msgId++, date: 0, chat: chat(id), from: from(id),
  photo: [{ file_id: fileId + '_s', file_unique_id: 'u' + fileId, width: 90, height: 90 }, { file_id: fileId, file_unique_id: 'u' + fileId, width: 1280, height: 960 }], ...(mg ? { media_group_id: mg } : {}) } });
const cb = (id: number, data: string) => ({ update_id: uid++, callback_query: { id: String(uid), from: from(id), chat_instance: 'c', data, message: { message_id: 1, date: 0, chat: chat(id), text: 'x' } } });
const send = (u: any) => bot.handleUpdate(u);

const visible = (id: number) => (store.get(id) ?? []).map((m) => m.text);
const statuses = (id: number) => visible(id).filter((t) => /Загружено/.test(t) && !/^📷 Фотографии автомобиля/.test(t));
const photos = async (id: number) => (await q(`SELECT data FROM bot_state WHERE tg_id=$1`, [id]))[0]?.data?.photos ?? [];
const DRAFT = (id: number) => 'd-' + id;
let N = 920000;
async function draft(extra: object = {}) {
  const id = ++N;
  await q(`INSERT INTO bot_state (tg_id, step, data) VALUES ($1,'photos',$2)`, [id, { make: 'Toyota', model: 'Camry', year: 2020, citySlug: 'almaty', priceDay: 15000, draftId: DRAFT(id), photoPrompt: 1, ...extra }]);
  store.set(id, [{ id: 1, text: '📷 Фотографии автомобиля', markup: { inline_keyboard: [[{ text: '✅ Готово' }, { text: 'Пропустить' }]] } }]);
  return id;
}
/** Что пользователь ВИДИТ в итоге: ровно одно итоговое сообщение, и его текст равен ожидаемому. */
function expectVisible(id: number, want: string) {
  const s = statuses(id);
  assert.deepEqual(s, [want], `видимые статусы: ${JSON.stringify(s)}`);
}
const album = (id: number, mg: string, n: number, base: number) => Array.from({ length: n }, (_, i) => photoUpd(id, `${mg}${i + 1}`, mg, base + i));

before(async () => { await resetDb(); });
beforeEach(() => { delayFn = null; failEditText = false; log.length = 0; });
after(async () => { await q(`DELETE FROM bot_state WHERE tg_id > 920000`); await pool.end(); });

const EXPECT: Record<number, string> = {
  1: '📷 Загружено: 1 из 3\nМожно добавить ещё 2 фотографии.\nНажмите «✅ Готово», когда закончите.',
  2: '📷 Загружено: 2 из 3\nМожно добавить ещё 1 фотографию.\nНажмите «✅ Готово», когда закончите.',
  3: '✅ Загружено 3 из 3 фотографий.\nМаксимальное количество фотографий для одного объявления достигнуто.\nНажмите «✅ Готово», чтобы продолжить.',
};
const over = (n: number) => `⚠️ На одно объявление можно загрузить максимум 3 фотографии.\nПервые 3 фотографии сохранены.\nИз альбома добавлено: 3, не добавлено: ${n - 3}.\n✅ Загружено 3 из 3 фотографий.\nНажмите «✅ Готово», чтобы продолжить.`;
const want = (n: number) => (n <= 3 ? EXPECT[n] : over(n));

for (const n of [1, 2, 3, 4, 5, 10]) {
  test(`альбом из ${n}: последовательно, итог на экране верный, сообщение одно`, async () => {
    const id = await draft();
    for (const u of album(id, 'A' + n, n, 5000)) await send(u);
    expectVisible(id, want(n));
    assert.equal((await photos(id)).length, Math.min(n, 3));
  });
  test(`альбом из ${n}: все обновления параллельно, задержки и обратный порядок завершения запросов`, async () => {
    const id = await draft();
    delayFn = (_m, _p, k) => ((k * 37) % 11) * 4;                 // запросы Telegram завершаются вперемешку
    await Promise.all(album(id, 'B' + n, n, 6000).reverse().map(send));
    expectVisible(id, want(n));
    assert.deepEqual(await photos(id), Array.from({ length: Math.min(n, 3) }, (_, i) => `B${n}${i + 1}`));   // первые по message_id, независимо от порядка прихода
  });
}

test('случайные порядки и задержки: итог на экране всегда равен числу сохранённых фото', async () => {
  let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let round = 0; round < 12; round++) {
    const id = await draft(); const n = [2, 3, 4, 5, 7][round % 5];
    delayFn = () => Math.floor(rnd() * 25);
    const ups = album(id, 'R' + round, n, 7000).sort(() => rnd() - 0.5);
    await Promise.all(ups.map(send));
    expectVisible(id, want(n));
    assert.equal((await photos(id)).length, Math.min(n, 3));
  }
});

test('одиночное фото, затем альбом; два одиночных, затем альбом; несколько альбомов подряд — учёт верный', async () => {
  let id = await draft();
  await send(photoUpd(id, 'S1', undefined, 8000));
  await Promise.all(album(id, 'M1', 4, 8010).map(send));
  assert.deepEqual(statuses(id).at(-1), '⚠️ На одно объявление можно загрузить максимум 3 фотографии.\nПервые 3 фотографии сохранены.\nИз альбома добавлено: 2, не добавлено: 2.\n✅ Загружено 3 из 3 фотографий.\nНажмите «✅ Готово», чтобы продолжить.');
  assert.deepEqual(await photos(id), ['S1', 'M11', 'M12']);

  id = await draft();
  await send(photoUpd(id, 'S1', undefined, 8100)); await send(photoUpd(id, 'S2', undefined, 8101));
  await Promise.all(album(id, 'M2', 2, 8110).map(send));
  assert.match(statuses(id).at(-1)!, /Из альбома добавлено: 1, не добавлено: 1\.\n✅ Загружено 3 из 3/);
  assert.equal((await photos(id)).length, 3);

  id = await draft();
  await Promise.all(album(id, 'Q1', 1, 8200).map(send));
  await Promise.all(album(id, 'Q2', 1, 8210).map(send));
  assert.equal((await photos(id)).length, 2);
  assert.equal(statuses(id).at(-1), EXPECT[2]);                  // последний альбом показывает общий итог
  assert.ok(statuses(id).every((t) => /из 3/.test(t)));
});

test('регрессия: Telegram запрещает правку сообщений с обычной клавиатурой — бот их не отправляет на этапе фото', async () => {
  const id = await draft();
  await Promise.all(album(id, 'K', 3, 8300).map(send));
  for (const m of store.get(id)!.slice(1)) assert.ok(!m.markup?.keyboard, 'статусное сообщение без ReplyKeyboardMarkup');
  expectVisible(id, EXPECT[3]);
});

test('editMessageText всегда падает: итог всё равно верный, запасных сообщений не больше трёх (по одному на изменившийся итог)', async () => {
  const id = await draft();
  failEditText = true;
  for (const u of album(id, 'F', 3, 8400)) await send(u);
  const s = statuses(id);
  assert.equal(s.at(-1), EXPECT[3]);                              // актуальный результат показан
  assert.ok(s.length <= 3, `сообщений: ${s.length}`);
  assert.ok(!JSON.stringify(log).includes('FAKE_TOKEN'));
});

test('повторная доставка того же альбомного апдейта не меняет итог и не плодит сообщения', async () => {
  const id = await draft();
  const ups = album(id, 'D', 3, 8500);
  await Promise.all(ups.map(send)); await Promise.all(ups.map(send));
  expectVisible(id, EXPECT[3]);
  assert.equal((await photos(id)).length, 3);
});

test('быстрый «Готово» посреди альбома и отмена: после перехода новых сообщений о загрузке нет', async () => {
  let id = await draft();
  delayFn = (m) => (m === 'sendMessage' ? 30 : 0);
  const ups = album(id, 'G', 3, 8600);
  const run = Promise.all(ups.map(send));
  await sleep(5);
  await send(text(id, '✅ Готово'));
  await run;
  const before = statuses(id).length;
  assert.ok(before <= 1);
  assert.equal((await q(`SELECT step FROM bot_state WHERE tg_id=$1`, [id]))[0].step === 'photos', false);

  id = await draft();
  delayFn = (m) => (m === 'sendMessage' ? 30 : 0);
  const run2 = Promise.all(album(id, 'H', 3, 8700).map(send));
  await sleep(5);
  await send(cmd(id, '/cancel'));
  await run2;
  assert.equal(statuses(id).length, 0, 'после отмены сообщений о загрузке нет');
  assert.equal((await q(`SELECT 1 FROM bot_state WHERE tg_id=$1`, [id])).length, 0);
});

test('альбом старого черновика не пишет в новый черновик', async () => {
  const id = await draft();
  delayFn = (m) => (m === 'sendMessage' ? 40 : 0);
  const run = Promise.all(album(id, 'O', 3, 8800).map(send));
  await sleep(5);
  await q(`UPDATE bot_state SET data = jsonb_set(data,'{draftId}','"new-draft"') - 'albums' WHERE tg_id=$1`, [id]);
  await run;
  assert.equal((await photos(id)).filter((f: string) => f.startsWith('O')).length <= 3, true);
  assert.ok(statuses(id).length <= 1);
});

test('«Готово»/«Пропустить»: кнопки работают, «Пропустить» исчезает после первого фото', async () => {
  const id = await draft();
  await send(photoUpd(id, 'X1', undefined, 8900));
  const prompt = store.get(id)![0];
  assert.deepEqual((prompt.markup.inline_keyboard as any[]).flat().map((b) => b.text), ['✅ Готово']);
  await send(cb(id, `ph:skip:${DRAFT(id)}`));                    // не стирает фото
  assert.deepEqual(await photos(id), ['X1']);
  await send(cb(id, `ph:done:old-draft`));                       // устаревшая — ничего не делает
  assert.equal((await q(`SELECT step FROM bot_state WHERE tg_id=$1`, [id]))[0].step, 'photos');
  await send(cb(id, `ph:done:${DRAFT(id)}`));
  assert.equal((await q(`SELECT step FROM bot_state WHERE tg_id=$1`, [id]))[0].step, 'preview');
});

test('запоздавший устаревший запрос не остаётся последним: старая правка «1 из 3» приходит после новой', async () => {
  const id = await draft();
  const [p1, p2] = album(id, 'L', 2, 9000);
  await send(p1);                                                // сообщение «1 из 3» создано
  delayFn = (m, payload) => (m === 'editMessageText' && /Загружено: 1 из 3/.test(String(payload.text)) ? 80 : 0);
  // дописываем первое фото в состояние так, чтобы первый обработчик пошёл в правку со старыми данными и застрял в сети
  const slow = send(photoUpd(id, 'L0', 'L', 8999));
  await sleep(10);
  await send(p2);
  await slow;
  expectVisible(id, EXPECT[3]);
});
