import './env.js';
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { pool, q } from '../src/db.js';
import { createBot } from '../src/bot/bot.js';
import { resetDb } from './helpers.js';
import * as dp from '../src/services/draftPhotos.js';
const tuning = (dp as any).albumTuning as { settleMs: number } | undefined;   // в старых версиях отсутствует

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
let failSend: ((payload: any) => boolean) | null = null;     // настоящий отказ sendMessage (ошибка Telegram, а не задержка)
let sendAttempts: string[] = [];
/** Управляемый барьер: вызов API, подошедший под условие, замораживается до release() — порядок событий задаётся явно, без sleep. */
let gate: ((method: string, payload: any) => Promise<void> | null) | null = null;
function barrier(match: (method: string, payload: any) => boolean) {
  let release!: () => void, reachedRes!: () => void; let used = false;
  const released = new Promise<void>((r) => { release = r; }); const reached = new Promise<void>((r) => { reachedRes = r; });
  gate = (m, p) => { if (used || !match(m, p)) return null; used = true; reachedRes(); return released; };
  return { reached, release };
}
let nEdit = 0;
const log: string[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const bot = createBot('123456:FAKE_TOKEN_FOR_TESTS');
(bot as any).botInfo = { id: 1, is_bot: true, first_name: 'T', username: 'tr_bot', can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false };
const err = (d: string) => ({ ok: false, error_code: 400, description: 'Bad Request: ' + d }) as any;
bot.api.config.use(async (_p, method, payload: any) => {
  const n = ++nEdit;
  if (delayFn) await sleep(delayFn(method, payload, n));
  const g = gate?.(method, payload); if (g) await g;
  const chatId = payload.chat_id;
  const list = store.get(chatId) ?? []; store.set(chatId, list);
  if (method === 'sendMessage') {
    if (/Загружено/.test(String(payload.text))) sendAttempts.push(String(payload.text));
    if (failSend?.(payload)) return { ok: false, error_code: 500, description: 'Internal Server Error' } as any;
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
  if (method === 'deleteMessage') {
    const i = list.findIndex((x) => x.id === payload.message_id);
    if (i < 0) return err('message to delete not found'); list.splice(i, 1); return { ok: true, result: true } as any;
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
async function expectVisible(id: number, want: string) {
  await idle();
  const s = statuses(id);
  assert.deepEqual(s, [want], `видимые статусы: ${JSON.stringify(s)}`);
}
const album = (id: number, mg: string, n: number, base: number) => Array.from({ length: n }, (_, i) => photoUpd(id, `${mg}${i + 1}`, mg, base + i));

before(async () => { await resetDb(); });
beforeEach(() => { delayFn = null; gate = null; failEditText = false; failSend = null; sendAttempts = []; log.length = 0; if (tuning) tuning.settleMs = 30; });
const idle = async () => { await (bot as any).albumIdle?.(); };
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
    await expectVisible(id, want(n));
    assert.equal((await photos(id)).length, Math.min(n, 3));
  });
  test(`альбом из ${n}: все обновления параллельно, задержки и обратный порядок завершения запросов`, async () => {
    const id = await draft();
    delayFn = (_m, _p, k) => ((k * 37) % 11) * 4;                 // запросы Telegram завершаются вперемешку
    await Promise.all(album(id, 'B' + n, n, 6000).reverse().map(send));
    await expectVisible(id, want(n));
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
    await expectVisible(id, want(n));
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
  await expectVisible(id, EXPECT[3]);
});

test('повторная доставка того же альбомного апдейта не меняет итог и не плодит сообщения', async () => {
  const id = await draft();
  const ups = album(id, 'D', 3, 8500);
  await Promise.all(ups.map(send)); await Promise.all(ups.map(send));
  await expectVisible(id, EXPECT[3]);
  assert.equal((await photos(id)).length, 3);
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


const photosOf = async (id: number) => ((await q(`SELECT data FROM bot_state WHERE tg_id=$1`, [id]))[0]?.data?.photos ?? []) as string[];
const stepOf = async (id: number) => (await q(`SELECT step FROM bot_state WHERE tg_id=$1`, [id]))[0]?.step as string | undefined;

// ---------- ПРОБЛЕМА 1: запоздавшие фото предыдущего объявления ----------
test('P1: граница этапа по photoPrompt — одиночные и альбомные фото ДО запроса не попадают в новый черновик, новые принимаются', async () => {
  const id = await draft({ photoPrompt: 7500 });
  await send(photoUpd(id, 'OLD1', undefined, 7200));
  for (const u of album(id, 'OLDA', 3, 7210)) await send(u);
  assert.deepEqual(await photosOf(id), []);
  assert.deepEqual(statuses(id), [], 'пользователь не видит «Загружено» от чужих фото');
  await send(photoUpd(id, 'NEW1', undefined, 7600));
  for (const u of album(id, 'NEWA', 2, 7610)) await send(u);
  assert.deepEqual(await photosOf(id), ['NEW1', 'NEWA1', 'NEWA2']);
});

test('P1: граница photoFrom (сообщение пользователя перед этапом): работает без photoPrompt, гонка отправки запроса не важна', async () => {
  const id = await draft({ photoFrom: 8000, photoPrompt: undefined });
  await send(photoUpd(id, 'OLD', undefined, 7999)); await send(photoUpd(id, 'OLD0', undefined, 8000));
  assert.deepEqual(await photosOf(id), []);
  await send(photoUpd(id, 'NEW', undefined, 8001));                // отправлено до того, как запрос дошёл, но ПОСЛЕ границы
  assert.deepEqual(await photosOf(id), ['NEW']);
});

test('P1: черновик версии 3d5c764 без границы — фото принимаются (совместимость), чужие фото активного черновика не теряются', async () => {
  const id = await draft({ photoPrompt: undefined });
  await send(photoUpd(id, 'C1', undefined, 100)); for (const u of album(id, 'CA', 2, 90)) await send(u);
  assert.deepEqual((await photosOf(id)).sort(), ['C1', 'CA1', 'CA2']);
});

test('P1: сквозной сценарий — запоздавший альбом прежнего объявления после начала нового этапа фото не добавляется', async () => {
  const id = ++N;
  await q(`INSERT INTO bot_state (tg_id, step, data) VALUES ($1,'terms',$2)`, [id, { make: 'T', model: 'C', year: 2020, draftId: 'x-' + id }]);
  await send(text(id, '-', {}));                                    // шаг «фото»; граница = id этого сообщения
  const boundary = (await q(`SELECT data->>'photoFrom' AS f FROM bot_state WHERE tg_id=$1`, [id]))[0].f;
  assert.ok(boundary, 'photoFrom записан в том же шаге');
  for (const u of album(id, 'LATE', 3, Number(boundary) - 5)) await send(u);
  assert.deepEqual(await photosOf(id), []);
  await send(photoUpd(id, 'FRESH', undefined, Number(boundary) + 50));
  assert.deepEqual(await photosOf(id), ['FRESH']);
});

test('P1: все операции над альбомом проверяют черновик — запись альбома старого черновика ничего не меняет в новом', async () => {
  const id = await draft({ photoPrompt: 9000 });
  for (const u of album(id, 'NN', 2, 9100)) await send(u);
  const before = JSON.stringify((await q(`SELECT data FROM bot_state WHERE tg_id=$1`, [id]))[0].data);
  const m = await import('../src/services/draftPhotos.js');
  assert.equal(await m.claimAlbumSend(id, 'NN', 'other-draft'), false);
  assert.equal(await m.setAlbumMessage(id, 'NN', 5, { draftId: 'other-draft', shownRev: 9 }), null);
  await m.markAlbumShown(id, 'NN', 99, 'other-draft'); await m.releaseAlbumSend(id, 'NN', 'other-draft');
  assert.equal(await m.claimAlbumFallback(id, 'NN', 'other-draft', 5), false);
  assert.equal(JSON.stringify((await q(`SELECT data FROM bot_state WHERE tg_id=$1`, [id]))[0].data), before);
});

// ---------- ПРОБЛЕМА 2: запоздалое сообщение после отмены / предпросмотра ----------
test('P2: sendMessage со счётчиком задержан, /cancel выполнен полностью, затем запрос завершён — на экране нет живого сообщения о загрузке', async () => {
  const id = await draft();
  const b = barrier((m, p) => m === 'sendMessage' && /Загружено/.test(String(p.text)));
  const run = send(photoUpd(id, 'Z1', 'ZA', 9300));
  await b.reached;
  await send(cmd(id, '/cancel'));
  assert.equal(await stepOf(id), undefined);
  b.release(); await run; await idle();
  assert.deepEqual(statuses(id), [], `видно: ${JSON.stringify(visible(id))}`);
  assert.ok(visible(id).some((t) => /Отменено/.test(t)));
});

test('P2: то же при переходе к предпросмотру и при начале нового черновика — устаревшее сообщение с кнопками не остаётся', async () => {
  let id = await draft();
  let b = barrier((m, p) => m === 'sendMessage' && /Загружено/.test(String(p.text)));
  let run = send(photoUpd(id, 'Y1', 'YA', 9400));
  await b.reached;
  await q(`UPDATE bot_state SET step='preview' WHERE tg_id=$1`, [id]);          // «Готово» уже выполнено
  b.release(); await run; await idle();
  assert.deepEqual((store.get(id) ?? []).filter((m) => /Загружено/.test(m.text) && m.markup?.inline_keyboard?.flat().length), [], 'нет живых кнопок');

  id = await draft();
  b = barrier((m, p) => m === 'sendMessage' && /Загружено/.test(String(p.text)));
  run = send(photoUpd(id, 'W1', 'WA', 9500));
  await b.reached;
  await q(`UPDATE bot_state SET data = jsonb_set(data,'{draftId}','"another"') - 'albums' - 'photos' WHERE tg_id=$1`, [id]);
  b.release(); await run; await idle();
  assert.deepEqual(statuses(id), []);
});

test('P2: задержанная ПРАВКА после отмены не оставляет активных кнопок; запасное сообщение после отмены не появляется', async () => {
  let id = await draft();
  await send(photoUpd(id, 'V1', 'VA', 9600));                              // сообщение создано
  const b = barrier((m, p) => m === 'editMessageText');
  const run = send(photoUpd(id, 'V2', 'VA', 9601));
  await b.reached;
  await send(cmd(id, '/cancel'));
  b.release(); await run; await idle();
  assert.deepEqual(statuses(id), []);

  id = await draft();
  failEditText = true;
  await send(photoUpd(id, 'U1', 'UA', 9700));
  const run2 = send(photoUpd(id, 'U2', 'UA', 9701));
  await run2;
  await send(cmd(id, '/cancel'));
  await sleep(120); await idle();                                          // окно ожидания запасной отправки прошло
  assert.ok(statuses(id).length <= 1 && !statuses(id).some((t) => /2 из 3/.test(t)), `видно: ${JSON.stringify(statuses(id))}`);
});

test('P2: «Готово» посреди альбома — после предпросмотра правка не возвращает кнопки «Готово»', async () => {
  const id = await draft();
  await send(photoUpd(id, 'T1', 'TA', 9800));
  const b = barrier((m, p) => m === 'editMessageText');
  const run = send(photoUpd(id, 'T2', 'TA', 9801));
  await b.reached;
  await send(text(id, '✅ Готово'));
  b.release(); await run; await idle();
  const st = (store.get(id) ?? []).filter((m) => /Загружено/.test(m.text) && !/^📷 Фотографии/.test(m.text));
  assert.ok(st.every((m) => !(m.markup?.inline_keyboard ?? []).flat().length), 'на итоге альбома нет активных кнопок');
  assert.match(st.at(-1)!.text, /2 из 3/);                                  // текст точный
});

// ---------- ПРОБЛЕМА 3: постоянный отказ editMessageText ----------
for (const n of [3, 4, 5, 10]) {
  for (const mode of ['seq', 'par', 'delay'] as const) {
    test(`P3: ${n} фото (${mode}), editMessageText всегда 400 — последний видимый итог верный, запасных сообщений не больше одного`, async () => {
      const id = await draft();
      failEditText = true;
      const ups = album(id, `E${n}${mode}`, n, 10000);
      if (mode === 'seq') for (const u of ups) await send(u);
      else {
        if (mode === 'delay') delayFn = (_m, _p, k) => ((k * 7) % 5) * 3;
        await Promise.all(ups.slice().reverse().map(send));
      }
      await idle();
      const s = statuses(id);
      assert.equal(s.at(-1), want(n), `видно: ${JSON.stringify(s)}`);
      assert.ok(s.length <= 2, `сообщений: ${s.length}`);
      assert.deepEqual(await photosOf(id), Array.from({ length: Math.min(n, 3) }, (_, i) => `E${n}${mode}${i + 1}`));
    });
  }
}

test('P3: после неудачной отправки запасного сообщения версия не считается показанной — следующая попытка возможна', async () => {
  const id = await draft();
  await send(photoUpd(id, 'S1', 'SA', 10100));                       // первое сообщение создано
  failEditText = true;
  const b = barrier((m, p) => m === 'sendMessage' && /Загружено/.test(String(p.text)));
  await send(photoUpd(id, 'S2', 'SA', 10101));                       // правка падает → запасная отправка запланирована и замерла в сети
  await b.reached;
  const mid1 = (await q(`SELECT data FROM bot_state WHERE tg_id=$1`, [id]))[0].data.albums.SA;
  assert.ok((mid1.shown ?? 0) < mid1.rev, 'версия не помечена показанной до успешной отправки');
  b.release(); await idle();
  const after = (await q(`SELECT data FROM bot_state WHERE tg_id=$1`, [id]))[0].data.albums.SA;
  assert.equal(after.shown, after.rev);
  assert.equal(statuses(id).at(-1), EXPECT[2]);
});

// ---------- ТЕСТ ЗАЩИТЫ ОТ ЗАПОЗДАВШЕГО УСТАРЕВШЕГО ЗАПРОСА (управляемый порядок) ----------
test('запоздавшая правка «2 из 3» завершается ПОСЛЕ показа «3 из 3» — итог на экране «3 из 3»', async () => {
  const id = await draft();
  await send(photoUpd(id, 'L1', 'LA', 10200));                        // 1 фото полностью обработано
  const b = barrier((m, p) => m === 'editMessageText' && /2 из 3/.test(String(p.text)));
  const slow = send(photoUpd(id, 'L2', 'LA', 10201));                 // его правка «2 из 3» застряла в сети
  await b.reached;
  await send(photoUpd(id, 'L3', 'LA', 10202));                        // третье фото полностью обработано: «3 из 3»
  assert.match(visible(id).filter((t) => /Загружено/.test(t)).at(-1)!, /3 из 3/);
  b.release(); await slow; await idle();                              // застрявшая правка «2 из 3» применяется позже
  await expectVisible(id, EXPECT[3]);
});

// ---------- Запасная отправка: гонки версий (ревью c50a70e) ----------
const albumRow = async (id: number, mg: string) => (await q(`SELECT data FROM bot_state WHERE tg_id=$1`, [id]))[0]?.data?.albums?.[mg] as { rev: number; shown: number; msg: number | null; fb?: number; sending?: number | null };
const live = (id: number) => (store.get(id) ?? []).filter((m) => /Загружено/.test(m.text) && !/^📷 Фотографии автомобиля/.test(m.text));
const buttons = (m: { markup: any }) => ((m.markup?.inline_keyboard ?? []) as any[]).flat().length;

test('Сценарий 1: однократный отказ правки; запасная «2 из 3» застряла, третье фото показано правкой — устаревшая отправка удаляется', async () => {
  const id = await draft();
  await send(photoUpd(id, 'Q1', 'QA', 11000));                            // «1 из 3»
  failEditText = true;
  const b = barrier((m, p) => m === 'sendMessage' && /2 из 3/.test(String(p.text)));
  await send(photoUpd(id, 'Q2', 'QA', 11001));                            // правка упала → запасная отправка «2 из 3» началась и ждёт
  await b.reached;
  failEditText = false;
  await send(photoUpd(id, 'Q3', 'QA', 11002));                            // правка исходного сообщения прошла: «3 из 3»
  b.release(); await idle();
  assert.deepEqual(statuses(id), [EXPECT[3]], `видно: ${JSON.stringify(visible(id))}`);
  const a = await albumRow(id, 'QA');
  assert.equal(a.rev, 3); assert.equal(a.shown, 3);
  assert.equal(live(id).length, 1); assert.equal(live(id)[0].id, a.msg, 'msg указывает на видимое актуальное сообщение');
  assert.equal(buttons(live(id)[0]), 1);
  assert.deepEqual(await photosOf(id), ['Q1', 'Q2', 'Q3']);
});

test('Сценарий 2: постоянный отказ правки; следующая попытка не получила право — после завершения первой отправки итог всё равно доставляется', async () => {
  const id = await draft();
  await send(photoUpd(id, 'R1', 'RA', 11100));
  failEditText = true;
  const b = barrier((m, p) => m === 'sendMessage' && /2 из 3/.test(String(p.text)));
  await send(photoUpd(id, 'R2', 'RA', 11101));
  await b.reached;
  await send(photoUpd(id, 'R3', 'RA', 11102));
  await sleep((tuning?.settleMs ?? 700) * 4);                             // окно ожидания для «3 из 3» прошло, аренда занята отправкой «2 из 3»
  b.release(); await idle();
  assert.equal(statuses(id).at(-1), EXPECT[3], `видно: ${JSON.stringify(visible(id))}`);
  assert.deepEqual(statuses(id), [EXPECT[3]], 'устаревшие сообщения убраны, одно актуальное');
  const a = await albumRow(id, 'RA');
  assert.equal(a.rev, 3); assert.equal(a.shown, 3); assert.equal(live(id)[0].id, a.msg);
  assert.equal(sendAttempts.filter((t) => /2 из 3/.test(t)).length, 1, 'нет повторов');
});

test('настоящий отказ sendMessage: ограниченное число попыток, версия не помечается показанной; после восстановления Telegram итог доставляется', async () => {
  let id = await draft();
  await send(photoUpd(id, 'F1', 'FA', 11200));
  failEditText = true; failSend = () => true;
  await send(photoUpd(id, 'F2', 'FA', 11201));
  await sleep((tuning?.settleMs ?? 700) * 8); await idle();
  assert.ok(sendAttempts.filter((t) => /2 из 3/.test(t)).length <= 3, `попыток: ${sendAttempts.length}`);
  const a = await albumRow(id, 'FA');
  assert.equal(a.rev, 2); assert.equal(a.shown, 1, 'не показанная версия не отмечена');
  assert.ok(!a.sending, 'аренда снята');
  assert.equal(statuses(id).length, 1, 'видно только исходное сообщение, лишнего нет');
  assert.deepEqual(await photosOf(id), ['F1', 'F2']);

  failSend = null; failEditText = false; sendAttempts = [];
  id = await draft();                                                       // два сбоя, затем успех
  await send(photoUpd(id, 'G1', 'GA', 11300));
  failEditText = true; let k = 0; failSend = () => ++k <= 2;
  await send(photoUpd(id, 'G2', 'GA', 11301));
  await sleep((tuning?.settleMs ?? 700) * 8); await idle();
  assert.deepEqual(statuses(id), [EXPECT[2]]);
  const g = await albumRow(id, 'GA'); assert.equal(g.shown, 2); assert.equal(live(id)[0].id, g.msg);
});

test('длинные интервалы между фото (больше окна ожидания) при постоянном отказе правки: итог верный, одно сообщение, лимит попыток не исчерпывается', async () => {
  for (const n of [4, 10]) {
    const id = await draft();
    failEditText = true;
    for (const u of album(id, `LG${n}`, n, 11400 + n * 10)) { await send(u); await sleep((tuning?.settleMs ?? 700) * 2.5); await idle(); }
    assert.deepEqual(statuses(id), [want(n)], `n=${n}: ${JSON.stringify(statuses(id))}`);
    const a = await albumRow(id, `LG${n}`); assert.equal(a.shown, a.rev); assert.equal(live(id)[0].id, a.msg);
    assert.equal(buttons(live(id)[0]), 1);
  }
});

test('отмена черновика во время задержанной запасной отправки: отправленное сообщение удаляется, версия нового состояния не затрагивается', async () => {
  const id = await draft();
  await send(photoUpd(id, 'X1', 'XA', 11500));
  failEditText = true;
  const b = barrier((m, p) => m === 'sendMessage' && /2 из 3/.test(String(p.text)));
  await send(photoUpd(id, 'X2', 'XA', 11501));
  await b.reached;
  await send(cmd(id, '/cancel'));
  b.release(); await idle();
  assert.ok(!statuses(id).some((t) => /2 из 3/.test(t)), `видно: ${JSON.stringify(statuses(id))}`);
  assert.equal(await stepOf(id), undefined);
});

test('повторы ограничены: после устаревшей отправки новая попытка делается только пока актуальная версия не показана', async () => {
  const id = await draft();
  await send(photoUpd(id, 'H1', 'HA', 11600));
  failEditText = true;
  for (const u of album(id, 'HA', 3, 11601).slice(1)) await send(u);
  await sleep((tuning?.settleMs ?? 700) * 6); await idle();
  const before = sendAttempts.length;
  await sleep((tuning?.settleMs ?? 700) * 6); await idle();
  assert.equal(sendAttempts.length, before, 'после доставки итога новых отправок нет');
});
