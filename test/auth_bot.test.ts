import './env.js';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { pool, q } from '../src/db.js';
import { createBot } from '../src/bot/bot.js';
import { bootstrapAdmins } from '../src/services/adminAuth.js';
import { blockUser } from '../src/services/moderation.js';
import { resetDb, makeAdmin, pubData, wizData } from './helpers.js';

const ADMIN_TG = 777001, MOD_TG = 777002;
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


const contact = (id: number, phone: string, ownerId = id) => ({ update_id: uid++, message: { message_id: msgId++, date: 0, chat: chat(id), from: from(id), contact: { phone_number: phone, first_name: 'U', user_id: ownerId } } });
const uidOf = async (tg: number) => (await q(`SELECT user_id FROM auth_identities WHERE provider='telegram' AND provider_uid=$1`, [String(tg)]))[0]?.user_id as number;

before(async () => {
  await resetDb();
  await send(cmd(ADMIN_TG, '/start'));
  await bootstrapAdmins([ADMIN_TG]);
  await send(cmd(MOD_TG, '/start'));
  const { grantRole } = await import('../src/services/userRoles.js');
  await grantRole(await uidOf(MOD_TG), 'moderator', await uidOf(ADMIN_TG));
});
after(async () => { await pool.end(); });

test('бот: регистрация нового пользователя → 1 user, роль user, идентификатор, telegram_accounts, без админ-прав', async () => {
  await send(cmd(9001, '/start'));
  const u = await uidOf(9001);
  assert.deepEqual((await q('SELECT role FROM user_roles WHERE user_id=$1 ORDER BY role', [u])).map((r) => r.role), ['user']);
  assert.equal((await q('SELECT count(*)::int n FROM telegram_accounts WHERE tg_id=9001'))[0].n, 1);
});

test('бот: повторный /start и параллельные апдейты с разными update_id → ничего не дублируется', async () => {
  await Promise.all(Array.from({ length: 8 }, () => send(cmd(9002, '/start'))));
  await send(cmd(9002, '/start'));
  assert.equal((await q(`SELECT count(*)::int n FROM auth_identities WHERE provider_uid='9002'`))[0].n, 1);
  assert.equal((await q(`SELECT count(*)::int n FROM audit_log WHERE action='auth.register' AND entity_id=$1`, [await uidOf(9002)]))[0].n, 1);
});

test('бот: полный сценарий создания → landlord выдан, объявление pending, админу и модератору ушла карточка', async () => {
  await dialog(9003);
  await send(cb(9003, await pubData(9003)));
  const u = await uidOf(9003);
  assert.equal(await count(9003), 1);
  assert.deepEqual((await q('SELECT role FROM user_roles WHERE user_id=$1 ORDER BY role', [u])).map((r) => r.role), ['landlord', 'user']);
  assert.ok(to(ADMIN_TG).some((c) => JSON.stringify(c.payload.reply_markup ?? '').includes('mod_ok')));
  assert.ok(to(MOD_TG).some((c) => JSON.stringify(c.payload.reply_markup ?? '').includes('mod_ok')));
  assert.equal((await q('SELECT phone FROM users WHERE id=$1', [u]))[0].phone, '+77000009003');
  assert.equal((await q(`SELECT count(*)::int n FROM auth_identities WHERE user_id=$1 AND provider='phone'`, [u]))[0].n, 1);
});

test('бот: обычный пользователь не модерирует; модератор модерирует и в аудите его id; self-promotion невозможна', async () => {
  const l = (await q('SELECT id FROM listings ORDER BY id LIMIT 1'))[0];
  await send(cb(9001, `mod_ok:${l.id}`));
  assert.equal((await q('SELECT status FROM listings WHERE id=$1', [l.id]))[0].status, 'pending');
  await send(cb(MOD_TG, `mod_ok:${l.id}`));
  assert.equal((await q('SELECT status FROM listings WHERE id=$1', [l.id]))[0].status, 'active');
  const a = (await q(`SELECT actor_id FROM audit_log WHERE entity_id=$1 AND action LIKE '%approve%'`, [l.id]))[0];
  assert.equal(Number(a.actor_id), await uidOf(MOD_TG));
  // у обычного пользователя нет пути получить роль через бота
  for (const t of ['/admin', '/grant admin', '/role admin']) await send(text(9001, t));
  assert.deepEqual((await q('SELECT role FROM user_roles WHERE user_id=$1', [await uidOf(9001)])).map((r) => r.role), ['user']);
});

test('бот: чужой номер (contact.user_id ≠ отправитель) отклонён; номер другого аккаунта — без слияния', async () => {
  await send(contact(9004, '+77019990000', 1));
  assert.equal((await q(`SELECT count(*)::int n FROM auth_identities WHERE provider='phone' AND provider_uid='+77019990000'`))[0].n, 0);
  await send(contact(9004, '+77019990001'));
  await send(contact(9005, '+77019990001'));                           // тот же номер у другого аккаунта
  assert.equal(await uidOf(9004) !== await uidOf(9005), true);
  assert.equal((await q(`SELECT user_id FROM auth_identities WHERE provider='phone' AND provider_uid='+77019990001'`))[0].user_id, await uidOf(9004));
  assert.ok(to(9005, 'sendMessage').some((c) => /другому аккаунту/.test(c.payload.text)));
  assert.equal((await q(`SELECT phone FROM users WHERE id=$1`, [await uidOf(9005)]))[0].phone, null);
});

test('бот: заблокированный сразу теряет доступ, включая права модератора; админа через бота заблокировать нельзя', async () => {
  const adm = await uidOf(ADMIN_TG);
  assert.equal(await blockUser(await uidOf(MOD_TG), adm, 'тест'), true);
  const l = await (async () => { await dialog(9006); await send(cb(9006, await pubData(9006))); return (await q(`SELECT id FROM listings WHERE owner_id=$1`, [await uidOf(9006)]))[0].id; })();
  await send(cb(MOD_TG, `mod_ok:${l}`));
  assert.equal((await q('SELECT status FROM listings WHERE id=$1', [l]))[0].status, 'pending');
  assert.equal(await blockUser(adm, adm, 'x'), false);
  assert.ok(!(await q(`SELECT 1 FROM auth_identities i JOIN users u ON u.id=i.user_id WHERE i.provider_uid=$1 AND u.is_blocked`, [String(ADMIN_TG)])).length);
});
