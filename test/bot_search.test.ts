import './env.js';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { pool, q } from '../src/db.js';
import { config } from '../src/config.js';
import { HttpError } from 'grammy';
import { createBot } from '../src/bot/bot.js';
import { photoGate, SEARCH_PER_MINUTE } from '../src/bot/searchFlow.js';
import { MENU } from '../src/bot/menu.js';
import { createCarListing, upsertTelegramUser } from '../src/services/listings.js';
import { approveListing } from '../src/services/moderation.js';
import { decodeFilters, encodeFilters, EMPTY_F, Gate, PRICE_BUCKETS, resolveFilters, runSearch } from '../src/services/botSearch.js';
import { getListing } from '../src/services/listings.js';
import { listingCaption } from '../src/services/channel.js';
import { makeAdmin, resetDb, car } from './helpers.js';

let uid = 1, msgId = 500, mid = 70000;
const calls: { method: string; payload: any }[] = [];
let failPhoto = false;
let inject: null | ((m: string, p: any) => any) = null;
const bot = createBot('123456:FAKE_TOKEN_FOR_TESTS');
(bot as any).botInfo = { id: 1, is_bot: true, first_name: 'T', username: 'tr_bot', can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false };
bot.api.config.use(async (_p, method, payload: any) => {
  calls.push({ method, payload });
  const inj = inject?.(method, payload); if (inj) { if (inj instanceof Error) throw inj; return inj; }
  if (method === 'sendPhoto' && failPhoto) return { ok: false, error_code: 400, description: 'Bad Request: wrong file identifier' } as any;
  if (method.startsWith('send')) return { ok: true, result: { message_id: ++mid, chat: { id: payload.chat_id, type: 'private' }, date: 0 } } as any;
  return { ok: true, result: true } as any;
});
const from = (id: number) => ({ id, is_bot: false, first_name: 'U' + id, username: 'user' + id });
const chat = (id: number) => ({ id, type: 'private' as const, first_name: 'U' });
const text = (id: number, t: string, extra: any = {}) => ({ update_id: uid++, message: { message_id: msgId++, date: 0, chat: chat(id), from: from(id), text: t, ...extra } });
const cmd = (id: number, c: string) => text(id, c, { entities: [{ type: 'bot_command', offset: 0, length: c.length }] });
/** Нажатие кнопки на сообщении: photo=true — сообщение-фото (карточка), иначе текстовое. */
const cb = (id: number, data: string, photo = false) => ({ update_id: uid++, callback_query: { id: String(uid), from: from(id), chat_instance: 'c', data, message: { message_id: 42, date: 0, chat: chat(id), ...(photo ? { photo: [{ file_id: 'x', file_unique_id: 'y', width: 1, height: 1 }], caption: 'c' } : { text: 't' }) } } });
const groupCb = (id: number, data: string) => ({ update_id: uid++, callback_query: { id: String(uid), from: from(id), chat_instance: 'c', data, message: { message_id: 1, date: 0, chat: { id: -100777, type: 'supergroup' as const, title: 'g' }, text: 't' } } });
const send = (u: any) => bot.handleUpdate(u);
const since = (n: number) => calls.slice(n);
const kbOf = (c: { payload: any }) => (c.payload.reply_markup?.inline_keyboard ?? []).flat() as any[];
const dataOf = (c: { payload: any }) => kbOf(c).map((b) => b.callback_data).filter(Boolean) as string[];
const labels = (c: { payload: any }) => kbOf(c).map((b) => b.text) as string[];
const lastView = (from0: number) => since(from0).filter((c) => ['sendMessage', 'sendPhoto', 'editMessageText', 'editMessageMedia'].includes(c.method)).at(-1)!;
const textOf = (c: { payload: any }) => (c.payload.text ?? c.payload.caption ?? c.payload.media?.caption ?? '') as string;
const find = (c: any, label: RegExp) => kbOf(c).find((b) => label.test(b.text));
const press = async (id: number, c: any, label: RegExp, photo = false) => { const b = find(c, label); assert.ok(b, 'нет кнопки ' + label + ' среди ' + labels(c).join('|')); const n = calls.length; await send(cb(id, b.callback_data, photo)); return { n, v: lastView(n) }; };
const stateOf = async (tg: number) => JSON.stringify((await q('SELECT step, data FROM bot_state WHERE tg_id=$1', [tg]))[0] ?? null);

let admin: Awaited<ReturnType<typeof makeAdmin>>;
const ids: Record<string, number> = {};
let ownerA = 0;
before(async () => {
  await resetDb();
  admin = await makeAdmin();
  const mk = async (tg: number, name: string, o: object) => { const u = await upsertTelegramUser({ id: tg, username: 'own' + tg, name }); const id = await createCarListing(u.id, car(o) as any); return { id, u }; };
  const a = await mk(8001, 'Алия', { make: 'Toyota', model: 'Camry', year: 2021, priceDay: 25000, deposit: 50000, gearbox: 'auto', citySlug: 'almaty', contactPhone: '+77011112233', contactTelegram: 'owner_aliya', noDownpayment: true, fleetTerms: 'Минимальная аренда 7 дней' });
  ownerA = a.u.id; ids.A = a.id;
  ids.B = (await mk(8002, 'Бек', { make: 'Toyota', model: 'Corolla', year: 2019, priceDay: 14000, deposit: 0, gearbox: 'manual', citySlug: 'almaty', contactPhone: '+77022223344' })).id;
  ids.C = (await mk(8003, 'Сауле', { make: 'Hyundai', model: 'Accent', year: 2020, priceDay: 18000, deposit: 30000, gearbox: 'auto', citySlug: 'astana', contactTelegram: 'saule_cars' })).id;
  ids.D = (await mk(8004, 'Ждущий', { make: 'Toyota', model: 'RAV4', priceDay: 30000 })).id;                      // не одобрен
  ids.E = (await mk(8005, 'Занят', { make: 'Toyota', model: 'Land Cruiser', priceDay: 40000 })).id;
  ids.X = (await mk(8006, 'Тест', { make: 'Toyota', model: 'Prado', priceDay: 33000 })).id;                        // тестовый id
  for (const k of ['A', 'B', 'C', 'E', 'X']) assert.ok(await approveListing(ids[k], admin.user.id), k);
  await q(`UPDATE listings SET status='rented' WHERE id=$1`, [ids.E]);
  await q(`INSERT INTO photos (listing_id, tg_file_id, position) VALUES ($1,'TG_PHOTO_A',1)`, [ids.A]);
  config.seoExcludeListingIds.push(ids.X);
});
after(async () => { config.seoExcludeListingIds.length = 0; await pool.end(); });

// ---------- кодирование фильтров ----------
test('S1: фильтры кодируются туда и обратно, мусор отвергается, callback_data ≤ 64 байт', () => {
  const full = { city: 999999, make: 999999, model: 9999999, price: PRICE_BUCKETS.length - 1, gb: 'manual' as const };
  assert.deepEqual(decodeFilters(encodeFilters(full)), full);
  assert.deepEqual(decodeFilters(EMPTY_F), {}); assert.deepEqual(decodeFilters(encodeFilters({ price: 0 })), { price: 0 }); assert.equal(encodeFilters({ price: 5 }), '...f.');
  assert.deepEqual(decodeFilters('1.2.3.4.a'), { city: 1, make: 2, model: 3, legacyPrice: true, gb: 'auto' }, 'прежний цифровой код цены распознаётся как устаревший');
  const tx = { city: 1, makeTxt: 'x0123abcd', modelTxt: 'xffffffff', price: 2 }; assert.deepEqual(decodeFilters(encodeFilters(tx)), tx);
  for (const bad of ['', 'x', '1.2.3.4', '1.2.3.4.z', '1.2.3.g.a', 'x0123abcd.1.1.a.a', '1.xZZZZZZZZ.1.a.a', '1.x0123abc.1.a.a', '0.0.0..', '1234567.1.1.1.a', '1.2.3.4.a;DROP', ' ....', '-1.2.3.4.a']) assert.equal(decodeFilters(bad), null, bad);
  const worst = encodeFilters({ ...full, make: undefined, makeTxt: 'x0123abcd', model: undefined, modelTxt: 'x89abcdef' });
  for (const d of [`sr:s:m:${worst}:x0123abcd`, `sr:s:o:${worst}:9999999`, `sr:l:c:${worst}:999`, `sr:r:${worst}:9999`, 'sr:t:9999999999']) assert.ok(Buffer.byteLength(d) <= 64, d + ' ' + Buffer.byteLength(d));
});

// ---------- вход и фильтры ----------
test('S2: поиск открывается без регистрации и не пишет состояние', async () => {
  const id = 3001; const n = calls.length;
  await send(text(id, MENU.find)); const v = lastView(n);
  assert.match(textOf(v), /Поиск автомобиля/); assert.match(textOf(v), /Подходит автомобилей: 3/);       // A, B, C: неодобренные, занятые и тестовые не считаются
  assert.ok(labels(v).includes('🔍 Показать (3)')); assert.ok(labels(v).some((l) => /Каталог на сайте/.test(l)));
  assert.equal(await stateOf(id), 'null');
  const n2 = calls.length; await send(cmd(id, '/search')); assert.match(textOf(lastView(n2)), /Поиск автомобиля/);
  assert.equal((await q('SELECT count(*)::int n FROM users u JOIN telegram_accounts t ON t.user_id=u.id WHERE t.tg_id=$1 AND u.phone IS NOT NULL', [id]))[0].n, 0);
});

test('S3: фильтры город → марка → модель → цена → коробка, возврат, пропуск и сброс', async () => {
  const id = 3002; let n = calls.length;
  await send(text(id, MENU.find)); let v = lastView(n);
  ({ v } = await press(id, v, /Город/)); assert.match(textOf(v), /Выберите город/);
  assert.ok(labels(v).includes('Алматы') && labels(v).includes('Астана')); assert.ok(labels(v).some((l) => /Любой город/.test(l)));
  ({ v } = await press(id, v, /^Астана$/)); assert.match(textOf(v), /Город: Астана/); assert.match(textOf(v), /Подходит автомобилей: 1/);
  ({ v } = await press(id, v, /Город/)); ({ v } = await press(id, v, /Любой город/)); assert.match(textOf(v), /Город: любой/); assert.match(textOf(v), /Подходит автомобилей: 3/);   // пропуск
  ({ v } = await press(id, v, /Марка/));
  assert.deepEqual(labels(v).filter((l) => ['Toyota', 'Hyundai', 'Kia', 'Lada'].includes(l)).sort(), ['Hyundai', 'Toyota']);                 // из справочника, только с объявлениями
  ({ v } = await press(id, v, /^Toyota$/)); assert.match(textOf(v), /Марка: Toyota/); assert.match(textOf(v), /Подходит автомобилей: 2/);
  assert.ok(labels(v).some((l) => /Модель/.test(l)), 'после выбора марки появляется «Модель»');
  ({ v } = await press(id, v, /Модель/)); assert.ok(labels(v).includes('Camry') && labels(v).includes('Corolla')); assert.ok(!labels(v).includes('RAV4'), 'неодобренные модели не предлагаются');
  ({ v } = await press(id, v, /^Camry$/)); assert.match(textOf(v), /Модель: Camry/); assert.match(textOf(v), /Подходит автомобилей: 1/);
  ({ v } = await press(id, v, /Марка/)); ({ v } = await press(id, v, /^Hyundai$/)); assert.match(textOf(v), /Марка: Hyundai/); assert.ok(!/Модель: Camry/.test(textOf(v)), 'смена марки сбрасывает модель');
  ({ v } = await press(id, v, /Марка/)); ({ v } = await press(id, v, /Любая марка/)); assert.ok(!labels(v).some((l) => /Модель/.test(l)));
  ({ v } = await press(id, v, /Цена/)); assert.deepEqual(labels(v).filter((l) => /₸/.test(l)), ['до 8 000 ₸', '8 001 – 10 000 ₸', '10 001 – 12 000 ₸', '12 001 – 15 000 ₸', '15 001 – 20 000 ₸', 'свыше 20 000 ₸']); ({ v } = await press(id, v, /^15 001 – 20 000 ₸$/)); assert.match(textOf(v), /15 001 – 20 000 ₸/); assert.match(textOf(v), /Подходит автомобилей: 1/);
  ({ v } = await press(id, v, /Коробка/)); ({ v } = await press(id, v, /^Автомат$/)); assert.match(textOf(v), /Коробка: Автомат/); assert.match(textOf(v), /Подходит автомобилей: 1/);
  ({ v } = await press(id, v, /Коробка/)); ({ v } = await press(id, v, /^Механика$/)); assert.match(textOf(v), /Подходящих автомобилей пока нет/);
  ({ v } = await press(id, v, /Сбросить/)); assert.match(textOf(v), /Город: любой/); assert.match(textOf(v), /Подходит автомобилей: 3/);
  // «Назад» из списка возвращает на главную поиска с теми же условиями
  ({ v } = await press(id, v, /Коробка/)); ({ v } = await press(id, v, /Назад/)); assert.match(textOf(v), /Поиск автомобиля/);
  assert.equal(await stateOf(id), 'null');
});

test('S4: карточка — фото, марка/модель/год/город/цена/залог/условия; «Назад/Далее», правка на месте', async () => {
  const id = 3003; let n = calls.length;
  await send(text(id, MENU.find)); let v = lastView(n);
  ({ n, v } = await press(id, v, /Показать/));
  assert.equal(v.method, 'editMessageText', 'первая карточка без фото — текстом; текст → текст правится на месте'); assert.equal(v.payload.message_id, 42);
  // порядок: новые первыми (C, B, A). Идём до A, у которой есть фото.
  const seen: string[] = [textOf(v)];
  ({ n, v } = await press(id, v, /Далее/)); seen.push(textOf(v)); assert.equal(v.method, 'editMessageText', 'текст → текст правится на месте');
  ({ n, v } = await press(id, v, /Далее/)); seen.push(textOf(v));
  assert.match(seen[0], /Вариант 1 из 3/); assert.match(seen[0], /Hyundai Accent, 2020/); assert.match(seen[0], /Астана/);
  assert.match(seen[1], /Toyota Corolla, 2019/); assert.match(seen[1], /без залога/);
  const a = seen[2];
  for (const re of [/Вариант 3 из 3/, /Toyota Camry, 2021/, /Алматы/, /25 000 ₸\/сутки/, /Залог: 50 000 ₸/, /Без первоначального взноса/, /Автомат/, /Минимальная аренда 7 дней/, /Пробег без ограничений/]) assert.match(a, re);
  assert.ok(!/\+7701|7011112233/.test(a), 'телефон в карточке не показывается (контакты — по кнопке)');
  assert.equal(v.method, 'sendPhoto', 'текстовое сообщение → карточка с фото: старое удалено, новое отправлено');
  assert.equal(v.payload.photo, 'TG_PHOTO_A');
  assert.ok(since(n).some((c) => c.method === 'deleteMessage'));
  assert.ok(!labels(v).some((l) => /Далее/.test(l)), 'на последней карточке «Далее» нет'); assert.ok(labels(v).some((l) => /Назад/.test(l)));
  assert.ok(labels(v).includes('📞 Связаться')); assert.ok(labels(v).includes('🌐 Открыть объявление'));
  assert.equal(find(v, /Открыть объявление/).url, `${config.siteUrl}/car/?id=${ids.A}`);
  // фото → фото: правится editMessageMedia
  const prev = find(v, /Назад/);
  let m = calls.length; await send(cb(id, prev.callback_data, true)); const v2 = lastView(m); assert.equal(v2.method, 'sendMessage', 'фото → текст (Corolla без фото): заменяется');
  // из карточки с фото в другую карточку с фото
  await q(`INSERT INTO photos (listing_id, tg_file_id, position) VALUES ($1,'TG_PHOTO_B',1)`, [ids.B]);
  m = calls.length; await send(cb(id, prev.callback_data, true)); const v3 = lastView(m); assert.equal(v3.method, 'editMessageMedia'); assert.equal(v3.payload.media.media, 'TG_PHOTO_B');
  assert.ok(Buffer.byteLength(JSON.stringify(dataOf(v3))) > 0);
});

test('S5: пагинация — «Назад» на первой карточке нет, номер и общее число, индекс за пределами → последняя', async () => {
  const id = 3004; let n = calls.length; await send(text(id, MENU.find)); const hubV = lastView(n);
  const show = find(hubV, /Показать/); const code = show.callback_data.replace(/^sr:r:/, '').replace(/:0$/, '');
  n = calls.length; await send(cb(id, `sr:r:${code}:0`)); let v = lastView(n);
  assert.ok(!labels(v).some((l) => /Назад/.test(l))); assert.ok(labels(v).includes('1/3'));
  n = calls.length; await send(cb(id, `sr:r:${code}:9999`)); v = lastView(n); assert.match(textOf(v), /Вариант 3 из 3/);
  n = calls.length; await send(cb(id, `sr:r:${code}:7`)); assert.match(textOf(lastView(n)), /Вариант 3 из 3/);
});

test('S6: нет подходящих — понятный ответ и способы выйти', async () => {
  const id = 3005; let n = calls.length; await send(text(id, MENU.find)); let v = lastView(n);
  ({ v } = await press(id, v, /Город/)); ({ v } = await press(id, v, /^Астана$/)); ({ v } = await press(id, v, /Коробка/)); ({ v } = await press(id, v, /^Механика$/));
  ({ v } = await press(id, v, /Показать/)); assert.match(textOf(v), /не найдено/);
  for (const re of [/Убрать город: Астана/, /Убрать коробку/, /Изменить условия/, /Сбросить поиск/, /Каталог на сайте/]) assert.ok(labels(v).some((l) => re.test(l)), String(re));
  ({ v } = await press(id, v, /Убрать коробку/)); assert.match(textOf(v), /Подходит автомобилей: 1/);
  // совсем пустая база
  await q(`UPDATE listings SET status='paused' WHERE status='active'`);
  n = calls.length; await send(cb(id, `sr:r:${EMPTY_F}:0`)); v = lastView(n); assert.match(textOf(v), /Пока нет опубликованных объявлений/);
  await q(`UPDATE listings SET status='active' WHERE id = ANY($1)`, [[ids.A, ids.B, ids.C]]);
});

test('S7: только актуальные опубликованные; блокировки владельцев и тестовые id скрыты', async () => {
  const id = 3006; const viewerU = await upsertTelegramUser({ id, username: 'user' + id, name: 'U' });
  let n = calls.length; await send(cb(id, `sr:h:${EMPTY_F}`)); assert.match(textOf(lastView(n)), /Подходит автомобилей: 3/);
  const u = (await q<{ user_id: number }>('SELECT user_id FROM listings_owner_view WHERE false').catch(() => []));
  void u;
  // владелец B скрыт этим зрителем
  const ownerB = (await q<{ owner_id: number }>('SELECT owner_id FROM listings WHERE id=$1', [ids.B]))[0].owner_id;
  await q('INSERT INTO user_blocks (blocker_id, blocked_id) VALUES ($1,$2)', [viewerU.id, ownerB]);
  n = calls.length; await send(cb(id, `sr:h:${EMPTY_F}`)); assert.match(textOf(lastView(n)), /Подходит автомобилей: 2/);
  await q('DELETE FROM user_blocks WHERE blocker_id=$1', [viewerU.id]);
  // объявление перешло в «на паузе» между показом и нажатием
  n = calls.length; await send(cb(id, `sr:r:${EMPTY_F}:0`)); const v = lastView(n); assert.match(textOf(v), /Вариант 1 из 3/);
  await q(`UPDATE listings SET status='paused' WHERE id=$1`, [ids.C]);
  n = calls.length; await send(cb(id, `sr:t:${ids.C}`)); const al = since(n).find((c) => c.method === 'answerCallbackQuery'); assert.match(al!.payload.text, /недоступно/); assert.equal(al!.payload.show_alert, true);
  assert.equal(since(n).filter((c) => c.method === 'sendMessage').length, 0, 'контакты неактивного объявления не выдаются');
  n = calls.length; await send(cb(id, `sr:r:${EMPTY_F}:2`)); assert.match(textOf(lastView(n)), /Вариант 2 из 2/, 'индекс подрезан до нового размера списка');
  await q(`UPDATE listings SET status='active' WHERE id=$1`, [ids.C]);
  n = calls.length; await send(cb(id, `sr:t:${ids.X}`)); assert.match(since(n).find((c) => c.method === 'answerCallbackQuery')!.payload.text, /недоступно/, 'тестовое объявление');
});

test('S8: «Связаться» — меню способов без записи событий; одно обращение = одно событие; лимит', async () => {
  const id = 3007; const ev = async () => (await q('SELECT count(*)::int n FROM contact_events'))[0].n; const e0 = await ev();
  let n = calls.length; await send(cb(id, `sr:t:${ids.A}`));
  const menu = since(n).find((c) => c.method === 'sendMessage')!; assert.equal(await ev(), e0, 'открытие меню способов событий не пишет');
  assert.deepEqual(labels(menu), ['✈️ Telegram', '💬 WhatsApp']);
  n = calls.length; await send(cb(id, `sr:k:t:${ids.A}`)); const m1 = since(n).find((c) => c.method === 'sendMessage')!;
  assert.ok(kbOf(m1).map((b) => b.url).includes('https://t.me/owner_aliya')); assert.equal(await ev(), e0 + 1);
  n = calls.length; await send(cb(id, `sr:k:w:${ids.A}`)); const m2 = since(n).find((c) => c.method === 'sendMessage')!; assert.ok(kbOf(m2).map((b) => b.url).includes('https://wa.me/77011112233')); assert.equal(await ev(), e0 + 2);
  const kinds = (await q<{ kind: string }>('SELECT kind FROM contact_events ORDER BY id DESC LIMIT 2')).map((r) => r.kind).sort(); assert.deepEqual(kinds, ['telegram', 'whatsapp']);
  // у B только телефон: в меню один способ; недоступный способ — отказ без события
  n = calls.length; await send(cb(id, `sr:t:${ids.B}`)); assert.deepEqual(labels(since(n).find((c) => c.method === 'sendMessage')!), ['💬 WhatsApp']);
  const e1 = await ev(); n = calls.length; await send(cb(id, `sr:k:t:${ids.B}`)); assert.equal(await ev(), e1); assert.match(since(n).find((c) => c.method === 'answerCallbackQuery')!.payload.text, /недоступен/);
  await q(`UPDATE listings SET status='paused' WHERE id=$1`, [ids.A]);
  n = calls.length; await send(cb(id, `sr:k:t:${ids.A}`)); assert.equal(await ev(), e1, 'неактивное объявление: события нет'); await send(cb(id, `sr:t:${ids.A}`));
  assert.ok(since(n).filter((c) => c.method === 'answerCallbackQuery').every((c) => /недоступ|снято/.test(c.payload.text ?? ''))); await q(`UPDATE listings SET status='active' WHERE id=$1`, [ids.A]);
  const id2 = 3020; const last = calls.length; for (let i = 0; i < 25; i++) await send(cb(id2, `sr:k:t:${ids.A}`));
  assert.ok(since(last).some((c) => c.method === 'answerCallbackQuery' && /Слишком часто/.test(c.payload.text ?? '')), 'после 20 обращений за 10 минут — отказ');
  assert.equal((await q('SELECT count(*)::int n FROM contact_events'))[0].n - e1, 20, 'события — только по выданным ссылкам');
  const idNone = 3008; n = calls.length; await send(cb(idNone, 'sr:t:99999999')); assert.match(since(n).find((c) => c.method === 'answerCallbackQuery')!.payload.text, /недоступно/);
});

test('S9: незавершённое объявление и калькулятор не затрагиваются поиском', async () => {
  const id = 3009; const u = await upsertTelegramUser({ id, username: 'user' + id, name: 'U' });
  await q(`UPDATE users SET phone='+77015550000' WHERE id=$1`, [u.id]); await q(`UPDATE auth_identities SET verified_at=now() WHERE false`).catch(() => {});
  await q(`INSERT INTO bot_state (tg_id, step, data) VALUES ($1,'year',$2::jsonb)`, [id, JSON.stringify({ draftId: 'd1', make: 'Kia', model: 'Rio' })]);
  const s0 = await stateOf(id);
  let n = calls.length; await send(text(id, MENU.find)); let v = lastView(n);
  for (const re of [/Город/, /^Астана$/, /Марка/, /^Toyota$/, /Модель/, /^Camry$/, /Цена/, /Любая цена/, /Показать/, /Далее/, /Назад/, /Фильтры/, /Сбросить/]) { const r = await press(id, v, re).catch(() => null); if (r) v = r.v; }
  await send(cmd(id, '/search')); await send(cb(id, 'sr:t:' + ids.A)); await send(cb(id, 'sr:h:garbage')); await send(cb(id, 'sr:zzz'));
  assert.equal(await stateOf(id), s0, 'черновик объявления цел');
  await q('DELETE FROM bot_state WHERE tg_id=$1', [id]);
  await send(cb(id, 'cl:n:d')); const sc = await stateOf(id); await send(text(id, MENU.find)); await send(cb(id, `sr:r:${EMPTY_F}:0`)); assert.equal(await stateOf(id), sc, 'калькулятор цел');
  await q('DELETE FROM bot_state WHERE tg_id=$1', [id]);
});

test('S10: устаревшие, повреждённые и чужие callback-кнопки безопасны', async () => {
  const id = 3010; const stale = /устарела/;
  for (const d of ['sr:h:garbage', 'sr:h:1.2.3.g.a', 'sr:x', 'sr:r:foo:1', 'sr:s:c:....:abc', 'sr:l:c:....:99999', 'sr:s:p:....:9', "sr:s:c:1.2.3.4.a:1';DROP TABLE users;--"]) {
    const n = calls.length; await send(cb(id, d));
    const answers = since(n).filter((c) => c.method === 'answerCallbackQuery'); assert.ok(answers.length >= 1, d);
    if (!/sr:l:c:\.\.\.\.:99999/.test(d)) assert.ok(since(n).every((c) => c.method === 'answerCallbackQuery'), 'нет побочных действий: ' + d);
  }
  assert.ok((await q('SELECT count(*)::int n FROM users'))[0].n > 0, 'таблица users на месте');
  // несуществующие значения справочника снимаются, а не ломают поиск
  let n = calls.length; await send(cb(id, 'sr:h:777.888.999.1.a')); let v = lastView(n); assert.match(textOf(v), /устарела и снята/); assert.match(textOf(v), /Город: любой/);
  // модель чужой марки
  const hy = (await q<{ id: number }>(`SELECT id FROM car_makes WHERE slug='hyundai'`))[0].id; const camry = (await q<{ id: number }>(`SELECT id FROM car_models WHERE slug='toyota-camry'`))[0].id;
  n = calls.length; await send(cb(id, `sr:h:.${hy}.${camry}..`)); v = lastView(n); assert.match(textOf(v), /Подходит автомобилей: 1/); assert.ok(!/Camry/.test(textOf(v)));
  // кнопка из группы
  n = calls.length; await send(groupCb(id, `sr:h:${EMPTY_F}`)); assert.equal(since(n).filter((c) => c.method !== 'answerCallbackQuery').length, 0);
  n = calls.length; await send({ update_id: uid++, message: { message_id: msgId++, date: 0, chat: { id: -100777, type: 'supergroup', title: 'g' }, from: from(id), text: MENU.find } }); assert.equal(since(n).filter((c) => c.method === 'sendMessage').length, 0);
  void stale;
});

test('S11: параллельные нажатия не приводят к сбоям и не оставляют состояния', async () => {
  const id = 3011; const n = calls.length;
  await Promise.all([...Array.from({ length: 12 }, (_, i) => send(cb(id, `sr:r:${EMPTY_F}:${i % 4}`))), ...Array.from({ length: 4 }, () => send(cb(id, `sr:h:${EMPTY_F}`))), ...Array.from({ length: 4 }, () => send(cb(id, `sr:t:${ids.A}`)))]);
  assert.ok(since(n).length >= 4); assert.equal(await stateOf(id), 'null');
  const idD = 3012; await q(`INSERT INTO bot_state (tg_id, step, data) VALUES ($1,'photos',$2::jsonb)`, [idD, JSON.stringify({ draftId: 'd2' })]); const s0 = await stateOf(idD);
  await Promise.all(Array.from({ length: 10 }, (_, i) => send(cb(idD, `sr:r:${EMPTY_F}:${i % 3}`)))); assert.equal(await stateOf(idD), s0);
  await q('DELETE FROM bot_state WHERE tg_id=$1', [idD]);
});

test('S12: ограничения Telegram — подпись ≤ 1024, callback_data ≤ 64 байт, без parse_mode; разметка в данных не исполняется', async () => {
  const evil = await upsertTelegramUser({ id: 8010, username: 'evil', name: 'Evil' });
  const lid = await createCarListing(evil.id, car({ make: 'Toyota', model: 'Camry <b>X</b>', year: 2022, priceDay: 21000, description: '<a href="http://x">y</a>'.repeat(80), fleetTerms: 'Условия '.repeat(60), contactTelegram: 'evil_owner' }) as any);
  await approveListing(lid, admin.user.id);
  await q(`INSERT INTO photos (listing_id, tg_file_id, position) VALUES ($1,'TG_LONG',1)`, [lid]);
  const id = 3013; const n = calls.length; await send(cb(id, `sr:r:${EMPTY_F}:0`));
  for (const c of since(n)) {
    assert.equal(c.payload.parse_mode, undefined, 'без parse_mode'); const cap = c.payload.caption ?? c.payload.media?.caption; if (cap) assert.ok(cap.length <= 1024, 'подпись ' + cap.length);
    if (c.payload.text) assert.ok(c.payload.text.length <= 4096);
    for (const b of kbOf(c)) if (b.callback_data) assert.ok(Buffer.byteLength(b.callback_data) <= 64, b.callback_data);
  }
  // самое свежее объявление — evil: подпись с «разметкой» уходит как обычный текст
  const v = lastView(n); assert.equal(v.method, 'sendPhoto'); assert.ok(v.payload.caption.length <= 1024); assert.match(v.payload.caption, /<b>x<\/b>/);
  // все кнопки по всем сценариям выше уложились в лимит Telegram
  for (const c of calls) for (const b of kbOf(c)) { if (b.callback_data) assert.ok(Buffer.byteLength(b.callback_data) <= 64, b.callback_data); if (b.url) assert.ok(/^https?:\/\//.test(b.url), b.url); }
  // фото отклонено Telegram → карточка приходит текстом, поиск не падает
  failPhoto = true; const m = calls.length; await send(cb(id, `sr:r:${EMPTY_F}:0`)); failPhoto = false;
  const out = lastView(m); assert.equal(out.method, 'sendMessage'); assert.match(out.payload.text, /Вариант 1 из/);
  await q(`UPDATE listings SET status='archived' WHERE id=$1`, [lid]);
});

test('S13: вход (авторизация deep-link) и меню не нарушены', async () => {
  const id = 3014; let n = calls.length; await send(text(id, '/start abc', { entities: [{ type: 'bot_command', offset: 0, length: 6 }] })); assert.match(textOf(lastView(n)), /недействительна/);
  n = calls.length; await send(cmd(id, '/start')); assert.ok(JSON.stringify(lastView(n).payload.reply_markup).includes(MENU.find));
});

// ================= Регрессии повторного аудита F1–F6 =================
test('F2: ограничение частоты, один пользователь — одно действие, ограничитель фото', async () => {
  // частота
  const id = 3101; let denied = 0;
  for (let i = 0; i < SEARCH_PER_MINUTE + 3; i++) { const n = calls.length; await send(cb(id, `sr:h:${EMPTY_F}`)); if (since(n).some((c) => c.method === 'answerCallbackQuery' && /Слишком много/.test(c.payload.text ?? ''))) denied++; }
  assert.equal(denied, 3, 'после лимита запросы отклоняются, остальные выполнены');
  const nn = calls.length; await send(text(id, MENU.find)); assert.ok(since(nn).some((c) => c.method === 'sendMessage' && /Слишком много/.test(c.payload.text)), 'вход тоже под лимитом');
  // параллельные нажатия одного пользователя
  const id2 = 3102; const n = calls.length;
  await Promise.all(Array.from({ length: 10 }, () => send(cb(id2, `sr:r:${EMPTY_F}:0`))));
  const handled = since(n).filter((c) => c.method === 'editMessageText' || c.method === 'sendMessage').length;
  const waited = since(n).filter((c) => c.method === 'answerCallbackQuery' && /Подождите/.test(c.payload.text ?? '')).length;
  assert.ok(handled >= 1 && handled <= 3 && waited >= 7, `выполнено ${handled}, отклонено ${waited}`);
  // другой пользователь не блокируется
  const id3 = 3103; const n3 = calls.length; await send(cb(id3, `sr:h:${EMPTY_F}`)); assert.ok(since(n3).some((c) => c.method === 'editMessageText'));
  // Gate: 1 одновременно, очередь 2, переполнение → null, ожидание ограничено по времени
  const g = new Gate(1, 2, 60); const a = await g.acquire(); assert.ok(a); const pb = g.acquire(), pc = g.acquire(); const d = await g.acquire(); assert.equal(d, null, 'очередь заполнена');
  assert.deepEqual(g.load, { running: 1, queued: 2 }); a!(); a!(); const b = await pb; assert.ok(b); assert.equal(g.load.running, 1, 'двойной release не освобождает чужое место');
  assert.equal(await pc, null, 'не дождался за waitMs'); b!(); assert.deepEqual(g.load, { running: 0, queued: 0 });
  // карточка с сайтовым фото при занятом ограничителе — без фото, без падения, ограничитель освобождается
  const owner = await upsertTelegramUser({ id: 8101, username: 'own8101', name: 'Фото' }); const lid = await createCarListing(owner.id, car({ make: 'Lada', model: 'Vesta', priceDay: 9000 }) as any); await approveListing(lid, admin.user.id);
  await q(`INSERT INTO photos (listing_id, storage_key, sha256, bytes, position) VALUES ($1,'ph/1/1-abcdef01-full.webp',repeat('0',64),10,1)`, [lid]);
  const hold = await photoGate.acquire(); assert.ok(hold); const q1 = photoGate.acquire(), q2 = photoGate.acquire(), q3 = photoGate.acquire();
  const id4 = 3104; const m = calls.length; await send(cb(id4, `sr:r:${encodeFilters({ price: 1 })}:0`)); const v = lastView(m);
  assert.ok(!since(m).some((c) => c.method === 'sendPhoto'), 'фото не отправлялось'); assert.match(textOf(v), /Lada Vesta/);
  hold!(); for (const p of [q1, q2, q3]) (await p)?.(); assert.deepEqual(photoGate.load, { running: 0, queued: 0 });
  // обычный путь: тоже освобождает
  const m2 = calls.length; await send(cb(3105, `sr:r:${encodeFilters({ price: 1 })}:0`)); assert.match(textOf(lastView(m2)), /Lada Vesta/); assert.deepEqual(photoGate.load, { running: 0, queued: 0 });
  await q(`UPDATE listings SET status='archived' WHERE id=$1`, [lid]);
});

test('F3: сбои Telegram — старое сообщение не удаляется до успешной отправки; при 429/5xx/сети повторов нет', async () => {
  const code = encodeFilters({ price: 4 });                                        // 15 001–20 000: C без фото
  const codePhoto = encodeFilters({ price: 5 });                                   // свыше 20 000: A с фото
  const names = (n: number) => since(n).map((c) => c.method);
  const err = (error_code: number, description: string) => ({ ok: false, error_code, description });
  // 1) правка на месте: 429 / 500 / обрыв сети → ровно один запрос, никаких запасных отправок и удалений
  for (const [label, e] of [['429', err(429, 'Too Many Requests: retry after 5')], ['500', err(500, 'Internal Server Error')], ['сеть', new HttpError('Network request failed', new Error('ECONNRESET'))]] as const) {
    inject = (m) => (m === 'editMessageText' ? e : undefined); const n = calls.length;
    await send(cb(3201, `sr:r:${code}:0`)); inject = null;
    assert.deepEqual(names(n).filter((x) => x !== 'answerCallbackQuery'), ['editMessageText'], 'правка: ' + label);
  }
  // 2) смена типа (фото → текст): отправка нового не удалась — старое НЕ удаляется
  for (const e of [err(429, 'Too Many Requests'), err(502, 'Bad Gateway'), new HttpError('Network request failed', new Error('x'))]) {
    inject = (m) => (m === 'sendMessage' ? e : undefined); const n = calls.length;
    await send(cb(3202, `sr:r:${code}:0`, true)); inject = null;
    assert.deepEqual(names(n).filter((x) => x !== 'answerCallbackQuery'), ['sendMessage'], 'ни удаления, ни повторов');
  }
  // 3) то же при отправке фото: без запасного текстового сообщения
  for (const e of [err(429, 'Too Many Requests'), err(500, 'x')]) {
    inject = (m) => (m === 'sendPhoto' ? e : undefined); const n = calls.length;
    await send(cb(3203, `sr:r:${codePhoto}:0`)); inject = null;
    assert.deepEqual(names(n).filter((x) => x !== 'answerCallbackQuery'), ['sendPhoto'], 'без запасного sendMessage');
  }
  // 4) определённый отказ 4xx правки («нельзя редактировать») → новое сообщение, затем удаление старого (именно в таком порядке)
  inject = (m) => (m === 'editMessageText' ? err(400, 'Bad Request: message to edit not found') : undefined); let n = calls.length;
  await send(cb(3204, `sr:r:${code}:0`)); inject = null;
  assert.deepEqual(names(n).filter((x) => x !== 'answerCallbackQuery'), ['editMessageText', 'sendMessage', 'deleteMessage']);
  // 5) нормальная смена типа: сначала отправка, потом удаление
  n = calls.length; await send(cb(3205, `sr:r:${code}:0`, true)); assert.deepEqual(names(n).filter((x) => x !== 'answerCallbackQuery'), ['sendMessage', 'deleteMessage']);
  // 6) сбой удаления старого не мешает
  inject = (m) => (m === 'deleteMessage' ? err(400, "Bad Request: message can't be deleted") : undefined); n = calls.length; await send(cb(3206, `sr:r:${code}:0`, true)); inject = null; assert.deepEqual(names(n).filter((x) => x !== 'answerCallbackQuery'), ['sendMessage', 'deleteMessage']);
  // 7) «не изменено» — не ошибка, дубликатов нет
  inject = (m) => (m === 'editMessageText' ? err(400, 'Bad Request: message is not modified') : undefined); n = calls.length; await send(cb(3207, `sr:r:${code}:0`)); inject = null; assert.deepEqual(names(n).filter((x) => x !== 'answerCallbackQuery'), ['editMessageText']);
  // 8) «Связаться»: сбой отправки меню — не падает
  inject = (m) => (m === 'sendMessage' ? err(429, 'Too Many Requests') : undefined); await assert.doesNotReject(send(cb(3208, `sr:t:${ids.A}`))); inject = null;
});

test('F4: телефон в поисковой карточке не показывается при CHANNEL_SHOW_PHONE=true; канал не затронут', async () => {
  const cfg = config as any; const prev = cfg.channelShowPhone; cfg.channelShowPhone = true;
  try {
    const l = await getListing(ids.A);
    assert.match(listingCaption(l, { forChannel: true, noStatus: true }), /7011112233/, 'канал по-прежнему показывает телефон по флагу');
    assert.doesNotMatch(listingCaption(l, { forChannel: true, noStatus: true, noPhone: true }), /7011112233|📞/);
    const n = calls.length; await send(cb(3301, `sr:r:${encodeFilters({ price: 5 })}:0`)); const v = lastView(n);
    assert.match(textOf(v), /Toyota Camry/); assert.doesNotMatch(textOf(v), /7011112233|\+7701|📞/);
    assert.doesNotMatch(JSON.stringify(v.payload.reply_markup).replace(/https:\/\/wa\.me\/\d+/g, ''), /7011112233/, 'и в кнопках карточки телефона нет (только по «Связаться»)');
  } finally { cfg.channelShowPhone = prev; }
});

test('F5: старые объявления без привязки к справочнику находятся и предлагаются; скрытые владельцы не влияют на варианты', async () => {
  const mkL = async (tg: number, o: object) => { const u = await upsertTelegramUser({ id: tg, username: 'own' + tg, name: 'Ст' + tg }); const id = await createCarListing(u.id, car(o) as any); await approveListing(id, admin.user.id); await q('UPDATE car_attrs SET make_id=NULL, model_id=NULL WHERE listing_id=$1', [id]); return { id, uid: u.id }; };
  const mosk = await mkL(8201, { make: 'Moskvich', model: 'Aleko', priceDay: 7000, contactTelegram: 'mosk_owner' });
  const leg = await mkL(8202, { make: 'Toyota', model: 'Zzz Special', priceDay: 9000 });                        // марка есть в справочнике, запись не привязана; модели в справочнике нет
  const viewerId = 3401; const viewerU = await upsertTelegramUser({ id: viewerId, username: 'user' + viewerId, name: 'V' });
  let n = calls.length; await send(cb(viewerId, `sr:l:m:${EMPTY_F}:0`)); let v = lastView(n);
  const lab = () => labels(v); assert.ok(lab().includes('Moskvich'), 'текстовая марка старого объявления доступна: ' + lab().join('|')); assert.ok(lab().includes('Toyota'));
  assert.equal(lab().filter((l) => l === 'Toyota').length, 1, 'нет дубля Toyota (привязанные и непривязанные — одна кнопка)');
  ({ v } = await press(viewerId, v, /^Moskvich$/)); assert.match(textOf(v), /Марка: Moskvich/); assert.match(textOf(v), /Подходит автомобилей: 1/);
  ({ v } = await press(viewerId, v, /Модель/)); assert.deepEqual(lab().filter((l) => /Aleko/.test(l)), ['Aleko']); ({ v } = await press(viewerId, v, /^Aleko$/)); assert.match(textOf(v), /Модель: Aleko/); assert.match(textOf(v), /Подходит автомобилей: 1/);
  ({ v } = await press(viewerId, v, /Показать/)); assert.match(textOf(v), /Moskvich Aleko/i);
  // непривязанная модель под справочной маркой
  n = calls.length; await send(cb(viewerId, `sr:h:${EMPTY_F}`)); v = lastView(n); ({ v } = await press(viewerId, v, /Марка/)); ({ v } = await press(viewerId, v, /^Toyota$/)); assert.match(textOf(v), /Подходит автомобилей: 3/, 'A, B + непривязанная Toyota (+ тест) учтены: ' + textOf(v));
  ({ v } = await press(viewerId, v, /Модель/)); assert.ok(lab().includes('Zzz Special') && lab().includes('Camry')); ({ v } = await press(viewerId, v, /^Zzz Special$/)); assert.match(textOf(v), /Подходит автомобилей: 1/);
  // скрытый владелец: вариантов у этого пользователя нет, у остальных есть
  await q('INSERT INTO user_blocks (blocker_id, blocked_id) VALUES ($1,$2)', [viewerU.id, mosk.uid]);
  n = calls.length; await send(cb(viewerId, `sr:l:m:${EMPTY_F}:0`)); v = lastView(n); assert.ok(!lab().includes('Moskvich'), 'скрытый владелец не создаёт вариантов');
  n = calls.length; await send(cb(3402, `sr:l:m:${EMPTY_F}:0`)); v = lastView(n); assert.ok(lab().includes('Moskvich'), 'другой пользователь вариант видит');
  // скрыт единственный владелец непривязанной модели → модель не предлагается этому пользователю
  await q('INSERT INTO user_blocks (blocker_id, blocked_id) VALUES ($1,$2)', [viewerU.id, leg.uid]);
  n = calls.length; await send(cb(viewerId, `sr:l:o:${encodeFilters({ make: (await q<{ id: number }>(`SELECT id FROM car_makes WHERE slug='toyota'`))[0].id })}:0`)); v = lastView(n); assert.ok(!lab().includes('Zzz Special'), 'модель скрытого владельца не предлагается');
  n = calls.length; await send(cb(3402, `sr:l:o:${encodeFilters({ make: (await q<{ id: number }>(`SELECT id FROM car_makes WHERE slug='toyota'`))[0].id })}:0`)); v = lastView(n); assert.ok(lab().includes('Zzz Special'));
  await q('DELETE FROM user_blocks WHERE blocker_id=$1', [viewerU.id]);
  // кнопка текстовой марки, объявление которой уже снято: условие снимается, поиск не падает
  const code = encodeFilters({ makeTxt: (await import('../src/services/botSearch.js')).textKey('Moskvich') });
  await q(`UPDATE listings SET status='archived' WHERE id=$1`, [mosk.id]);
  n = calls.length; await send(cb(viewerId, `sr:h:${code}`)); v = lastView(n); assert.match(textOf(v), /устарела и снята/); assert.match(textOf(v), /Марка: любой/);
  await q(`UPDATE listings SET status='archived' WHERE id=ANY($1)`, [[leg.id]]);
});

test('F6: диапазоны суточной аренды и обработка старых кнопок', async () => {
  assert.deepEqual(PRICE_BUCKETS.map((b) => [b.min ?? null, b.max ?? null]), [[null, 8000], [8001, 10000], [10001, 12000], [12001, 15000], [15001, 20000], [20001, null]]);
  const prices = [8000, 8001, 10000, 10001, 12000, 12001, 15000, 15001, 20000, 20001]; const made: Record<number, number> = {};
  for (const [i, pr] of prices.entries()) { const u = await upsertTelegramUser({ id: 8300 + i, username: 'own' + (8300 + i), name: 'Ц' + i }); const id = await createCarListing(u.id, car({ make: 'Lada', model: 'Granta', priceDay: pr }) as any); await approveListing(id, admin.user.id); made[pr] = id; }
  const expected = [[8000], [8001, 10000], [10001, 12000], [12001, 15000], [15001, 20000], [20001]];
  for (const [i, exp] of expected.entries()) {
    const r = await resolveFilters({ price: i, make: (await q<{ id: number }>(`SELECT id FROM car_makes WHERE slug='lada'`))[0].id });
    const got = (await runSearch(r, null, 0, 50)).items.map((x: any) => x.price_day).sort((a: number, b: number) => a - b);
    assert.deepEqual(got, exp, 'диапазон ' + PRICE_BUCKETS[i].label);
  }
  // новая кнопка выбора цены
  let n = calls.length; await send(cb(3501, `sr:s:p:${EMPTY_F}:f`)); assert.match(textOf(lastView(n)), /свыше 20 000/);
  // старые кнопки (цифровой код цены прежних диапазонов): цена не применяется, пользователю объяснено
  for (const old of ['1.2.3.2.a', '..3.0.', '....1'.replace('....1', '...3.')]) { n = calls.length; await send(cb(3502, `sr:h:${old}`)); const v = lastView(n); assert.match(textOf(v), /Диапазоны цены обновились/, old); assert.match(textOf(v), /Аренда в сутки: любая/); }
  n = calls.length; await send(cb(3503, 'sr:r:...3.:0')); let v = lastView(n); assert.match(textOf(v), /Поиск автомобиля/); assert.match(textOf(v), /Диапазоны цены обновились/); assert.ok(!/Вариант/.test(textOf(v)), 'выдача по неверному диапазону не показывается');
  n = calls.length; await send(cb(3504, 'sr:s:p:....:3')); assert.ok(since(n).every((c) => c.method === 'answerCallbackQuery' && /устарела/.test(c.payload.text)), 'старый выбор цены отвергнут');
  n = calls.length; await send(cb(3505, 'sr:s:g:...3.:m')); v = lastView(n); assert.match(textOf(v), /Диапазоны цены обновились/); assert.match(textOf(v), /Коробка: Механика/, 'прочие фильтры сохраняются');
  n = calls.length; await send(cb(3506, 'sr:l:p:...3.:0')); v = lastView(n); assert.match(textOf(v), /Аренда в сутки/); assert.ok(labels(v).includes('до 8 000 ₸'));
});

// ---------- повторный аудит F5 ----------
test('F5-1: «Убрать модель/марку» снимает и текстовые значения (modelTxt, makeTxt)', async () => {
  const { textKey } = await import('../src/services/botSearch.js');
  const u = await upsertTelegramUser({ id: 8401, username: 'own8401', name: 'Т1' }); const id = await createCarListing(u.id, car({ make: 'Zetamark', model: 'Qmodel', priceDay: 9000 }) as any);
  await approveListing(id, admin.user.id); await q('UPDATE car_attrs SET make_id=NULL, model_id=NULL WHERE listing_id=$1', [id]);
  const F = { makeTxt: textKey('Zetamark'), modelTxt: textKey('Qmodel'), price: 0 };               // цена ≤ 8000 → нет результатов
  const n = calls.length; await send(cb(3601, `sr:r:${encodeFilters(F)}:0`)); const v = lastView(n);
  assert.match(textOf(v), /не найдено/);
  const dec = (re: RegExp) => decodeFilters(find(v, re).callback_data.replace(/^sr:h:/, ''))!;
  const noModel = dec(/Убрать модель/); assert.equal(noModel.modelTxt, undefined); assert.equal(noModel.model, undefined); assert.equal(noModel.makeTxt, F.makeTxt);
  const noMake = dec(/Убрать марку/); assert.deepEqual([noMake.make, noMake.makeTxt, noMake.model, noMake.modelTxt], [undefined, undefined, undefined, undefined]); assert.equal(noMake.price, 0);
  await q(`UPDATE listings SET status='archived' WHERE id=$1`, [id]);
});

test('F5-2: модель из активного справочника без объявлений выбирается, показывается ноль результатов', async () => {
  const mk = (await q<{ id: number }>(`SELECT id FROM car_makes WHERE slug='toyota'`))[0].id;
  const mdl = (await q<{ id: number; name_en: string }>(`SELECT id, name_en FROM car_models WHERE make_id=$1 AND is_active AND id NOT IN (SELECT model_id FROM car_attrs WHERE model_id IS NOT NULL) ORDER BY id LIMIT 1`, [mk]))[0];
  assert.ok(mdl, 'нужна модель Toyota без объявлений');
  const r = await resolveFilters({ make: mk, model: mdl.id }); assert.equal(r.dropped, false); assert.equal(r.f.model, mdl.id); assert.equal(r.model?.name, mdl.name_en);
  let n = calls.length; await send(cb(3602, `sr:s:o:${encodeFilters({ make: mk })}:${mdl.id}`)); let v = lastView(n);
  assert.match(textOf(v), new RegExp('Модель: ' + mdl.name_en)); assert.match(textOf(v), /Подходящих автомобилей пока нет/); assert.doesNotMatch(textOf(v), /устарела/);
  n = calls.length; await send(cb(3602, `sr:r:${encodeFilters({ make: mk, model: mdl.id })}:0`)); v = lastView(n);
  assert.match(textOf(v), /не найдено/); assert.doesNotMatch(textOf(v), /устарела/);
  assert.equal(decodeFilters(find(v, /Убрать модель/).callback_data.replace(/^sr:h:/, ''))!.model, undefined);
  // несуществующая модель по-прежнему снимается
  assert.equal((await resolveFilters({ make: mk, model: 999999 })).dropped, true);
});

test('F5-3: текстовая марка с неактивным make_id предлагается и затем разрешается', async () => {
  const { textKey } = await import('../src/services/botSearch.js');
  const mid2 = (await q<{ id: number }>(`INSERT INTO car_makes (slug, name_en, name_ru) VALUES ('inactivebrand','Inactivebrand','Неактивная') ON CONFLICT (slug) DO UPDATE SET name_en=EXCLUDED.name_en RETURNING id`))[0].id;
  await q('UPDATE car_makes SET is_active=false WHERE id=$1', [mid2]);
  const u = await upsertTelegramUser({ id: 8403, username: 'own8403', name: 'Т3' }); const id = await createCarListing(u.id, car({ make: 'Inactivebrand', model: 'Oldie', priceDay: 9500 }) as any);
  await approveListing(id, admin.user.id); await q('UPDATE car_attrs SET make_id=$2, model_id=NULL WHERE listing_id=$1', [id, mid2]);
  const key = textKey('Inactivebrand');
  let n = calls.length; await send(cb(3603, `sr:l:m:${EMPTY_F}:0`)); let v = lastView(n);
  const b = find(v, /^Inactivebrand$/); assert.ok(b, 'марка предлагается: ' + labels(v).join('|')); assert.ok(b.callback_data.endsWith(':' + key));
  ({ v } = await press(3603, v, /^Inactivebrand$/)); assert.doesNotMatch(textOf(v), /устарела/); assert.match(textOf(v), /Марка: Inactivebrand/); assert.match(textOf(v), /Подходит автомобилей: 1/);
  const r = await resolveFilters({ makeTxt: key }); assert.equal(r.dropped, false); assert.equal(r.make?.txt, key);
  ({ v } = await press(3603, v, /Модель/)); assert.ok(labels(v).includes('Oldie'));
  await q(`UPDATE listings SET status='archived' WHERE id=$1`, [id]);
  await q('DELETE FROM car_attrs WHERE listing_id=$1', [id]).catch(() => {});
});
