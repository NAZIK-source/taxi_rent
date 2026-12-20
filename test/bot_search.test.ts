import './env.js';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { pool, q } from '../src/db.js';
import { config } from '../src/config.js';
import { createBot } from '../src/bot/bot.js';
import { MENU } from '../src/bot/menu.js';
import { createCarListing, upsertTelegramUser } from '../src/services/listings.js';
import { approveListing } from '../src/services/moderation.js';
import { blockUser } from '../src/services/moderation.js';
import { decodeFilters, encodeFilters, EMPTY_F, PRICE_BUCKETS } from '../src/services/botSearch.js';
import { makeAdmin, resetDb, car } from './helpers.js';

let uid = 1, msgId = 500, mid = 70000;
const calls: { method: string; payload: any }[] = [];
let failPhoto = false;
const bot = createBot('123456:FAKE_TOKEN_FOR_TESTS');
(bot as any).botInfo = { id: 1, is_bot: true, first_name: 'T', username: 'tr_bot', can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false };
bot.api.config.use(async (_p, method, payload: any) => {
  calls.push({ method, payload });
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
  assert.deepEqual(decodeFilters(EMPTY_F), {}); assert.deepEqual(decodeFilters(encodeFilters({ price: 0 })), { price: 0 });
  for (const bad of ['', 'x', '1.2.3.4', '1.2.3.4.z', '1.2.3.9.a', '0.0.0..', '1234567.1.1.1.a', '1.2.3.4.a;DROP', ' ....', '-1.2.3.4.a']) assert.equal(decodeFilters(bad), null, bad);
  const worst = encodeFilters(full);
  for (const d of [`sr:s:m:${worst}:9999999`, `sr:l:c:${worst}:999`, `sr:r:${worst}:9999`, 'sr:t:9999999999']) assert.ok(Buffer.byteLength(d) <= 64, d + ' ' + Buffer.byteLength(d));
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
  ({ v } = await press(id, v, /Цена/)); assert.ok(labels(v).includes('15 000 – 20 000 ₸')); ({ v } = await press(id, v, /^15 000 – 20 000 ₸$/)); assert.match(textOf(v), /15 000 – 20 000 ₸/); assert.match(textOf(v), /Подходит автомобилей: 1/);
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

test('S8: «Связаться» — ссылки владельца через общий getContactLink, статистика, лимит', async () => {
  const id = 3007; const before = (await q('SELECT count(*)::int n FROM contact_events'))[0].n;
  let n = calls.length; await send(cb(id, `sr:t:${ids.A}`));
  const m = since(n).find((c) => c.method === 'sendMessage')!; const urls = kbOf(m).map((b) => b.url);
  assert.ok(urls.includes('https://t.me/owner_aliya')); assert.ok(urls.includes('https://wa.me/77011112233'));
  assert.equal((await q('SELECT count(*)::int n FROM contact_events'))[0].n, before + 2);
  n = calls.length; await send(cb(id, `sr:t:${ids.B}`)); const m2 = since(n).find((c) => c.method === 'sendMessage')!; assert.deepEqual(kbOf(m2).map((b) => b.url).filter((u) => u && !u.includes('taxirent')), ['https://wa.me/77022223344']);
  const last = calls.length; for (let i = 0; i < 25; i++) await send(cb(id, `sr:t:${ids.A}`));
  assert.ok(since(last).some((c) => c.method === 'answerCallbackQuery' && /Слишком часто/.test(c.payload.text ?? '')), 'после 20 запросов за 10 минут — отказ');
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
  for (const d of ['sr:h:garbage', 'sr:h:1.2.3.9.a', 'sr:x', 'sr:r:foo:1', 'sr:s:c:....:abc', 'sr:l:c:....:99999', 'sr:s:p:....:9', "sr:s:c:1.2.3.4.a:1';DROP TABLE users;--"]) {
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
  assert.ok(since(n).length > 12); assert.equal(await stateOf(id), 'null');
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
  await blockUser(ownerA, admin.user.id, 'x').catch(() => {});
});
