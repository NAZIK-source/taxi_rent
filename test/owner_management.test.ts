import './env.js';
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { pool, q } from '../src/db.js';
import { config } from '../src/config.js';
import { createBot, ownerKeyboard } from '../src/bot/bot.js';
import { bootstrapAdmins } from '../src/services/adminAuth.js';
import { approveListing, blockListing } from '../src/services/moderation.js';
import { enqueueChannelSync, processChannelJobs } from '../src/services/channelQueue.js';
import { channelPostUrl, contactKeyboard, listingCaption } from '../src/services/channel.js';
import { brandDisplay, changeOwnerStatus, changePrice, createCarListing, normalizeName, OWNER_TRANSITIONS, upsertTelegramUser } from '../src/services/listings.js';
import { buildServer } from '../src/api/server.js';
import { car, fakeApi, makeAdmin, resetDb } from './helpers.js';

// ---------- имитация Telegram (сеть не используется) ----------
const ADMIN_TG = 880001;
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
const mkOwner = (tg: number) => upsertTelegramUser({ id: tg, username: 'user' + tg, name: 'U' + tg });
const mkActive = async (ownerId: number, o: object = {}) => {
  const id = await createCarListing(ownerId, car({ make: 'byd', model: 'destroyer 05', year: 2025, priceDay: 15000, contactPhone: '+77015550001', contactTelegram: 'rio_owner', ...o }));
  await approveListing(id, admin.user.id);
  return id;
};

before(async () => {
  await resetDb();
  (config as any).channelId = '@test_channel';
  (config as any).channelShowPhone = true;
  admin = await makeAdmin(ADMIN_TG);
  await bootstrapAdmins([ADMIN_TG]);
});
beforeEach(async () => { calls.length = 0; failEdit = false; await q('DELETE FROM channel_jobs'); await q('DELETE FROM channel_posts'); });
after(async () => { await pool.end(); });

// ---------- ЗАДАЧА 3: статусы ----------

test('переходы владельца: active→rented→paused→active и все допустимые, недопустимые отклоняются', async () => {
  const o = await mkOwner(881001);
  const id = await mkActive(o.id);
  const order: Array<'rented' | 'paused' | 'active'> = ['rented', 'paused', 'active'];
  for (const to of order) { assert.equal((await changeOwnerStatus(id, o.id, to)).result, 'changed', to); assert.equal((await row(id)).status, to); }
  for (const [from, tos] of Object.entries(OWNER_TRANSITIONS)) {
    for (const t of tos) {
      await q(`UPDATE listings SET status=$2 WHERE id=$1`, [id, from]);
      assert.equal((await changeOwnerStatus(id, o.id, t)).result, 'changed', `${from}→${t}`);
    }
    await q(`UPDATE listings SET status=$2 WHERE id=$1`, [id, from]);
    assert.equal((await changeOwnerStatus(id, o.id, from as any)).result, 'same', `${from}→${from}`);
  }
});

test('статус: чужое объявление, архив, модерация не обходится (pending/rejected/blocked → active нельзя)', async () => {
  const o = await mkOwner(881002), other = await mkOwner(881003);
  const id = await mkActive(o.id);
  assert.equal((await changeOwnerStatus(id, other.id, 'paused')).result, 'notfound');
  assert.equal((await row(id)).status, 'active');
  const pend = await createCarListing(o.id, car({ model: 'p' }));
  for (const st of ['pending', 'rejected', 'blocked', 'draft']) {
    await q(`UPDATE listings SET status=$2 WHERE id=$1`, [pend, st]);
    for (const t of ['active', 'rented', 'paused'] as const) {
      assert.equal((await changeOwnerStatus(pend, o.id, t)).result, 'forbidden', `${st}→${t}`);
      assert.equal((await row(pend)).status, st, 'статус не изменился');
    }
  }
  await q(`UPDATE listings SET status='archived' WHERE id=$1`, [pend]);
  assert.equal((await changeOwnerStatus(pend, o.id, 'active')).result, 'notfound');
});

test('смена статуса и задача синхронизации — одна транзакция; повтор того же статуса задачу не создаёт', async () => {
  const o = await mkOwner(881004);
  const id = await mkActive(o.id);
  await q('DELETE FROM channel_jobs WHERE listing_id=$1', [id]);
  await changeOwnerStatus(id, o.id, 'rented');
  const v1 = (await job(id)).version;
  assert.equal((await job(id)).status, 'pending');
  assert.equal((await changeOwnerStatus(id, o.id, 'rented')).result, 'same');
  assert.equal((await job(id)).version, v1, 'повтор не ставит новую задачу');
});

test('кнопки владельца: только доступные переходы, текущий статус указан явно', async () => {
  const o = await mkOwner(881005);
  const id = await mkActive(o.id);
  await send(text(881005, '📋 Мои объявления'));
  const m = to(881005, 'sendMessage').at(-1)!;
  assert.match(m.payload.text, /📌 Статус: 🟢 Свободна/);
  assert.doesNotMatch(m.payload.text, /#—/);
  const d = kbData(m.payload.reply_markup);
  assert.deepEqual(d.filter((x) => x.startsWith('st:')).sort(), [`st:${id}:paused`, `st:${id}:rented`]);
  const labels = (m.payload.reply_markup.inline_keyboard as any[]).flat().map((b) => b.text);
  assert.ok(labels.includes('🔴 Занята') && labels.includes('⏸ Пауза') && labels.includes('💰 Изменить цену') && !labels.includes('💰 Цена'));
  assert.ok(!labels.includes('🟢 Свободна'));
  assert.ok(d.includes(`https://taxirent.test/car/?id=${id}`), '«На сайте»');
  // rented / paused
  for (const [st, want, label] of [['rented', ['active', 'paused'], '🟢 Свободна'], ['paused', ['active', 'rented'], '🟢 Возобновить']] as const) {
    const kb = ownerKeyboard({ id, status: st, slug: 'x' }) as any;
    assert.deepEqual(kbData(kb).filter((x) => x.startsWith('st:')).sort(), want.map((w) => `st:${id}:${w}`).sort());
    assert.ok((kb.inline_keyboard as any[]).flat().some((b: any) => b.text === label), label);
  }
  // pending: нет смены статуса, но можно менять цену
  const kbp = ownerKeyboard({ id, status: 'pending', slug: 'x' }) as any;
  assert.deepEqual(kbData(kbp).filter((x) => x.startsWith('st:')), []);
  assert.ok(kbData(kbp).includes(`price:${id}`));
});

test('бот: цикл статусов обновляет карточку и клавиатуру; повторные и устаревшие нажатия безопасны', async () => {
  const o = await mkOwner(881006);
  const id = await mkActive(o.id);
  await send(cb(881006, `st:${id}:rented`));
  assert.equal((await row(id)).status, 'rented');
  let e = lastEdit().payload;
  assert.match(e.text, /Статус: 🔴 Занята/);
  assert.deepEqual(kbData(e.reply_markup).filter((x: string) => x.startsWith('st:')).sort(), [`st:${id}:active`, `st:${id}:paused`]);
  await send(cb(881006, `st:${id}:paused`));
  assert.equal((await row(id)).status, 'paused');
  e = lastEdit().payload;
  assert.deepEqual(kbData(e.reply_markup).filter((x: string) => x.startsWith('st:')).sort(), [`st:${id}:active`, `st:${id}:rented`]);
  const v = (await job(id)).version;
  await send(cb(881006, `st:${id}:paused`));            // повторное нажатие
  assert.match(lastAnswer().text, /Уже установлен/);
  assert.equal((await job(id)).version, v, 'повтор не создаёт задач');
  await send(cb(881006, `st:${id}:active`));
  assert.equal((await row(id)).status, 'active');
  await send(cb(881006, `st:${id}:active`));            // устаревшая кнопка «Свободна»
  assert.match(lastAnswer().text, /Уже установлен/);
  await Promise.all([send(cb(881006, `st:${id}:rented`)), send(cb(881006, `st:${id}:rented`))]);
  assert.equal((await row(id)).status, 'rented');
});

test('бот: чужое объявление и неодобренное — статус не меняется', async () => {
  const o = await mkOwner(881007), other = await mkOwner(881008);
  const id = await mkActive(o.id);
  await send(cb(881008, `st:${id}:paused`));
  assert.equal((await row(id)).status, 'active');
  assert.equal(lastAnswer().show_alert, true);
  const pend = await createCarListing(o.id, car({ model: 'pnd' }));
  await send(cb(881007, `st:${pend}:active`));
  assert.equal((await row(pend)).status, 'pending', 'модерация не обходится');
  await send(cb(881007, `st:${id}:hacked`));
  assert.equal((await row(id)).status, 'active');
});

// ---------- ЗАДАЧИ 1–2: контакты и канал ----------

test('API: флаги контактов — только у active; rented/paused всё false, контакт не выдаётся и событий нет, при active возвращается', async () => {
  const app = buildServer();
  const o = await mkOwner(881010);
  const id = await mkActive(o.id);
  const flags = async () => (await app.inject({ url: `/api/listings/${id}` })).json();
  assert.deepEqual((await flags()).contacts, { call: true, whatsapp: true, telegram: true });
  for (const st of ['rented', 'paused'] as const) {
    await changeOwnerStatus(id, o.id, st);
    const l = await flags();
    assert.equal(l.status, st);
    assert.deepEqual(l.contacts, { call: false, whatsapp: false, telegram: false });
    assert.doesNotMatch(JSON.stringify(l), /7701555|rio_owner|wa\.me|t\.me/);
    for (const kind of ['call', 'whatsapp', 'telegram']) {
      const r = await app.inject({ method: 'POST', url: `/api/listings/${id}/contact`, payload: { kind } });
      assert.equal(r.statusCode, 404);
      assert.doesNotMatch(r.body, /7701555|rio_owner/);
    }
    assert.equal((await q('SELECT count(*)::int n FROM contact_events WHERE listing_id=$1', [id]))[0].n, 0);
    const list = (await app.inject({ url: '/api/listings' })).json();
    assert.ok(!JSON.stringify(list).includes(`"id":${id},`) && !(list.items ?? list).some?.((x: any) => x.id === id), 'в каталоге нет');
    assert.equal((await app.inject({ url: `/api/listings/${id}` })).statusCode, 200, 'карточка по прямой ссылке открыта');
  }
  await changeOwnerStatus(id, o.id, 'active');
  assert.deepEqual((await flags()).contacts, { call: true, whatsapp: true, telegram: true });
  assert.equal((await app.inject({ method: 'POST', url: `/api/listings/${id}/contact`, payload: { kind: 'call' } })).statusCode, 200);
  await app.close();
});

test('канал: rented/paused — нет контактов и телефона (даже при CHANNEL_SHOW_PHONE=true), есть «Найти свободное авто» и «На сайте»; message_id тот же; при active контакты возвращаются', async () => {
  const o = await mkOwner(881011);
  const id = await mkActive(o.id);
  const { api, calls: ac } = fakeApi();
  await processChannelJobs(api);
  const sends = () => ac.filter((c) => c.method.startsWith('send')).length;
  assert.equal(sends(), 1);
  const post0 = (await q('SELECT message_id FROM channel_posts WHERE listing_id=$1', [id]))[0].message_id;
  const first = ac.find((c) => c.method === 'sendMessage')!.args[2];
  assert.match(String(ac.find((c) => c.method === 'sendMessage')!.args[1]), /📞 \+77015550001/, 'у active телефон показан (флаг включён)');
  assert.deepEqual(kbData(first.reply_markup).map((u: string) => u.replace(/^https:\/\/(t\.me|wa\.me)\/.*/, '$1')), ['t.me', 'wa.me', `https://taxirent.test/car/?id=${id}&src=tg`]);

  for (const st of ['rented', 'paused'] as const) {
    ac.length = 0;
    await changeOwnerStatus(id, o.id, st);
    await processChannelJobs(api);
    assert.equal(sends(), 0, 'новый пост не создаётся');
    const ed = ac.filter((c) => c.method === 'editMessageText' || c.method === 'editMessageCaption');
    assert.equal(ed.length, 1);
    assert.equal(ed[0].args[1], post0, 'message_id тот же');
    const body = JSON.stringify(ed[0].args);
    assert.doesNotMatch(body, /7701555|rio_owner|wa\.me|t\.me|📞/);
    assert.match(String(ed[0].args[2]?.caption ?? ed[0].args[2]), st === 'rented' ? /Автомобиль сейчас сдан/ : /приостановлено владельцем/);
    const kb = ed[0].args.at(-1).reply_markup;
    assert.deepEqual(kbData(kb), ['https://taxirent.test/cars/?src=tg', `https://taxirent.test/car/?id=${id}&src=tg`]);
    assert.deepEqual((kb.inline_keyboard as any[]).flat().map((b: any) => b.text), ['🚕 Найти свободное авто', '🌐 На сайте']);
    assert.ok((kb.inline_keyboard as any[]).flat().every((b: any) => b.url.endsWith('src=tg')), 'ссылки из канала несут метку');
    assert.equal((await q('SELECT message_id FROM channel_posts WHERE listing_id=$1', [id]))[0].message_id, post0);
  }
  ac.length = 0;
  await changeOwnerStatus(id, o.id, 'active');
  await processChannelJobs(api);
  const back = ac.filter((c) => c.method.startsWith('edit'))[0];
  assert.equal(back.args[1], post0);
  assert.match(JSON.stringify(back.args), /7701555/, 'телефон вернулся');
  assert.deepEqual(kbData(back.args.at(-1).reply_markup).map((u: string) => u.replace(/^https:\/\/(t\.me|wa\.me)\/.*/, '$1')), ['t.me', 'wa.me', `https://taxirent.test/car/?id=${id}&src=tg`]);
  assert.equal(sends(), 0);
  assert.equal((await q('SELECT count(*)::int n FROM channel_posts WHERE listing_id=$1', [id]))[0].n, 1);
});

test('подпись: телефон скрыт у rented/paused даже при CHANNEL_SHOW_PHONE=true; без публичного адреса кнопки снимаются явно', async () => {
  const l = { id: 5, make: 'Byd', model: 'Destroyer 05', year: 2025, city: 'Алматы', city_slug: 'almaty', slug: 'x', price_day: 15000, deposit: 0, contact_phone: '+77015550001', contact_telegram: 'rio_owner', status: 'active', taxi_apps: [] };
  assert.match(listingCaption(l, { forChannel: true }), /📞/);
  for (const st of ['rented', 'paused']) assert.doesNotMatch(listingCaption({ ...l, status: st }, { forChannel: true }), /📞|7701555/);
  assert.match(listingCaption({ ...l, status: 'rented' }), /🚕 BYD Destroyer 05/);
  const prev = listingCaption({ ...l, id: '—', status: 'draft', slug: '' }, { forChannel: true });
  assert.doesNotMatch(prev, /🆔|#—/);
  assert.match(listingCaption(l, { forChannel: true }), /🆔 #5/);
  const kb = contactKeyboard({ ...l, status: 'rented' }) as any;
  assert.ok(kb && !JSON.stringify(kb).match(/t\.me|wa\.me/));
});

test('архив/блокировка по-прежнему снимают пост из канала', async () => {
  const o = await mkOwner(881012);
  const id = await mkActive(o.id);
  const { api, calls: ac } = fakeApi();
  await processChannelJobs(api);
  await blockListing(id, admin.user.id, 'test');
  await processChannelJobs(api);
  assert.ok(ac.some((c) => c.method === 'deleteMessage'));
  assert.equal((await q('SELECT count(*)::int n FROM channel_posts WHERE listing_id=$1', [id]))[0].n, 0);
});

// ---------- ЗАДАЧА 4: цена ----------

test('бот: «Изменить цену» — актуальные данные, обновление цены, истории, карточки и очереди; без дублей', async () => {
  const o = await mkOwner(881020);
  const id = await mkActive(o.id);
  await q('DELETE FROM channel_jobs WHERE listing_id=$1', [id]);
  const h0 = (await q('SELECT count(*)::int n FROM price_history WHERE listing_id=$1', [id]))[0].n;
  await send(cb(881020, `price:${id}`));
  const prompt = to(881020, 'sendMessage').at(-1)!.payload;
  assert.equal(prompt.text, '💰 Изменение стоимости аренды\n\n🚕 BYD Destroyer 05, 2025\nТекущая цена: 15 000 ₸/сутки\n\nВведите новую стоимость за сутки.\nНапример: 16000');
  assert.deepEqual(kbData(prompt.reply_markup), [`pc:${id}`]);
  assert.equal((prompt.reply_markup.inline_keyboard[0][0] as any).text, '❌ Отмена');
  await send(text(881020, '16000'));
  const l = await row(id);
  assert.equal(l.price_day, 16000);
  assert.equal((await q('SELECT count(*)::int n FROM price_history WHERE listing_id=$1', [id]))[0].n, h0 + 1);
  assert.equal((await q('SELECT price_day FROM price_history WHERE listing_id=$1 ORDER BY id DESC LIMIT 1', [id]))[0].price_day, 16000);
  assert.equal((await job(id)).status, 'pending');
  const ed = calls.filter((c) => c.method === 'editMessageText' && c.payload.message_id === CARD_MSG).at(-1)!.payload;
  assert.match(ed.text, /16 000 ₸\/сутки/);
  assert.match(ed.text, /Статус: 🟢 Свободна/);
  assert.ok(kbData(ed.reply_markup).includes(`st:${id}:rented`), 'клавиатура актуальна');
  assert.match(to(881020, 'sendMessage').at(-1)!.payload.text, /✅ Цена обновлена: 16 000 ₸\/сутки/);
  assert.equal((await q('SELECT count(*)::int n FROM bot_state WHERE tg_id=881020'))[0].n, 0);
  assert.equal((await q('SELECT count(*)::int n FROM listings WHERE owner_id=$1', [o.id]))[0].n, 1, 'дубликата объявления нет');
  // пост канала редактируется (message_id тот же), новых не создаётся
  const { api, calls: ac } = fakeApi();
  await q('INSERT INTO channel_posts (listing_id, chat_id, message_id, has_photo) VALUES ($1,-1001,555,false) ON CONFLICT DO NOTHING', [id]);
  await processChannelJobs(api);
  assert.equal(ac.filter((c) => c.method.startsWith('send')).length, 0);
  assert.equal(ac.find((c) => c.method === 'editMessageText')!.args[1], 555);
  assert.match(String(ac.find((c) => c.method === 'editMessageText')!.args[2]), /16 000 ₸\/сутки/);
});

test('цена: та же цена, ошибочный ввод, отмена, повторы', async () => {
  const o = await mkOwner(881021);
  const id = await mkActive(o.id);
  const hist = async () => (await q('SELECT count(*)::int n FROM price_history WHERE listing_id=$1', [id]))[0].n as number;
  await send(cb(881021, `price:${id}`));
  for (const bad of ['abc', '-5', '0', '12,5', '99999999999', '']) {
    await send(text(881021, bad || ' '));
    assert.equal((await row(id)).price_day, 15000, bad);
  }
  assert.equal((await q('SELECT count(*)::int n FROM bot_state WHERE tg_id=881021 AND step=\'new_price\''))[0].n, 1, 'ввод ждёт корректную цену');
  const h = await hist();
  await send(text(881021, '15000'));                          // та же цена
  assert.match(to(881021, 'sendMessage').at(-1)!.payload.text, /без изменений/);
  assert.equal(await hist(), h);
  // отмена
  await send(cb(881021, `price:${id}`));
  const pm = mid;
  await send(cb(881021, `pc:${id}`, pm));
  assert.equal(lastAnswer().text, 'Отменено');
  assert.match(lastEdit().payload.text, /отменено/);
  assert.equal((await q('SELECT count(*)::int n FROM bot_state WHERE tg_id=881021'))[0].n, 0);
  await send(cb(881021, `pc:${id}`, pm));                    // повторная «Отмена»
  assert.match(lastAnswer().text, /неактуально/);
  await send(text(881021, '17000'));                           // после отмены число цену не меняет
  assert.equal((await row(id)).price_day, 15000);
  assert.equal(await hist(), h);
  // двойная отправка цены
  await send(cb(881021, `price:${id}`));
  await Promise.all([send(text(881021, '18000')), send(text(881021, '18000'))]);
  assert.equal((await row(id)).price_day, 18000);
  assert.equal(await hist(), h + 1, 'одна запись истории');
});

test('цена: чужое объявление и неактивные статусы', async () => {
  const o = await mkOwner(881022), other = await mkOwner(881023);
  const id = await mkActive(o.id);
  await send(cb(881023, `price:${id}`));
  assert.equal(lastAnswer().show_alert, true);
  assert.equal((await q('SELECT count(*)::int n FROM bot_state WHERE tg_id=881023'))[0].n, 0);
  // подделанное состояние чужого пользователя не даёт менять цену
  await q(`INSERT INTO bot_state (tg_id, step, data) VALUES (881023,'new_price',$1)`, [{ id, promptMsg: 5 }]);
  await send(text(881023, '1'.padEnd(5, '0')));
  assert.equal((await row(id)).price_day, 15000);
  assert.match(to(881023, 'sendMessage').at(-1)!.payload.text, /не найдено/);
  assert.equal(await changePrice(id, other.id, 1000), null);
  await q(`UPDATE listings SET status='blocked' WHERE id=$1`, [id]);
  assert.equal(await changePrice(id, o.id, 1000), null);
  await q(`UPDATE listings SET status='rented' WHERE id=$1`, [id]);
  assert.ok(await changePrice(id, o.id, 15500), 'на rented/paused цену менять можно');
  assert.match(String((await row(id)).price_day), /15500/);
});

test('цена: исходное сообщение недоступно для правки → владелец получает новую актуальную карточку', async () => {
  const o = await mkOwner(881024);
  const id = await mkActive(o.id);
  await send(cb(881024, `price:${id}`));
  failEdit = true;
  await send(text(881024, '16500'));
  assert.equal((await row(id)).price_day, 16500);
  const cards = to(881024, 'sendMessage').filter((c) => /Статус:/.test(c.payload.text));
  assert.equal(cards.length, 1);
  assert.match(cards[0].payload.text, /16 500 ₸\/сутки/);
  assert.equal((await q('SELECT count(*)::int n FROM listings WHERE owner_id=$1', [o.id]))[0].n, 1);
});

test('атомарность: сбой в транзакции не оставляет частичных изменений (цена/история/задача)', async () => {
  const o = await mkOwner(881025);
  const id = await mkActive(o.id);
  const before = { l: await row(id), h: (await q('SELECT count(*)::int n FROM price_history WHERE listing_id=$1', [id]))[0].n, v: (await job(id))?.version };
  await q(`ALTER TABLE channel_jobs ADD CONSTRAINT tmp_block CHECK (version < 0) NOT VALID`);
  try {
    await assert.rejects(changePrice(id, o.id, 19999));
    await assert.rejects(changeOwnerStatus(id, o.id, 'rented'));
  } finally { await q('ALTER TABLE channel_jobs DROP CONSTRAINT tmp_block'); }
  const after = await row(id);
  assert.equal(after.price_day, before.l.price_day);
  assert.equal(after.status, 'active');
  assert.equal((await q('SELECT count(*)::int n FROM price_history WHERE listing_id=$1', [id]))[0].n, before.h);
});

// ---------- ЗАДАЧА 5 ----------

test('бренды: BYD, но не принудительный верхний регистр', () => {
  assert.equal(normalizeName('byd'), 'BYD');
  assert.equal(normalizeName(' bmw  x5 '), 'BMW X5');
  assert.equal(brandDisplay('Byd Destroyer 05 2025'), 'BYD Destroyer 05 2025');
  for (const m of ['toyota', 'hyundai', 'kia', 'chevrolet', 'nissan', 'lada', 'skoda']) assert.equal(normalizeName(m), m[0].toUpperCase() + m.slice(1));
  assert.equal(brandDisplay('Toyota Camry'), 'Toyota Camry');
  assert.equal(brandDisplay('Bydgoszcz'), 'Bydgoszcz');
});

test('публичный API показывает BYD вместо Byd, структура ответа прежняя', async () => {
  const app = buildServer();
  const o = await mkOwner(881030);
  const id = await createCarListing(o.id, car({ make: 'x', model: 'y' }));
  await q(`UPDATE car_attrs SET make='Byd' WHERE listing_id=$1`, [id]);
  await q(`UPDATE listings SET title='Byd Destroyer 05 2025', status='active' WHERE id=$1`, [id]);
  const l = (await app.inject({ url: `/api/listings/${id}` })).json();
  assert.equal(l.make, 'BYD'); assert.equal(l.title, 'BYD Destroyer 05 2025');
  assert.ok((await app.inject({ url: '/api/meta' })).json().makes.some((m: any) => m.make === 'BYD'));
  await app.close();
});

test('«📢 В канале»: только при публикации и публичном @username канала', () => {
  const l = { id: 3, status: 'active', slug: 'x' };
  assert.equal(channelPostUrl({ message_id: 12 }), 'https://t.me/test_channel/12');
  assert.equal(channelPostUrl(null), null);
  const labels = (kb: any) => (kb.inline_keyboard as any[]).flat().map((b: any) => b.text);
  assert.ok(labels(ownerKeyboard(l, { message_id: 12 })).includes('📢 В канале'));
  assert.ok(!labels(ownerKeyboard(l, null)).includes('📢 В канале'));
  const saved = config.channelId;
  (config as any).channelId = '-1001234567890';
  assert.equal(channelPostUrl({ message_id: 12 }), null);
  assert.ok(!labels(ownerKeyboard(l, { message_id: 12 })).includes('📢 В канале'));
  (config as any).channelId = saved;
  assert.ok(!labels(ownerKeyboard({ ...l, status: 'pending' }, { message_id: 12 })).includes('🌐 На сайте'));
});

test('одобрение: владелец-админ получает одно сообщение, владелец-не-админ — своё уведомление, админам уходит карточка', async () => {
  // владелец = админ
  const adminUser = admin.user;
  const own = await createCarListing(adminUser.id, car({ model: 'self' }));
  await send(cb(ADMIN_TG, `mod_ok:${own}`));
  assert.equal((await row(own)).status, 'active');
  const toAdmin = to(ADMIN_TG, 'sendMessage').filter((c) => /одобрено и опубликовано/.test(c.payload.text));
  assert.equal(toAdmin.length, 1, 'ровно одно сообщение об одобрении');
  // обычный владелец: уведомление ему, подтверждение — админу
  const o = await mkOwner(881040);
  const id = await createCarListing(o.id, car({ model: 'other' }));
  calls.length = 0;
  await send(cb(ADMIN_TG, `mod_ok:${id}`));
  assert.equal(to(881040, 'sendMessage').filter((c) => /одобрено и опубликовано/.test(c.payload.text)).length, 1);
  assert.equal(to(ADMIN_TG, 'sendMessage').filter((c) => /одобрено и опубликовано/.test(c.payload.text)).length, 1);
  // повторное нажатие
  calls.length = 0;
  await send(cb(ADMIN_TG, `mod_ok:${id}`));
  assert.equal(to(881040, 'sendMessage').length, 0);
});
