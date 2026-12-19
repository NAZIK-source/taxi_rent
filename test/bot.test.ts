import './env.js';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { pool, q } from '../src/db.js';
import { createBot } from '../src/bot/bot.js';
import { bootstrapAdmins } from '../src/services/adminAuth.js';
import { blockUser } from '../src/services/moderation.js';
import { resetDb, makeAdmin, pubData, wizData } from './helpers.js';

const ADMIN_TG = 777001;
let mid = 5000, uid = 1, msgId = 1000;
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
const text = (id: number, t: string, extra: any = {}, update_id = uid++) => ({ update_id, message: { message_id: msgId++, date: 0, chat: chat(id), from: from(id), text: t, ...extra } });
const cmd = (id: number, c: string) => text(id, c, { entities: [{ type: 'bot_command', offset: 0, length: c.length }] });
const cb = (id: number, data: string, update_id = uid++) => ({ update_id, callback_query: { id: String(update_id), from: from(id), chat_instance: 'c', data, message: { message_id: 1, date: 0, chat: chat(id), text: 'x' } } });
const send = (u: any) => bot.handleUpdate(u);
const to = (chatId: number, method?: string) => calls.filter((c) => c.payload?.chat_id === chatId && (!method || c.method === method));
const count = async (tg: number) => (await q<{ n: number }>(`SELECT count(*)::int n FROM listings l JOIN telegram_accounts t ON t.user_id=l.owner_id WHERE t.tg_id=$1`, [tg]))[0].n;

async function dialog(id: number) {
  await send(cmd(id, '/start'));
  await send({ update_id: uid++, message: { message_id: msgId++, date: 0, chat: chat(id), from: from(id), contact: { phone_number: '7700' + String(id).padStart(7, '0'), first_name: 'U', user_id: id } } });
  await send(text(id, '➕ Добавить авто'));
  for (const t of ['тойота', 'camry', '2021']) await send(text(id, t));
  await send(cb(id, await wizData(id, 'city:almaty')));
  await send(text(id, '15000')); await send(text(id, '90000')); await send(text(id, '50000'));
  await send(cb(id, await wizData(id, 'opt:app.yandex_go'))); await send(cb(id, await wizData(id, 'opt:nodp'))); await send(cb(id, await wizData(id, 'opt:done')));
  await send(cb(id, await wizData(id, 'gear:auto'))); await send(cb(id, await wizData(id, 'fuel:gas')));
  await send(text(id, '-'));
  await send({ update_id: uid++, message: { message_id: msgId++, date: 0, chat: chat(id), from: from(id), photo: [{ file_id: 'PHOTO_' + id, file_unique_id: 'u' + id, width: 10, height: 10 }] } });
  await send(text(id, '✅ Готово'));
}

before(async () => {
  await resetDb();
  await send(cmd(ADMIN_TG, '/start')); // создаёт пользователя
  await bootstrapAdmins([ADMIN_TG]);
});
after(async () => { await pool.end(); });

test('диалог → предпросмотр с фото и согласием на показ контактов → 1 объявление pending, админу ушла карточка', async () => {
  await dialog(1001);
  const prev = to(1001, 'sendPhoto').at(-1)!;
  assert.ok(JSON.stringify(prev.payload.reply_markup).includes('pub:ok'));
  assert.match(prev.payload.caption, /будут видны/);
  await send(cb(1001, await pubData(1001)));
  assert.equal(await count(1001), 1);
  const l = (await q('SELECT id, status FROM listings'))[0];
  assert.equal(l.status, 'pending');
  assert.ok(to(ADMIN_TG).some((c) => JSON.stringify(c.payload.reply_markup ?? '').includes(`mod_ok:${l.id}`)));
  assert.equal((await q('SELECT count(*)::int n FROM photos WHERE listing_id=$1', [l.id]))[0].n, 1);
});

test('двойной тап «Отправить» ×10 (параллельно) → ровно одно объявление', async () => {
  for (let k = 0; k < 10; k++) {
    const tg = 2000 + k;
    await dialog(tg);
    await Promise.all([send(cb(tg, await pubData(tg))), send(cb(tg, await pubData(tg)))]);
    assert.equal(await count(tg), 1, `попытка ${k}`);
  }
});

test('повторная доставка того же update_id игнорируется', async () => {
  await dialog(3001);
  const dup = cb(3001, await pubData(3001), 987654);
  await Promise.all([send(dup), send(dup)]);
  await send(dup);
  assert.equal(await count(3001), 1);
});

test('обычный пользователь не может модерировать; админ из БД может', async () => {
  const l = (await q('SELECT id FROM listings ORDER BY id LIMIT 1'))[0];
  await send(cb(1002, `mod_ok:${l.id}`));
  assert.equal((await q('SELECT status FROM listings WHERE id=$1', [l.id]))[0].status, 'pending');
  await send(cb(ADMIN_TG, `mod_ok:${l.id}`));
  assert.equal((await q('SELECT status FROM listings WHERE id=$1', [l.id]))[0].status, 'active');
  assert.ok((await q('SELECT actor_id FROM audit_log WHERE entity_id=$1 AND action LIKE $2', [l.id, '%approve%']))[0].actor_id);
});

test('заблокированный пользователь не может создавать объявления через бота', async () => {
  await dialog(4001);
  const u = (await q(`SELECT user_id FROM telegram_accounts WHERE tg_id=4001`))[0];
  const adm = await makeAdmin(700009);
  await blockUser(u.user_id, adm.user.id, 'тест');
  await send(cb(4001, await pubData(4001)));
  assert.equal(await count(4001), 0);
  assert.ok(to(4001, 'sendMessage').some((c) => /ограничен/.test(c.payload.text)));
});

test('произвольный текст вне диалога → бот отвечает, а не молчит', async () => {
  const n = to(5001).length;
  await send(text(5001, 'привет, как дела'));
  assert.ok(to(5001).length > n);
});

test('справочник: точное совпадение — сразу, неточное — кнопки, неизвестное — свободный текст; устаревшая кнопка ничего не меняет', async () => {
  const id = 1101;
  await send(cmd(id, '/start'));
  await send({ update_id: uid++, message: { message_id: msgId++, date: 0, chat: chat(id), from: from(id), contact: { phone_number: '77001101101', first_name: 'U', user_id: id } } });
  await send(text(id, '➕ Добавить авто'));
  const st = async () => (await q(`SELECT step, data FROM bot_state WHERE tg_id=$1`, [id]))[0];
  // неточный ввод → кнопки, шаг остаётся
  await send(text(id, 'тойот'));
  let s = await st();
  assert.equal(s.step, 'make');
  const kbm = JSON.stringify(to(id, 'sendMessage').at(-1)!.payload.reply_markup);
  assert.match(kbm, /cmk:\d+:/); assert.match(kbm, /cmk:0:/);
  const mkId = (await q<{ id: number }>(`SELECT id FROM car_makes WHERE slug='toyota'`))[0].id;
  await send(cb(id, `cmk:${mkId}:${s.data.draftId}`));
  s = await st();
  assert.equal(s.step, 'model'); assert.equal(s.data.make, 'Toyota'); assert.equal(s.data.makeId, mkId);
  // повторное нажатие той же кнопки — устарело, ничего не меняется
  await send(cb(id, `cmk:0:${s.data.draftId}`));
  assert.equal((await st()).data.make, 'Toyota');
  // точная модель (русское имя) → сразу дальше, канонически
  await send(text(id, 'камри'));
  s = await st();
  assert.equal(s.step, 'year'); assert.equal(s.data.model, 'Camry'); assert.ok(s.data.modelId);
});

test('справочник: неизвестная марка и модель остаются свободным текстом, мастер не ломается', async () => {
  const id = 1102;
  await send(cmd(id, '/start'));
  await send({ update_id: uid++, message: { message_id: msgId++, date: 0, chat: chat(id), from: from(id), contact: { phone_number: '77001101102', first_name: 'U', user_id: id } } });
  await send(text(id, '➕ Добавить авто'));
  await send(text(id, 'Qwxzy'));
  const s = (await q(`SELECT step, data FROM bot_state WHERE tg_id=$1`, [id]))[0];
  assert.equal(s.step, 'model'); assert.equal(s.data.make, 'Qwxzy'); assert.equal(s.data.makeId, undefined);
  await send(text(id, 'Model1'));
  const s2 = (await q(`SELECT step, data FROM bot_state WHERE tg_id=$1`, [id]))[0];
  assert.equal(s2.step, 'year'); assert.equal(s2.data.model, 'Model1');
});

test('публикация через бота без согласия с правилами невозможна; после «Принимаю» — проходит', async () => {
  process.env.BOT_REQUIRE_TERMS = '1';
  try { await consentFlow(); } finally { process.env.BOT_REQUIRE_TERMS = '0'; }
});

async function consentFlow() {
  await dialog(5001);
  const draftId = (await q(`SELECT data->>'draftId' AS id FROM bot_state WHERE tg_id=5001`))[0].id;   // без pubData: он сам выдаёт согласие
  const before = calls.length;
  await send(cb(5001, `pub:ok:${draftId}`));
  assert.equal(await count(5001), 0, 'без согласия объявление не создано');
  const ask = calls.slice(before).find((c) => c.method === 'sendMessage' && c.payload.chat_id === 5001);
  assert.ok(ask && JSON.stringify(ask.payload.reply_markup).includes(`terms:ok:${draftId}`) && JSON.stringify(ask.payload.reply_markup).includes('/terms/'));
  assert.equal((await q(`SELECT count(*)::int n FROM bot_state WHERE tg_id=5001 AND step='preview'`))[0].n, 1, 'черновик сохранён');
  await send(cb(5001, `terms:ok:${draftId}`));
  assert.equal((await q(`SELECT count(*)::int n FROM user_consents c JOIN telegram_accounts t ON t.user_id=c.user_id WHERE t.tg_id=5001 AND c.doc='terms'`))[0].n, 1);
  await send(cb(5001, `pub:ok:${draftId}`));
  assert.equal(await count(5001), 1);
}
