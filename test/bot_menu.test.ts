import './env.js';
process.env.CHANNEL_URL = 'https://t.me/TaxiRent_kz';
process.env.DRIVERS_CHAT_URL = 'https://t.me/TaxiRent_Drivers';
process.env.OWNERS_CLUB_URL = 'https://t.me/+-TV7y6ZZqM1kMWNi';
process.env.SUPPORT_URL = 'https://t.me/taxirent_support';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { pool, q } from '../src/db.js';
import { createBot } from '../src/bot/bot.js';
import { buildMainMenu, resolveBotLinks, MENU } from '../src/bot/menu.js';
import { createCarListing, upsertTelegramUser } from '../src/services/listings.js';
import { driverCalc, driverText, money, ownerCalc, ownerText, parseAmount, DRIVER_STEPS, OWNER_STEPS } from '../src/services/calculators.js';
import { resetDb, car } from './helpers.js';

// ---------- чистая логика ----------
test('M1: parseAmount — суммы, к/тыс/млн, запятая, проценты, отказ на мусор и выход за диапазон', () => {
  const m = { unit: 'money' as const, min: 0, max: 1e9 }, p = { unit: 'percent' as const, min: 0, max: 99 }, d = { unit: 'days' as const, min: 0, max: 31 };
  assert.equal(parseAmount('35000', m), 35000); assert.equal(parseAmount('35 000 ₸', m), 35000); assert.equal(parseAmount('35к', m), 35000); assert.equal(parseAmount('35 тыс', m), 35000);
  assert.equal(parseAmount('9 млн', m), 9_000_000); assert.equal(parseAmount('12,5 млн', m), 12_500_000);
  assert.equal(parseAmount('15%', p), 15); assert.equal(parseAmount('12,5', p), 12.5); assert.equal(parseAmount('100', p), null);
  assert.equal(parseAmount('26', d), 26); assert.equal(parseAmount('32', d), null); assert.equal(parseAmount('5к', d), null);
  for (const bad of ['', 'abc', '-5', '1e9', '1.234', '١٢٣', '12 34 xx', '9'.repeat(40)]) assert.equal(parseAmount(bad, m), null, bad);
});

test('M2: водитель — арифметика (комиссия, аренда за N дней, налог, точка безубыточности)', () => {
  const base = { revenue: 30000, workDays: 26, rent: 12000, rentDays: 26, fuel: 5000, commission: 10, tax: 0, other: 20000 };
  const r = driverCalc(base);
  assert.equal(r.gross, 780000); assert.equal(r.commission, 78000); assert.equal(r.rent, 312000); assert.equal(r.fuel, 130000); assert.equal(r.net, 240000);
  assert.equal(Math.round(r.netPerWorkDay), 9231); assert.equal(Math.round(r.breakEvenDay!), 19744);
  assert.equal(driverCalc({ ...base, tax: 10 }).net, 169800);                       // налог 10% от 702 000 после комиссии
  assert.equal(driverCalc({ ...base, rentDays: 30 }).rent, 360000);                 // аренда платится за 30 дней, работа — 26
  assert.equal(driverCalc({ ...base, rent: 0 }).net, 552000);                       // свой автомобиль
  assert.ok(driverCalc({ ...base, revenue: 10000 }).net < 0);
  assert.equal(driverCalc({ ...base, commission: 99, tax: 99 }).breakEvenDay! > 0, true);
  assert.match(driverText(base), /На руки: 240 000 ₸ в месяц/); assert.match(driverText({ ...base, revenue: 10000 }), /⚠️ На руки: −/);
});

test('M3: арендодатель — занятость, чистый доход, амортизация, доходность, окупаемость', () => {
  const base = { carPrice: 9_000_000, rentDay: 10000, downtime: 4, service: 20000, otherYear: 120000, tax: 0, deprec: 10 };
  const r = ownerCalc(base);
  assert.equal(r.rentedDays, 26); assert.equal(r.revenue, 260000); assert.equal(r.otherMonth, 10000); assert.equal(r.cash, 230000);
  assert.equal(r.depMonth, 75000); assert.equal(r.afterDep, 155000);
  assert.equal(Math.round(r.yieldYear * 100) / 100, 30.67); assert.equal(Math.round(r.yieldYearAfterDep * 100) / 100, 20.67); assert.equal(Math.round(r.paybackYears! * 100) / 100, 3.26);
  assert.equal(ownerCalc({ ...base, downtime: 30 }).revenue, 0);
  const loss = ownerCalc({ ...base, rentDay: 500 }); assert.ok(loss.cash < 0 && loss.paybackYears === null);
  assert.match(ownerText(base), /Чистый доход: 230 000 ₸/); assert.match(ownerText({ ...base, rentDay: 500 }), /не окупается/);
});

test('M4: money форматирует без зависимости от локали', () => { assert.equal(money(1234567.4), '1 234 567 ₸'); assert.equal(money(0), '0 ₸'); assert.equal(money(-1500), '−1 500 ₸'); });

// ---------- меню ----------
const texts = (kb: any) => (kb.keyboard as any[]).flat().map((b: any) => (typeof b === 'string' ? b : b.text));
test('M5: меню — реализованное показывается, «Избранное»/«Подписки» нет, сообщества только по ссылке', () => {
  const bare = texts(buildMainMenu({}));
  for (const t of [MENU.find, MENU.add, MENU.mine, MENU.calc, MENU.cabinet, MENU.help]) assert.ok(bare.includes(t), t);
  for (const t of [MENU.channel, MENU.drivers, MENU.club]) assert.ok(!bare.includes(t), 'без ссылки не показывается: ' + t);
  const full = texts(buildMainMenu({ channel: 'https://t.me/x_chan', driversChat: 'https://t.me/+a1b2c3', ownersClub: 'https://t.me/+z9y8x7' }));
  for (const t of Object.values(MENU)) assert.ok(full.includes(t), t);
  for (const all of [bare, full]) assert.ok(!all.some((t: string) => /Избранное|Подписки/.test(t)));
});

test('M6: ссылки — только https t.me; канал выводится из @CHANNEL_ID, числовой id ссылку не даёт', () => {
  assert.equal(resolveBotLinks({}, '@taxirent_kz').channel, 'https://t.me/taxirent_kz');
  assert.equal(resolveBotLinks({}, '-1001234567890').channel, undefined);
  assert.equal(resolveBotLinks({ CHANNEL_URL: 'https://t.me/own_channel' }, '@other_one').channel, 'https://t.me/own_channel');
  const bad = resolveBotLinks({ CHANNEL_URL: 'http://t.me/x_y_z', DRIVERS_CHAT_URL: 'https://evil.example/t.me/abc', OWNERS_CLUB_URL: 'javascript:alert(1)', SUPPORT_URL: 'https://t.me/a b' }, '');
  assert.deepEqual(bad, { channel: undefined, driversChat: undefined, ownersClub: undefined, support: undefined });
});

// ---------- диалоги бота ----------
let mid = 9000, uid = 1, msgId = 100;
const calls: { method: string; payload: any }[] = [];
const bot = createBot('123456:FAKE_TOKEN_FOR_TESTS');
(bot as any).botInfo = { id: 1, is_bot: true, first_name: 'T', username: 'tr_bot', can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false };
bot.api.config.use(async (_p, method, payload: any) => {
  calls.push({ method, payload });
  if (method.startsWith('send')) return { ok: true, result: { message_id: ++mid, chat: { id: payload.chat_id, type: 'private' }, date: 0 } } as any;
  return { ok: true, result: true } as any;
});
const from = (id: number) => ({ id, is_bot: false, first_name: 'U' + id, username: 'user' + id });
const chat = (id: number) => ({ id, type: 'private' as const, first_name: 'U' });
const text = (id: number, t: string, extra: any = {}) => ({ update_id: uid++, message: { message_id: msgId++, date: 0, chat: chat(id), from: from(id), text: t, ...extra } });
const cmd = (id: number, c: string) => text(id, c, { entities: [{ type: 'bot_command', offset: 0, length: c.length }] });
const cb = (id: number, data: string) => ({ update_id: uid++, callback_query: { id: String(uid), from: from(id), chat_instance: 'c', data, message: { message_id: 1, date: 0, chat: chat(id) } } });
const send = (u: any) => bot.handleUpdate(u);
const sent = (id: number) => calls.filter((c) => c.method === 'sendMessage' && c.payload.chat_id === id);
const last = (id: number) => sent(id).at(-1)!.payload;
const btns = (p: any) => JSON.stringify(p.reply_markup ?? '');
const stepOf = async (tg: number) => (await q('SELECT step FROM bot_state WHERE tg_id=$1', [tg]))[0]?.step ?? null;
const sidOf = async (tg: number) => (await q('SELECT data FROM bot_state WHERE tg_id=$1', [tg]))[0]?.data?.sid as string;
const dataOf = async (tg: number) => (await q('SELECT step, data FROM bot_state WHERE tg_id=$1', [tg]))[0];
const skip = async (id: number, k: 'd' | 'o') => { const st = await dataOf(id); await send(cb(id, `cl:s:${k}:${st.data.sid}:${st.data.idx}`)); };
const groupCb = (id: number, data: string) => ({ update_id: uid++, callback_query: { id: String(uid), from: from(id), chat_instance: 'c', data, message: { message_id: 1, date: 0, chat: { id: -100777, type: 'supergroup' as const, title: 'g' } } } });
const withPhone = async (id: number) => { await send(cmd(id, '/start')); await send({ update_id: uid++, message: { message_id: msgId++, date: 0, chat: chat(id), from: from(id), contact: { phone_number: '7700' + String(id).padStart(7, '0'), first_name: 'U', user_id: id } } }); };

before(async () => { await resetDb(); });
after(async () => { await pool.end(); });

test('M7: «Найти автомобиль», «Личный кабинет», «Канал», «Чат», «Помощь» — переходы по ссылкам', async () => {
  const id = 2001;
  await send(text(id, MENU.find)); assert.ok(btns(last(id)).includes('taxirent.test/cars/'));
  await send(text(id, MENU.cabinet)); assert.ok(btns(last(id)).includes('taxirent.test/account/'));
  await send(text(id, MENU.channel)); assert.ok(btns(last(id)).includes('t.me/TaxiRent_kz'));
  await send(text(id, MENU.drivers)); assert.ok(btns(last(id)).includes('t.me/TaxiRent_Drivers'));
  await send(text(id, MENU.help)); assert.match(last(id).text, /Помощь TaxiRent/); assert.ok(btns(last(id)).includes('taxirent_support')); assert.ok(btns(last(id)).includes('/terms/'));
  assert.doesNotMatch(last(id).text, /Избранное|Подписк/);
  await send(cmd(id, '/help')); assert.match(last(id).text, /Помощь TaxiRent/);
});

test('M8: калькулятор водителя без регистрации: полный диалог, значения по умолчанию, результат и переходы', async () => {
  const id = 2002;                                                    // телефон не отправлялся, /start не вызывался
  await send(text(id, MENU.calc)); assert.ok(btns(last(id)).includes('cl:n:d')); assert.ok(btns(last(id)).includes('cl:n:o'));
  await send(cb(id, 'cl:n:d')); assert.match(last(id).text, /Шаг 1 из 8/); assert.equal(await stepOf(id), 'calc:driver');
  await send(text(id, 'много')); assert.match(last(id).text, /Нужно число/);
  assert.equal((await dataOf(id)).data.idx, 0);
  await send(text(id, '30к')); assert.match(last(id).text, /Шаг 2 из 8/);
  await skip(id, 'd'); assert.match(last(id).text, /Шаг 3 из 8/);                            // 26 дней по умолчанию
  await send(text(id, '12000')); assert.match(last(id).text, /Шаг 4 из 8/);
  assert.ok(!btns(last(id)).includes('cl:s:'), 'оплачиваемые дни аренды спрашиваются явно: кнопки «Пропустить» нет');
  await send(text(id, '26')); assert.match(last(id).text, /Шаг 5 из 8/);
  await send(text(id, '5000')); await send(text(id, '10%')); await skip(id, 'd'); await send(text(id, '20к'));
  const r = last(id);
  assert.match(r.text, /Чистый заработок водителя/); assert.match(r.text, /На руки: 240 000 ₸ в месяц/); assert.match(r.text, /нужна выручка не меньше 19 744 ₸/);
  for (const u of ['taxirent.test/cars', 'taxirent.test/account', 't.me/TaxiRent_kz', 't.me/TaxiRent_Drivers', 'cl:r:d']) assert.ok(btns(r).includes(u), u);
  assert.equal(await stepOf(id), null, 'состояние очищено');
  assert.equal((await q('SELECT count(*)::int n FROM users u JOIN telegram_accounts t ON t.user_id=u.id WHERE t.tg_id=$1 AND u.phone IS NOT NULL', [id]))[0].n, 0, 'телефон не требуется и не создаётся');
});

test('M9: калькулятор арендодателя: диалог и результат; устаревшие кнопки не действуют; отмена', async () => {
  const id = 2003;
  await send(cmd(id, '/calc')); await send(cb(id, 'cl:n:o')); assert.match(last(id).text, /Шаг 1 из 7/);
  await send(text(id, '9 млн')); await send(text(id, '10000'));
  const old = `cl:s:o:${await sidOf(id)}:2`; await send(cb(id, old));                                    // простой по умолчанию 4
  const before = calls.length; await send(cb(id, old));                                                  // повторное нажатие той же кнопки — устарело
  assert.ok(calls.slice(before).some((c) => c.method === 'answerCallbackQuery' && /устарело/.test(c.payload.text)));
  assert.equal((await dataOf(id)).data.idx, 3, 'повтор не сдвинул шаг');
  await send(text(id, '20000')); await send(text(id, '120000')); await skip(id, 'o'); await skip(id, 'o');
  const r = last(id); assert.match(r.text, /Доходность арендодателя/); assert.match(r.text, /Чистый доход: 230 000 ₸/); assert.match(r.text, /Окупаемость.*3,3 г/);
  assert.ok(btns(r).includes('cl:add')); assert.ok(btns(r).includes('t.me/+-TV7y6ZZqM1kMWNi')); assert.equal(await stepOf(id), null);
  await send(cb(id, 'cl:n:o')); const sid = await sidOf(id); await send(cb(id, `cl:x:${sid}`)); assert.equal(await stepOf(id), null); assert.match(last(id).text, /отменён/);
  const b2 = calls.length; await send(cb(id, `cl:x:${sid}`)); assert.ok(calls.slice(b2).some((c) => c.method === 'answerCallbackQuery' && /устарело/.test(c.payload.text)), 'повторная отмена');
});

test('M10: калькулятор не затирает незавершённое объявление, а своё состояние не считается черновиком', async () => {
  const id = 2004; await withPhone(id);
  await send(text(id, MENU.add)); assert.equal(await stepOf(id), 'make');
  await send(text(id, MENU.calc)); await send(cb(id, 'cl:n:d'));
  assert.match(last(id).text, /Сначала завершите текущее действие/); assert.equal(await stepOf(id), 'make', 'черновик цел');
  await send(cmd(id, '/cancel')); assert.equal(await stepOf(id), null);
  await send(cb(id, 'cl:n:d')); assert.equal(await stepOf(id), 'calc:driver');
  await send(cmd(id, '/start')); assert.match(last(id).text, /^Выберите действие:$/, 'старт не говорит о «незавершённом объявлении»');
  await send(cb(id, 'cl:n:o')); await send(text(id, MENU.add));                                           // «Сдать автомобиль» заменяет состояние калькулятора
  assert.equal(await stepOf(id), 'make'); assert.match(last(id).text, /Марка автомобиля/);
});

test('M11: прежние подписи кнопок работают; «Мои автомобили» без объявлений подсказывает, что делать', async () => {
  const id = 2005; await withPhone(id);
  await send(text(id, '➕ Добавить авто')); assert.equal(await stepOf(id), 'make'); await send(cmd(id, '/cancel'));
  await send(text(id, '📋 Мои объявления')); assert.match(last(id).text, /пока нет объявлений/);
  await send(text(id, MENU.mine)); assert.match(last(id).text, /пока нет объявлений/);
});

test('M12: «Клуб владельцев» — ссылка всем пользователям, в т.ч. без регистрации и без объявлений', async () => {
  const id = 2006;
  await send(text(id, MENU.club)); assert.ok(btns(last(id)).includes('t.me/+-TV7y6ZZqM1kMWNi'));
  await withPhone(id); await send(text(id, MENU.club)); assert.ok(btns(last(id)).includes('t.me/+-TV7y6ZZqM1kMWNi'));
  await send(cb(id, 'cl:n:o')); await send(text(id, '9 млн')); await send(text(id, '10000')); await skip(id, 'o');
  await send(text(id, '20000')); await send(text(id, '120000')); await skip(id, 'o'); await skip(id, 'o');
  assert.ok(btns(last(id)).includes('t.me/+-TV7y6ZZqM1kMWNi'), 'клуб в кнопках результата арендодателя');
});

test('M12b: реальные ссылки из конфигурации проходят проверку', () => {
  const l = resolveBotLinks({ CHANNEL_URL: 'https://t.me/TaxiRent_kz', DRIVERS_CHAT_URL: 'https://t.me/TaxiRent_Drivers', OWNERS_CLUB_URL: 'https://t.me/+-TV7y6ZZqM1kMWNi' }, '');
  assert.equal(l.channel, 'https://t.me/TaxiRent_kz'); assert.equal(l.driversChat, 'https://t.me/TaxiRent_Drivers'); assert.equal(l.ownersClub, 'https://t.me/+-TV7y6ZZqM1kMWNi');
});

test('M15: калькуляторы — нулевая и отрицательная прибыль, налог при убытке, граничные значения', () => {
  const d = { revenue: 15000, workDays: 26, rent: 8000, rentDays: 26, fuel: 4000, commission: 0, tax: 0, other: 78000 };
  assert.equal(driverCalc(d).net, 0); assert.equal(driverCalc(d).netPerWorkDay, 0); assert.equal(driverCalc(d).breakEvenDay, 15000);
  assert.match(driverText(d), /На руки: 0 ₸/);
  const neg = driverCalc({ ...d, revenue: 10000, tax: 10 });
  assert.equal(neg.tax, 26000);                                      // налог от дохода после комиссии, не от прибыли
  assert.equal(neg.net, 260000 - 26000 - 208000 - 104000 - 78000);
  assert.equal(driverCalc({ ...d, revenue: 0 }).tax, 0);
  assert.equal(driverCalc({ ...d, workDays: 1, rentDays: 30 }).rent, 240000);
  assert.equal(driverCalc({ ...d, commission: 99, tax: 99 }).breakEvenDay! > 0, true);
  assert.ok(Number.isFinite(driverCalc({ ...d, workDays: 1 }).netPerWorkDay));
  const o = { carPrice: 9_000_000, rentDay: 10000, downtime: 4, service: 20000, otherYear: 120000, tax: 10, deprec: 10 };
  assert.equal(ownerCalc(o).tax, 26000); assert.equal(ownerCalc(o).cash, 204000);
  assert.equal(Math.round(ownerCalc(o).paybackYears! * 100) / 100, 3.68);
  const zero = ownerCalc({ ...o, rentDay: 0, tax: 0 }); assert.equal(zero.revenue, 0); assert.equal(zero.cash, -30000); assert.equal(zero.paybackYears, null);
  const be = ownerCalc({ ...o, rentDay: 1000, downtime: 0, tax: 0 }); assert.equal(be.cash, 0); assert.equal(be.paybackYears, null);
  const noDep = ownerCalc({ ...o, deprec: 0 }); assert.equal(noDep.depMonth, 0); assert.equal(noDep.afterDep, noDep.cash);
  const posCashNegDep = ownerCalc({ ...o, rentDay: 2500, tax: 0, service: 0, otherYear: 0 });   // 26 дн × 2 500 = 65 000 ₸; амортизация 75 000 ₸/мес
  assert.equal(posCashNegDep.cash, 65000); assert.equal(posCashNegDep.depMonth, 75000); assert.equal(posCashNegDep.afterDep, -10000); assert.ok(posCashNegDep.yieldYearAfterDep < 0);
  assert.match(ownerText({ ...o, rentDay: 2500, tax: 0, service: 0, otherYear: 0 }), /−10 000 ₸/);
  const posAfter = ownerCalc({ ...o, rentDay: 4000, tax: 0, service: 0, otherYear: 0 }); assert.equal(posAfter.cash, 104000); assert.equal(posAfter.afterDep, 29000);
  assert.match(ownerText({ ...o, rentDay: 0 }), /не окупается/); assert.ok(!/NaN|Infinity/.test(ownerText({ ...o, carPrice: 1 })) && !/NaN|Infinity/.test(driverText({ ...d, workDays: 1 })));
});

test('M16: незавершённое объявление сохраняется при переходах по всем разделам меню и в каждом шаге', async () => {
  const id = 2008; await withPhone(id);
  await send(text(id, MENU.add)); await send(text(id, 'Toyota')); assert.equal(await stepOf(id), 'model');
  const snap = async () => JSON.stringify((await q('SELECT step, data FROM bot_state WHERE tg_id=$1', [id]))[0]);
  const before = await snap();
  for (const t of [MENU.find, MENU.cabinet, MENU.channel, MENU.drivers, MENU.club, MENU.help, MENU.calc, MENU.mine, '📋 Мои объявления', MENU.add, '➕ Добавить авто', '/help', '/calc', '/my']) {
    await send(t.startsWith('/') ? cmd(id, t) : text(id, t));
    assert.equal(await snap(), before, 'состояние изменилось после: ' + t);
  }
  for (const d of ['cl:n:d', 'cl:n:o', 'cl:r:d', 'cl:r:o', 'cl:s:d:deadbeef:1', 'cl:x:deadbeef', 'cl:add']) { await send(cb(id, d)); assert.equal(await snap(), before, 'после callback ' + d); }
  await send(text(id, 'Camry')); assert.equal(await stepOf(id), 'year', 'мастер продолжает с того же места');
  await send(cmd(id, '/start')); assert.equal(await stepOf(id), 'year');
  await send(cmd(id, '/cancel')); assert.equal(await stepOf(id), null);
});

test('M17: «Сдать автомобиль» в калькуляторе не ломает черновик, а ввод числа в мастере не уходит в калькулятор', async () => {
  const id = 2009; await withPhone(id);
  await send(cb(id, 'cl:n:d')); assert.equal(await stepOf(id), 'calc:driver');
  await send(text(id, MENU.add)); assert.equal(await stepOf(id), 'make');
  await send(text(id, '30000')); assert.equal(await stepOf(id), 'model', 'число воспринято мастером (марка), а не калькулятором');
  assert.equal((await q('SELECT count(*)::int n FROM bot_state WHERE tg_id=$1 AND step LIKE $2', [id, 'calc:%']))[0].n, 0);
});

test('M13: в группах кнопки меню не отвечают', async () => {
  const before = calls.length;
  await send({ update_id: uid++, message: { message_id: msgId++, date: 0, chat: { id: -100500, type: 'supergroup', title: 'g' }, from: from(2007), text: MENU.calc } });
  assert.equal(calls.slice(before).filter((c) => c.method === 'sendMessage').length, 0);
});

test('M14: шаги описаны полно: у каждого есть подсказка, диапазон и (для необязательных) значение по умолчанию внутри диапазона', () => {
  for (const s of [...DRIVER_STEPS, ...OWNER_STEPS]) {
    assert.ok(s.prompt.length > 10 && s.min < s.max, s.key);
    if (s.def !== undefined && s.def >= 0) assert.ok(s.def >= s.min && s.def <= s.max, s.key);
  }
});

test('M18 (F1): /start без телефона показывает меню; телефон запрашивается при размещении; deep-link не затронут', async () => {
  const id = 2010;
  await send(cmd(id, '/start'));
  assert.ok(texts({ keyboard: last(id).reply_markup.keyboard }).includes(MENU.calc)); assert.ok(!btns(last(id)).includes('request_contact'));
  assert.equal(await stepOf(id), null, 'состояние «phone» не создаётся');
  await send(text(id, MENU.find)); assert.ok(btns(last(id)).includes('taxirent.test/cars/'));
  await send(text(id, MENU.add)); assert.ok(btns(last(id)).includes('request_contact')); assert.equal(await stepOf(id), null);
  await send({ update_id: uid++, message: { message_id: msgId++, date: 0, chat: chat(id), from: from(id), contact: { phone_number: '77001112233', first_name: 'U', user_id: id } } });
  await send(text(id, MENU.add)); assert.equal(await stepOf(id), 'make'); assert.match(last(id).text, /Марка/);
  const id2 = 2011; await send(text(id2, '/start abc', { entities: [{ type: 'bot_command', offset: 0, length: 6 }] })); assert.match(last(id2).text, /недействительна/);   // deep-link идёт прежним путём
});

test('M19 (F2): кнопки привязаны к сессии и шагу; старые не меняют новый расчёт; в группах не работают', async () => {
  const id = 2012;
  await send(cb(id, 'cl:n:d')); const sid1 = await sidOf(id); await send(text(id, '30000'));
  const oldSkip = `cl:s:d:${sid1}:1`, oldCancel = `cl:x:${sid1}`;
  await send(cb(id, 'cl:n:d')); const sid2 = await sidOf(id); assert.notEqual(sid1, sid2);
  const snap = async () => JSON.stringify(await dataOf(id)); const s0 = await snap();
  for (const d of [oldSkip, oldCancel]) { const b = calls.length; await send(cb(id, d)); assert.equal(await snap(), s0, d); assert.ok(calls.slice(b).some((c) => c.method === 'answerCallbackQuery' && /устарело/.test(c.payload.text)), d); }
  { const b = calls.length; await send(cb(id, 'cl:r:d')); assert.equal(await snap(), s0, 'пересчёт не затирает идущий расчёт'); assert.ok(calls.slice(b).some((c) => c.method === 'sendMessage' && /Сначала завершите/.test(c.payload.text))); }
  const sid3 = `cl:s:d:${sid2}:0`; await send(cb(id, sid3)); assert.equal(await snap(), s0, 'шаг 0 без значения по умолчанию кнопкой не проходится');
  await send(cb(id, `cl:s:d:${sid2}:1`)); assert.equal(await snap(), s0, 'шаг ещё не достигнут');
  const sb = calls.length; await send(groupCb(id, 'cl:n:d')); await send(groupCb(id, `cl:x:${sid2}`)); await send(groupCb(id, `cl:s:d:${sid2}:0`)); await send(groupCb(id, 'cl:add')); await send(groupCb(id, 'cl:r:d'));
  assert.equal(await snap(), s0, 'группа не меняет состояние'); assert.equal(calls.slice(sb).filter((c) => c.method === 'sendMessage').length, 0, 'в группе нет ответов');
});

test('M20 (F3): параллельные и запоздавшие действия не портят состояние', async () => {
  // двойной тап «Пропустить» ×10 → ровно один шаг вперёд
  let id = 2013; await send(cb(id, 'cl:n:d')); await send(text(id, '30000'));
  let st = await dataOf(id); const data = `cl:s:d:${st.data.sid}:1`;
  await Promise.all(Array.from({ length: 10 }, () => send(cb(id, data))));
  st = await dataOf(id); assert.equal(st.data.idx, 2); assert.deepEqual(st.data.vals, [30000, 26]);
  assert.equal(sent(id).filter((c) => /Шаг 3 из 8/.test(c.payload.text)).length, 1, 'следующий вопрос задан ровно один раз');
  // два одновременных текстовых ответа на один шаг → принят один
  id = 2014; await send(cb(id, 'cl:n:d'));
  await Promise.all([send(text(id, '20000')), send(text(id, '40000'))]);
  st = await dataOf(id); assert.equal(st.data.idx, 1); assert.equal(st.data.vals.length, 1); assert.ok([20000, 40000].includes(st.data.vals[0]));
  assert.equal(sent(id).filter((c) => /Шаг 2 из 8/.test(c.payload.text)).length, 1, 'принят один из двух ответов');
  // запоздавшие действия калькулятора против начинающегося объявления: итог — всегда черновик, без следов калькулятора
  id = 2015; await withPhone(id); await send(cb(id, 'cl:n:d')); await send(text(id, '30000')); const old = await dataOf(id);
  await Promise.all([send(text(id, MENU.add)), ...Array.from({ length: 6 }, () => send(cb(id, `cl:s:d:${old.data.sid}:1`))), send(cb(id, `cl:x:${old.data.sid}`))]);
  st = await dataOf(id); assert.ok(st === undefined || st.step === 'make', 'итог: ' + st?.step); if (st) assert.equal(st.data.vals, undefined);
  // черновик с прогрессом не затрагивается ни запоздавшими кнопками, ни одновременным стартом калькулятора
  id = 2016; await withPhone(id); await send(cb(id, 'cl:n:o')); const o = await dataOf(id);
  await send(text(id, MENU.add)); await send(text(id, 'Kia')); const draft = JSON.stringify(await dataOf(id)); assert.match(draft, /"model"/);
  await Promise.all([...Array.from({ length: 5 }, () => send(cb(id, 'cl:n:d'))), ...Array.from({ length: 5 }, () => send(cb(id, `cl:s:o:${o.data.sid}:2`))), send(cb(id, `cl:x:${o.data.sid}`)), send(cb(id, 'cl:r:o'))]);
  assert.equal(JSON.stringify(await dataOf(id)), draft, 'черновик неизменен');
  // запоздавший ответ против нового расчёта
  id = 2017; await send(cb(id, 'cl:n:d')); const a = await dataOf(id); await send(cb(id, 'cl:n:o'));
  const b = JSON.stringify(await dataOf(id)); await send(cb(id, `cl:x:${a.data.sid}`)); await send(cb(id, `cl:s:d:${a.data.sid}:1`)); assert.equal(JSON.stringify(await dataOf(id)), b);
  // последний шаг + одновременная отмена: результат либо один, либо ни одного; состояние пусто
  id = 2018; await send(cb(id, 'cl:n:o')); for (const t of ['9 млн', '10000']) await send(text(id, t));
  for (let i = 0; i < 4; i++) await skip(id, 'o');
  const n0 = sent(id).length; const stx = await dataOf(id); assert.equal(stx.data.idx, 6);
  await Promise.all([skip(id, 'o'), skip(id, 'o'), send(cmd(id, '/cancel'))]);
  assert.equal(await dataOf(id), undefined); assert.ok(sent(id).filter((c) => /Доходность арендодателя/.test(c.payload.text ?? '')).length <= 1);
  void n0;
});

test('M21 (F4): единицы ввода строгие, дни — целые 0–30, нулевая выручка допустима, дни аренды без значения по умолчанию', () => {
  const [revenue, workDays, , rentDays] = DRIVER_STEPS; const commission = DRIVER_STEPS[5], carPrice = OWNER_STEPS[0], downtime = OWNER_STEPS[2], rentDay = OWNER_STEPS[1];
  assert.equal(rentDays.def, undefined); assert.equal(workDays.max, 30); assert.equal(rentDays.max, 30); assert.equal(downtime.max, 30);
  for (const st of [workDays, rentDays, downtime]) {
    assert.equal(parseAmount('26', st), 26); assert.equal(parseAmount('30', st), 30); assert.equal(parseAmount('31', st), null);
    for (const bad of ['26.5', '26,5', '26 дн', '26дн', '26к', '26%', '26 ₸', '1e1', '٢٦', '-1', ' ', '0x1a']) assert.equal(parseAmount(bad, st), null, bad);
  }
  assert.equal(parseAmount('0', rentDays), 0); assert.equal(parseAmount('0', downtime), 0); assert.equal(parseAmount('0', workDays), null);
  assert.equal(parseAmount('0', revenue), 0); assert.equal(parseAmount('0', rentDay), 0);
  for (const bad of ['15%', '5 дн', '10 дней', '5 руб']) assert.equal(parseAmount(bad, revenue), null, bad);
  assert.equal(parseAmount('15 %', commission), 15); assert.equal(parseAmount('12,5%', commission), 12.5); assert.equal(parseAmount('99', commission), 99); assert.equal(parseAmount('100', commission), null);
  for (const bad of ['15 тг', '15 ₸', '15к', '15 млн', '15 дн']) assert.equal(parseAmount(bad, commission), null, bad);
  assert.equal(parseAmount('9 млн', carPrice), 9_000_000); assert.equal(parseAmount('9 млн %', carPrice), null);
  const zero = driverCalc({ revenue: 0, workDays: 26, rent: 12000, rentDays: 30, fuel: 5000, commission: 10, tax: 10, other: 0 });
  assert.equal(zero.gross, 0); assert.equal(zero.tax, 0); assert.equal(zero.net, -(360000 + 130000)); assert.ok(Number.isFinite(zero.breakEvenDay!));
  const ownerZero = ownerCalc({ carPrice: 9e6, rentDay: 0, downtime: 0, service: 0, otherYear: 0, tax: 0, deprec: 10 }); assert.equal(ownerZero.revenue, 0); assert.equal(ownerZero.paybackYears, null);
});

test('M22 (F4): в диалоге нецелые дни и чужие единицы отклоняются, нулевая выручка принимается', async () => {
  const id = 2019; await send(cb(id, 'cl:n:d'));
  await send(text(id, '0')); assert.match(last(id).text, /Шаг 2 из 8/);                              // нулевая выручка принята
  await send(text(id, '25.5')); assert.match(last(id).text, /Нужно число/); assert.match(last(id).text, /целое от 1 до 30/);
  await send(text(id, '31')); assert.match(last(id).text, /Нужно число/);
  await send(text(id, '25 дн')); assert.match(last(id).text, /Нужно число/);
  await send(text(id, '25')); assert.match(last(id).text, /Шаг 3 из 8/);
  await send(text(id, '12000')); await send(text(id, '30')); assert.match(last(id).text, /Шаг 5 из 8/);
  await send(text(id, '5000')); await send(text(id, '10к')); assert.match(last(id).text, /Нужно число/);   // «к» в процентах недопустимо
  assert.equal((await dataOf(id)).data.idx, 5);
});
