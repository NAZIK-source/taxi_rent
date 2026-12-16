import './env.js';
import test, { after, afterEach, before } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { config } from '../src/config.js';
import { pool, q } from '../src/db.js';
import { buildServer } from '../src/api/server.js';
import { createBot } from '../src/bot/bot.js';
import { createSession, refreshSession } from '../src/services/sessions.js';
import { setAuthClockOffset } from '../src/services/clock.js';
import { verifyMiniApp, verifyWidget } from '../src/services/telegramAuth.js';
import { blockUser } from '../src/services/moderation.js';
import { resolveTelegramUser } from '../src/services/authIdentities.js';
import { runMaintenance } from '../src/services/maintenance.js';
import { makeAdmin, resetDb } from './helpers.js';

// Вымышленный токен: реальные секреты Telegram в тестах не используются. Подпись считается ЗДЕСЬ независимо от кода сервера — по описанию Telegram.
const FAKE_TOKEN = '123456:TEST_ONLY_not_a_real_token_0123456789';
config.botToken = FAKE_TOKEN;
config.botUsername = 'taxirent_test_bot';

const nowSec = () => Math.floor(Date.now() / 1000);
const dcs = (f: Record<string, string | number>) => Object.keys(f).filter((k) => k !== 'hash').sort().map((k) => `${k}=${f[k]}`).join('\n');
const widget = (id: number, over: Record<string, string | number> = {}, token = FAKE_TOKEN) => {
  const f: Record<string, string | number> = { id, first_name: 'Wid' + id, username: 'w' + id, photo_url: 'https://t.me/i/' + randomUUID(), auth_date: nowSec(), ...over };   // photo_url делает каждый payload уникальным
  return { ...f, hash: createHmac('sha256', createHash('sha256').update(token).digest()).update(dcs(f)).digest('hex') };
};
const miniapp = (id: number, over: Record<string, string> = {}, token = FAKE_TOKEN) => {
  const f: Record<string, string> = { auth_date: String(nowSec()), query_id: 'AAH' + id + randomUUID().slice(0, 6), user: JSON.stringify({ id, first_name: 'Mini' + id, username: 'm' + id }), ...over };
  const hash = createHmac('sha256', createHmac('sha256', 'WebAppData').update(token).digest()).update(dcs(f)).digest('hex');
  return new URLSearchParams({ ...f, hash }).toString();
};

let ipn = 1, tgSeq = 8_100_000;
const ip = () => `10.88.${Math.floor(ipn / 250)}.${(ipn++ % 250) + 1}`;
const post = (url: string, payload?: any, o: { token?: string; ip?: string; ua?: string } = {}, a = app) =>
  a.inject({ method: 'POST', url, payload, headers: { ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...(o.ua ? { 'user-agent': o.ua } : {}) }, remoteAddress: o.ip ?? ip() });
const get = (url: string, token?: string) => app.inject({ method: 'GET', url, headers: token ? { authorization: `Bearer ${token}` } : {}, remoteAddress: ip() });
const del = (url: string, token?: string) => app.inject({ method: 'DELETE', url, headers: token ? { authorization: `Bearer ${token}` } : {}, remoteAddress: ip() });
const newTg = () => ++tgSeq;
const count = async (sql: string, p: unknown[] = []) => (await q<{ n: number }>(sql, p))[0].n;
const MIN = 60_000;

// ───── бот с заглушкой Telegram API ─────
const calls: { method: string; payload: any }[] = [];
const bot = createBot(FAKE_TOKEN);
(bot as any).botInfo = { id: 1, is_bot: true, first_name: 'T', username: 'taxirent_test_bot', can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false };
bot.api.config.use(async (_p, method, payload: any) => { calls.push({ method, payload }); return { ok: true, result: method.startsWith('send') ? { message_id: 1, chat: { id: payload.chat_id, type: 'private' }, date: 0 } : true } as any; });
const app = buildServer(bot);   // с ботом-заглушкой: уведомления после входа уходят в calls
let upd = 900_000;
const from = (id: number) => ({ id, is_bot: false, first_name: 'U' + id, username: 'user' + id });
const startMsg = (id: number, tok: string) => ({ update_id: ++upd, message: { message_id: 1, date: 0, chat: { id, type: 'private' as const, first_name: 'U' }, from: from(id), text: `/start ${tok}`, entities: [{ type: 'bot_command' as const, offset: 0, length: 6 }] } });
const press = (id: number, data: string) => ({ update_id: ++upd, callback_query: { id: String(upd), from: from(id), chat_instance: 'c', data, message: { message_id: 1, date: 0, chat: { id, type: 'private' as const, first_name: 'U' }, text: 'x' } } });
const lastReply = (chat: number) => [...calls].reverse().find((c) => c.payload?.chat_id === chat && c.method === 'sendMessage');
const optionsOf = (chat: number): { text: string; callback_data: string }[] => lastReply(chat)?.payload?.reply_markup?.inline_keyboard?.flat() ?? [];
const tokenOf = (deepLink: string) => new URL(deepLink).searchParams.get('start')!;

async function newChallenge(o: { ip?: string; ua?: string } = {}) {
  const r = await post('/api/auth/telegram/challenge', {}, { ip: o.ip, ua: o.ua });
  assert.equal(r.statusCode, 201, r.body);
  return r.json() as { challenge_id: string; deep_link: string; poll_secret: string; match_number: number };
}
const poll = (c: { challenge_id: string; poll_secret: string }, o: { secret?: string; ip?: string } = {}) =>
  post(`/api/auth/telegram/challenge/${c.challenge_id}/poll`, { poll_secret: o.secret ?? c.poll_secret }, { ip: o.ip });
/** Полный вход через бота: открыть ссылку, нажать верное число. */
async function botConfirm(c: Awaited<ReturnType<typeof newChallenge>>, tg: number) {
  await bot.handleUpdate(startMsg(tg, tokenOf(c.deep_link)));
  const opt = optionsOf(tg).find((o) => o.text === String(c.match_number));
  assert.ok(opt, 'верное число есть среди кнопок');
  await bot.handleUpdate(press(tg, opt!.callback_data));
}
async function phoneOnlyAccount() {
  const [u] = await q(`INSERT INTO users (name, role) VALUES ('Phone Only','renter') RETURNING id`);
  await q(`INSERT INTO auth_identities (user_id, provider, provider_uid, verified_at, verified_via) VALUES ($1,'phone',$2,now(),'telegram_contact')`, [u.id, '+7700' + String(1000000 + u.id)]);
  const s = await createSession(u.id, { method: 'telegram_bot', ip: '10.0.0.1' });
  return { id: u.id as number, s };
}

before(async () => { await resetDb(); });
afterEach(() => { setAuthClockOffset(0); config.botToken = FAKE_TOKEN; });
after(async () => { await app.close(); await pool.end(); });

// ═════════════ A. Проверка подписей (чистые функции) ═════════════

test('Widget: корректная подпись принимается; подмена любого поля, чужой токен, лишнее поле, плохой hash — отказ', () => {
  const ok = verifyWidget(widget(555), FAKE_TOKEN);
  assert.ok(ok.ok && ok.payload.tg.id === 555 && ok.payload.kind === 'widget');
  const w = widget(555);
  for (const [k, v] of [['id', 556], ['first_name', 'Evil'], ['auth_date', nowSec() - 1], ['username', 'x']] as const) {
    const r = verifyWidget({ ...w, [k]: v }, FAKE_TOKEN); assert.ok(!r.ok && r.reason === 'bad_hash', k);
  }
  assert.equal((verifyWidget(w, '999999:OTHER_fake_token_zzzzzzzzzzzzzzzzzzzz') as any).reason, 'bad_hash');
  assert.equal((verifyWidget({ ...w, extra: 'x' }, FAKE_TOKEN) as any).reason, 'bad_hash', 'поле вне подписи');
  assert.equal((verifyWidget({ ...w, hash: 'abc' }, FAKE_TOKEN) as any).reason, 'bad_format');
  assert.equal((verifyWidget({ ...w, hash: undefined }, FAKE_TOKEN) as any).reason, 'bad_format');
  assert.equal((verifyWidget(w, '') as any).reason, 'no_token');
  assert.equal((verifyWidget({ ...w, hash: String(w.hash).toUpperCase() }, FAKE_TOKEN) as any).ok, true, 'регистр hex не важен');
});

test('Widget: формат id (0, отрицательный, нецифровой, > 2^53) и значения-не-строки отвергаются', () => {
  for (const id of ['0', '-5', '12abc', '9007199254740993', '1e3', '']) {
    const r = verifyWidget(widget(1, { id }), FAKE_TOKEN); assert.ok(!r.ok && r.reason === 'bad_format', `id=${id}`);
  }
  assert.ok(!verifyWidget({ ...widget(1), obj: { a: 1 } } as any, FAKE_TOKEN).ok);
  assert.ok(!verifyWidget(widget(1, { auth_date: 'abc' }), FAKE_TOKEN).ok);
  assert.ok(!verifyWidget(widget(1, { auth_date: '' }), FAKE_TOKEN).ok);
});

test('Widget: auth_date — граница 5 минут и будущее', () => {
  const at = (age: number) => verifyWidget(widget(7, { auth_date: nowSec() - age }), FAKE_TOKEN);
  assert.ok(at(290).ok, '4:50 назад');
  assert.equal((at(310) as any).reason, 'stale', '5:10 назад');
  assert.equal((at(86_400) as any).reason, 'stale');
  assert.ok(at(-30).ok, 'небольшой дрейф часов в будущее допустим');
  assert.equal((at(-120) as any).reason, 'future');
});

test('Mini App: подпись, user, auth_date (15 минут), дубли полей, подмена', () => {
  const ok = verifyMiniApp(miniapp(321), FAKE_TOKEN);
  assert.ok(ok.ok && ok.payload.tg.id === 321 && ok.payload.kind === 'miniapp');
  assert.equal((verifyMiniApp(miniapp(321), '999999:OTHER_fake_token_zzzzzzzzzzzzzzzzzzzz') as any).reason, 'bad_hash');
  const tampered = miniapp(321).replace(/user=[^&]+/, 'user=' + encodeURIComponent(JSON.stringify({ id: 322, first_name: 'X' })));
  assert.equal((verifyMiniApp(tampered, FAKE_TOKEN) as any).reason, 'bad_hash');
  assert.equal((verifyMiniApp(miniapp(321) + '&auth_date=1', FAKE_TOKEN) as any).reason, 'bad_format', 'дубль поля');
  const at = (age: number) => verifyMiniApp(miniapp(5, { auth_date: String(nowSec() - age) }), FAKE_TOKEN);
  assert.ok(at(14 * 60 + 50).ok); assert.equal((at(15 * 60 + 10) as any).reason, 'stale'); assert.equal((at(-120) as any).reason, 'future');
  assert.ok(!verifyMiniApp(miniapp(5, { user: 'not json' }), FAKE_TOKEN).ok);
  assert.ok(!verifyMiniApp(miniapp(5, { user: JSON.stringify({ id: '5' }) }), FAKE_TOKEN).ok, 'id строкой');
  assert.ok(!verifyMiniApp(miniapp(5, { user: JSON.stringify({ id: -5 }) }), FAKE_TOKEN).ok);
  assert.ok(!verifyMiniApp('', FAKE_TOKEN).ok && !verifyMiniApp(123 as any, FAKE_TOKEN).ok);
  // подпись Widget не годится для Mini App (разные ключи) и наоборот
  assert.ok(!verifyMiniApp(new URLSearchParams(Object.entries(widget(9)).map(([k, v]) => [k, String(v)])).toString(), FAKE_TOKEN).ok);
});

// ═════════════ B. Login Widget / Mini App по HTTP ═════════════

test('Widget: новый пользователь создаётся один раз (роль user), выдаётся сессия 1.3; /api/me, refresh, logout работают', async () => {
  const tg = newTg(); const before = await count('SELECT count(*)::int n FROM users');
  const r = await post('/api/auth/telegram/widget', widget(tg));
  assert.equal(r.statusCode, 200, r.body);
  const t = r.json();
  assert.equal(t.token_type, 'Bearer'); assert.equal(t.expires_in, 900); assert.match(t.refresh_token, /^rt_/);
  assert.equal(await count('SELECT count(*)::int n FROM users'), before + 1);
  const me = (await get('/api/me', t.access_token)).json();
  assert.deepEqual(me.roles, ['user']);
  assert.deepEqual(me.identities, [{ provider: 'telegram', uid: String(tg), verified: true }]);
  assert.equal((await q('SELECT auth_method m FROM auth_sessions WHERE id=$1', [t.session_id]))[0].m, 'telegram_widget');
  assert.equal(await count(`SELECT count(*)::int n FROM telegram_accounts WHERE tg_id=$1`, [tg]), 1);
  const rf = await post('/api/auth/refresh', { refresh_token: t.refresh_token, request_id: randomUUID() });
  assert.equal(rf.statusCode, 200);
  assert.equal((await post('/api/auth/logout', undefined, { token: rf.json().access_token })).statusCode, 200);
  assert.equal((await get('/api/me', rf.json().access_token)).statusCode, 401);
});

test('единый аккаунт: Widget, Mini App и бот для одного Telegram ID дают ОДНОГО пользователя, но разные сессии', async () => {
  const tg = newTg(); const usersBefore = await count('SELECT count(*)::int n FROM users');
  const a = (await post('/api/auth/telegram/widget', widget(tg))).json();
  const b = (await post('/api/auth/telegram/miniapp', { init_data: miniapp(tg) })).json();
  const ch = await newChallenge(); await botConfirm(ch, tg);
  const c = (await poll(ch)).json();
  assert.equal(c.status, 'ok');
  assert.equal(await count('SELECT count(*)::int n FROM users'), usersBefore + 1, 'ни одного лишнего аккаунта');
  const ids = await Promise.all([a, b, c].map(async (t) => (await get('/api/me', t.access_token)).json().id));
  assert.equal(new Set(ids).size, 1);
  assert.deepEqual((await q('SELECT auth_method m FROM auth_sessions WHERE id = ANY($1) ORDER BY auth_method', [[a.session_id, b.session_id, c.session_id]])).map((r) => r.m), ['telegram_bot', 'telegram_miniapp', 'telegram_widget']);
  assert.equal(new Set([a.session_id, b.session_id, c.session_id]).size, 3);
  // выход на одном «устройстве» не затрагивает остальные
  assert.equal((await post('/api/auth/logout', undefined, { token: a.access_token })).statusCode, 200);
  assert.equal((await get('/api/me', b.access_token)).statusCode, 200);
  assert.equal(((await get('/api/auth/sessions', b.access_token)).json().items as any[]).length, 2);
  // общий refresh-механизм для всех трёх способов
  for (const t of [b, c]) assert.equal((await post('/api/auth/refresh', { refresh_token: t.refresh_token, request_id: randomUUID() })).statusCode, 200);
});

test('вход Widget в существующий аккаунт старого бота: тот же пользователь, права и объявления сохраняются', async () => {
  const tg = newTg(); const legacy = await resolveTelegramUser({ id: tg, name: 'Bot User' });
  await q(`INSERT INTO user_roles (user_id, role, granted_via) VALUES ($1,'moderator','test')`, [legacy.id]);
  const t = (await post('/api/auth/telegram/widget', widget(tg))).json();
  const me = (await get('/api/me', t.access_token)).json();
  assert.equal(me.id, legacy.id); assert.deepEqual(me.roles, ['moderator', 'user']);
});

test('Widget: replay того же payload отклоняется; одинаковый payload ×10 параллельно → ровно один вход, одна сессия', async () => {
  const tg = newTg(); const w = widget(tg);
  const rs = await Promise.all(Array.from({ length: 10 }, () => post('/api/auth/telegram/widget', w)));
  assert.equal(rs.filter((r) => r.statusCode === 200).length, 1);
  assert.ok(rs.filter((r) => r.statusCode !== 200).every((r) => r.statusCode === 401 && r.body === '{"error":"auth_failed"}'));
  assert.equal(await count(`SELECT count(*)::int n FROM auth_sessions s JOIN auth_identities i ON i.user_id=s.user_id WHERE i.provider_uid=$1`, [String(tg)]), 1);
  assert.equal(await count(`SELECT count(*)::int n FROM telegram_auth_replay WHERE tg_id=$1`, [tg]), 1);
  assert.ok(await count(`SELECT count(*)::int n FROM audit_log WHERE action='auth.telegram_replay' AND details->>'tg_id'=$1`, [String(tg)]) >= 1, 'повтор попал в аудит');
  // повтор после «перезапуска» (новый экземпляр сервера) — тоже отказ: состояние в БД
  const app2 = buildServer();
  assert.equal((await post('/api/auth/telegram/widget', w, {}, app2)).statusCode, 401);
  await app2.close();
});

test('Mini App: вход, replay, устаревший initData, подмена — все отказы одинаковы', async () => {
  const tg = newTg(); const init = miniapp(tg);
  const ok = await post('/api/auth/telegram/miniapp', { init_data: init }); assert.equal(ok.statusCode, 200);
  assert.equal((await get('/api/me', ok.json().access_token)).json().identities[0].uid, String(tg));
  const bad = [
    await post('/api/auth/telegram/miniapp', { init_data: init }),                                                         // replay
    await post('/api/auth/telegram/miniapp', { init_data: miniapp(tg, { auth_date: String(nowSec() - 16 * 60) }) }),       // устарел
    await post('/api/auth/telegram/miniapp', { init_data: miniapp(tg, {}, '999999:OTHER_fake_token_zzzzzzzzzzzzzzzzzzzz') }), // чужой токен
    await post('/api/auth/telegram/miniapp', { init_data: init.replace('user=', 'usr=') }),
    await post('/api/auth/telegram/miniapp', { init_data: 'garbage' }),
    await post('/api/auth/telegram/miniapp', {}),
  ];
  for (const r of bad) { assert.equal(r.statusCode, 401); assert.equal(r.body, '{"error":"auth_failed"}'); }
});

test('Widget: устаревший (по сдвигу часов) и подделанный payload; после отказа валидный новый payload работает', async () => {
  const tg = newTg(); const w = widget(tg);
  setAuthClockOffset(6 * MIN);
  assert.equal((await post('/api/auth/telegram/widget', w)).statusCode, 401, 'старше 5 минут');
  setAuthClockOffset(0);
  assert.equal((await post('/api/auth/telegram/widget', { ...w, id: tg + 1 })).statusCode, 401, 'подмена id при чужой подписи');
  assert.equal((await post('/api/auth/telegram/widget', widget(tg))).statusCode, 200);
});

test('не раскрывается, существует ли аккаунт: отказ для известного и неизвестного Telegram ID неотличим; успех не содержит чужих данных', async () => {
  const known = newTg(); await resolveTelegramUser({ id: known, name: 'Known' }); const unknown = newTg();
  const f = async (id: number) => { const r = await post('/api/auth/telegram/widget', { ...widget(id), hash: 'f'.repeat(64) }); return [r.statusCode, r.body]; };
  assert.deepEqual(await f(known), await f(unknown));
  const t = (await post('/api/auth/telegram/widget', widget(known))).json();
  assert.deepEqual(Object.keys(t).sort(), ['access_token', 'expires_in', 'refresh_expires_at', 'refresh_token', 'session_expires_at', 'session_id', 'token_type']);
});

test('перебор: после 20 неудач с одного IP даже валидный payload получает 429; другой IP не затронут; счётчик в БД', async () => {
  const bad = ip(); const tg = newTg();
  for (let i = 0; i < 20; i++) assert.equal((await post('/api/auth/telegram/widget', { ...widget(tg), hash: 'a'.repeat(64) }, { ip: bad })).statusCode, 401);
  assert.equal((await post('/api/auth/telegram/widget', widget(tg), { ip: bad })).statusCode, 429);
  const app2 = buildServer();
  assert.equal((await post('/api/auth/telegram/widget', widget(tg), { ip: bad }, app2)).statusCode, 429, 'новый экземпляр: счётчик не в памяти');
  await app2.close();
  assert.equal((await post('/api/auth/telegram/widget', widget(tg), { ip: ip() })).statusCode, 200);
});

test('заблокированный пользователь не получает сессию ни одним способом; ответ — тот же auth_failed', async () => {
  const tg = newTg(); const u = await resolveTelegramUser({ id: tg, name: 'To Block' });
  const adm = await makeAdmin(8_200_001); assert.ok(await blockUser(u.id, adm.user.id, 'test block'));
  const r1 = await post('/api/auth/telegram/widget', widget(tg));
  const r2 = await post('/api/auth/telegram/miniapp', { init_data: miniapp(tg) });
  for (const r of [r1, r2]) { assert.equal(r.statusCode, 401); assert.equal(r.body, '{"error":"auth_failed"}'); }
  assert.equal(await count('SELECT count(*)::int n FROM auth_sessions WHERE user_id=$1 AND revoked_at IS NULL', [u.id]), 0);
});

test('без токена бота (BOT_TOKEN не задан) Widget/Mini App недоступны (503), а не «открыты»', async () => {
  config.botToken = '';
  assert.equal((await post('/api/auth/telegram/widget', widget(newTg(), {}, ''))).statusCode, 503);
  assert.equal((await post('/api/auth/telegram/miniapp', { init_data: 'a=b&hash=' + 'a'.repeat(64) })).statusCode, 503);
});

// ═════════════ C. Deep-link challenge через бота ═════════════

test('токен /start: неизвестный, мусорный, истёкший и уже использованный дают ОДИН И ТОТ ЖЕ ответ бота', async () => {
  const tg = newTg(); const replies: string[] = [];
  const ask = async (tok: string) => { calls.length = 0; await bot.handleUpdate(startMsg(tg, tok)); replies.push(lastReply(tg)!.payload.text); };
  await ask('A'.repeat(43)); await ask('short');
  const exp = await newChallenge(); setAuthClockOffset(6 * MIN); await ask(tokenOf(exp.deep_link)); setAuthClockOffset(0);
  const used = await newChallenge(); await botConfirm(used, tg); await ask(tokenOf(used.deep_link));
  assert.equal(new Set(replies).size, 1, replies.join(' | '));
  assert.match(replies[0], /недействительна или устарела/);
});

test('poll: неверный секрет, неизвестный id, мусор, чужой тип — неотличимые 404', async () => {
  const c = await newChallenge(); const rs = [
    await poll(c, { secret: 'x'.repeat(43) }), await post(`/api/auth/telegram/challenge/${randomUUID()}/poll`, { poll_secret: c.poll_secret }),
    await post('/api/auth/telegram/challenge/not-a-uuid/poll', { poll_secret: c.poll_secret }), await post(`/api/auth/telegram/challenge/${c.challenge_id}/poll`, {}),
  ];
  for (const r of rs) { assert.equal(r.statusCode, 404); assert.equal(r.body, '{"error":"not_found"}'); }
});

test('poll: после TTL → expired; подтверждение просроченного challenge невозможно', async () => {
  const tg = newTg(); const c = await newChallenge();
  await bot.handleUpdate(startMsg(tg, tokenOf(c.deep_link)));
  setAuthClockOffset(6 * MIN);
  await bot.handleUpdate(press(tg, `ac:${c.challenge_id}:${c.match_number}`));
  assert.deepEqual((await poll(c)).json(), { status: 'expired' });
  assert.equal(await count(`SELECT count(*)::int n FROM auth_identities WHERE provider_uid=$1`, [String(tg)]), 0, 'аккаунт не создан');
});

test('гонка: двое подтверждают одно число одновременно → подтверждает один (tg_id победителя), вход выдаётся одному', async () => {
  const a = newTg(), b = newTg(); const c = await newChallenge();
  await bot.handleUpdate(startMsg(a, tokenOf(c.deep_link))); await bot.handleUpdate(startMsg(b, tokenOf(c.deep_link)));
  await Promise.all([a, b].map((id) => bot.handleUpdate(press(id, `ac:${c.challenge_id}:${c.match_number}`))));
  const row = (await q('SELECT status, tg_id FROM auth_challenges WHERE id=$1', [c.challenge_id]))[0];
  assert.equal(row.status, 'confirmed'); assert.ok([a, b].includes(row.tg_id));
  const t = (await poll(c)).json();
  assert.equal((await get('/api/me', t.access_token)).json().identities[0].uid, String(row.tg_id));
});

test('гонка опроса: 8 параллельных poll после подтверждения → одна сессия, всем один и тот же refresh-токен', async () => {
  const tg = newTg(); const c = await newChallenge(); await botConfirm(c, tg);
  const rs = await Promise.all(Array.from({ length: 8 }, () => poll(c)));
  assert.ok(rs.every((r) => r.statusCode === 200 && r.json().status === 'ok'));
  assert.equal(new Set(rs.map((r) => r.json().refresh_token)).size, 1);
  assert.equal(new Set(rs.map((r) => r.json().session_id)).size, 1);
  assert.equal(await count(`SELECT count(*)::int n FROM auth_sessions s JOIN auth_identities i ON i.user_id=s.user_id WHERE i.provider_uid=$1`, [String(tg)]), 1);
});

test('потеря ответа при poll: повтор в окне 5 минут даёт тот же refresh-токен; после первой ротации, выхода или окна — нет', async () => {
  const tg = newTg(); const c = await newChallenge(); await botConfirm(c, tg);
  const first = (await poll(c)).json(); const again = (await poll(c)).json();
  assert.equal(again.status, 'ok'); assert.equal(again.refresh_token, first.refresh_token);
  assert.equal(again.refresh_expires_at, first.refresh_expires_at, 'срок не продлевается');
  assert.equal((await get('/api/me', again.access_token)).statusCode, 200);
  // клиент ушёл вперёд: ротация → повтор опроса не воскрешает токен gen 0
  const rot = await post('/api/auth/refresh', { refresh_token: first.refresh_token, request_id: randomUUID() }); assert.equal(rot.statusCode, 200);
  assert.deepEqual((await poll(c)).json(), { status: 'expired' });
  // окно истекло
  const c2 = await newChallenge(); await botConfirm(c2, newTg()); await poll(c2);
  setAuthClockOffset(5 * MIN + 10_000); assert.deepEqual((await poll(c2)).json(), { status: 'expired' }); setAuthClockOffset(0);
  // выход
  const c3 = await newChallenge(); await botConfirm(c3, newTg()); const t3 = (await poll(c3)).json();
  await post('/api/auth/logout', undefined, { token: t3.access_token });
  assert.deepEqual((await poll(c3)).json(), { status: 'expired' });
});

test('блокировка после подтверждения: poll не выдаёт сессию (401 auth_failed), challenge не «сгорает» впустую для других', async () => {
  const tg = newTg(); const c = await newChallenge(); await botConfirm(c, tg);
  const uid = (await q(`SELECT user_id FROM auth_identities WHERE provider_uid=$1`, [String(tg)]))[0].user_id;
  const adm = await makeAdmin(8_200_002); await blockUser(uid, adm.user.id, 'blocked after confirm');
  const r = await poll(c); assert.equal(r.statusCode, 401); assert.equal(r.body, '{"error":"auth_failed"}');
  assert.equal(await count('SELECT count(*)::int n FROM auth_sessions WHERE user_id=$1 AND revoked_at IS NULL', [uid]), 0);
});

test('заблокированный пользователь не может подтвердить challenge в боте', async () => {
  const tg = newTg(); const u = await resolveTelegramUser({ id: tg, name: 'B' }); const adm = await makeAdmin(8_200_003); await blockUser(u.id, adm.user.id, 'blocked');
  const c = await newChallenge(); await bot.handleUpdate(startMsg(tg, tokenOf(c.deep_link)));
  await bot.handleUpdate(press(tg, `ac:${c.challenge_id}:${c.match_number}`));
  assert.deepEqual((await poll(c)).json(), { status: 'pending' });
});

test('создание challenge: не больше 10 за 10 минут с одного IP (429), другой IP не затронут', async () => {
  const a = ip();
  for (let i = 0; i < 10; i++) assert.equal((await post('/api/auth/telegram/challenge', {}, { ip: a })).statusCode, 201);
  assert.equal((await post('/api/auth/telegram/challenge', {}, { ip: a })).statusCode, 429);
  assert.equal((await post('/api/auth/telegram/challenge', {}, { ip: ip() })).statusCode, 201);
});

// ═════════════ D. Привязка Telegram к существующему аккаунту ═════════════

test('привязка через Widget: только из JWT-сессии; затем вход через Telegram даёт ТОТ ЖЕ аккаунт', async () => {
  const acc = await phoneOnlyAccount(); const tg = newTg();
  assert.equal((await post('/api/auth/telegram/link/widget', widget(tg))).statusCode, 401, 'без сессии');
  const adm = await makeAdmin(8_200_004);
  assert.equal((await post('/api/auth/telegram/link/widget', widget(tg), { token: adm.token })).statusCode, 401, 'trx_ не годится');
  const r = await post('/api/auth/telegram/link/widget', widget(tg), { token: acc.s.accessToken });
  assert.equal(r.statusCode, 200, r.body); assert.deepEqual(r.json(), { status: 'ok', linked: true });
  const idn = (await q(`SELECT * FROM auth_identities WHERE user_id=$1 AND provider='telegram'`, [acc.id]))[0];
  assert.equal(idn.provider_uid, String(tg)); assert.equal(idn.verified_via, 'telegram_widget'); assert.ok(idn.verified_at);
  assert.equal(await count('SELECT count(*)::int n FROM telegram_accounts WHERE user_id=$1 AND tg_id=$2', [acc.id, tg]), 1);
  const users = await count('SELECT count(*)::int n FROM users');
  const login = (await post('/api/auth/telegram/widget', widget(tg))).json();
  assert.equal((await get('/api/me', login.access_token)).json().id, acc.id);
  assert.equal(await count('SELECT count(*)::int n FROM users'), users, 'новых аккаунтов нет');
});

test('привязка через Mini App; повтор привязки того же Telegram к тому же аккаунту безвреден', async () => {
  const acc = await phoneOnlyAccount(); const tg = newTg();
  assert.equal((await post('/api/auth/telegram/link/miniapp', { init_data: miniapp(tg) }, { token: acc.s.accessToken })).statusCode, 200);
  assert.equal((await post('/api/auth/telegram/link/miniapp', { init_data: miniapp(tg) }, { token: acc.s.accessToken })).statusCode, 200);
  assert.equal(await count(`SELECT count(*)::int n FROM auth_identities WHERE user_id=$1 AND provider='telegram'`, [acc.id]), 1);
  assert.equal(await count(`SELECT count(*)::int n FROM audit_log WHERE action='identity.link' AND details->>'user_id'=$1 AND details->>'provider'='telegram'`, [String(acc.id)]), 1, 'аудит один');
});

test('привязка: Telegram ID чужого аккаунта → 409 identity_conflict, аккаунты НЕ объединяются (даже при одинаковом имени)', async () => {
  const tg = newTg(); const other = await resolveTelegramUser({ id: tg, name: 'Phone Only' });   // то же имя, что у phoneOnlyAccount
  const acc = await phoneOnlyAccount();
  const before = JSON.stringify(await q('SELECT user_id, provider, provider_uid FROM auth_identities WHERE user_id = ANY($1) ORDER BY 1,2', [[acc.id, other.id]]));
  const r = await post('/api/auth/telegram/link/widget', widget(tg), { token: acc.s.accessToken });
  assert.equal(r.statusCode, 409); assert.deepEqual(r.json(), { error: 'identity_conflict' });
  assert.equal(JSON.stringify(await q('SELECT user_id, provider, provider_uid FROM auth_identities WHERE user_id = ANY($1) ORDER BY 1,2', [[acc.id, other.id]])), before, 'идентификаторы не тронуты');
  assert.equal(await count('SELECT count(*)::int n FROM users WHERE id=$1', [other.id]), 1, 'чужой аккаунт не удалён и не слит');
});

test('привязка: у аккаунта уже есть другой Telegram → 409 provider_already_linked (замена только отдельной процедурой)', async () => {
  const tg1 = newTg(), tg2 = newTg(); const t = (await post('/api/auth/telegram/widget', widget(tg1))).json();
  const r = await post('/api/auth/telegram/link/widget', widget(tg2), { token: t.access_token });
  assert.equal(r.statusCode, 409); assert.deepEqual(r.json(), { error: 'provider_already_linked' });
  assert.equal((await post('/api/auth/telegram/link/widget', widget(tg1), { token: t.access_token })).statusCode, 200, 'свой же Telegram — идемпотентно');
});

test('привязка: replay payload, чужая подпись и устаревший payload → 400 invalid_payload; один payload нельзя использовать двумя аккаунтами', async () => {
  const a = await phoneOnlyAccount(), b = await phoneOnlyAccount(); const tg = newTg(); const w = widget(tg);
  assert.equal((await post('/api/auth/telegram/link/widget', w, { token: a.s.accessToken })).statusCode, 200);
  const re = await post('/api/auth/telegram/link/widget', w, { token: b.s.accessToken });
  assert.equal(re.statusCode, 400); assert.deepEqual(re.json(), { error: 'invalid_payload' });
  for (const bad of [{ ...widget(newTg()), hash: 'b'.repeat(64) }, widget(newTg(), { auth_date: nowSec() - 600 })])
    assert.equal((await post('/api/auth/telegram/link/widget', bad, { token: b.s.accessToken })).statusCode, 400);
  assert.equal(await count(`SELECT count(*)::int n FROM auth_identities WHERE user_id=$1 AND provider='telegram'`, [b.id]), 0);
});

test('гонка привязки: один Telegram одновременно к двум аккаунтам → ровно один успех, второй 409', async () => {
  const a = await phoneOnlyAccount(), b = await phoneOnlyAccount(); const tg = newTg();
  const rs = await Promise.all([post('/api/auth/telegram/link/widget', widget(tg), { token: a.s.accessToken }), post('/api/auth/telegram/link/miniapp', { init_data: miniapp(tg) }, { token: b.s.accessToken })]);
  assert.deepEqual(rs.map((r) => r.statusCode).sort(), [200, 409]);
  assert.equal(await count(`SELECT count(*)::int n FROM auth_identities WHERE provider='telegram' AND provider_uid=$1`, [String(tg)]), 1);
});

test('привязка через бота: challenge purpose=link; новый аккаунт не создаётся; завершается только владельцем сессии', async () => {
  const acc = await phoneOnlyAccount(); const other = await phoneOnlyAccount(); const tg = newTg();
  const r = await post('/api/auth/telegram/link/challenge', { device_label: 'Link test' }, { token: acc.s.accessToken });
  assert.equal(r.statusCode, 201); const c = r.json();
  assert.equal((await q('SELECT purpose, link_user_id FROM auth_challenges WHERE id=$1', [c.challenge_id]))[0].link_user_id, acc.id);
  const users = await count('SELECT count(*)::int n FROM users');
  await botConfirm(c, tg);
  assert.equal(await count('SELECT count(*)::int n FROM users'), users, 'бот не создал аккаунт Telegram-пользователя');
  const path = `/api/auth/telegram/link/challenge/${c.challenge_id}/complete`;
  assert.equal((await post(path, { poll_secret: c.poll_secret })).statusCode, 401, 'без сессии');
  const foreign = await post(path, { poll_secret: c.poll_secret }, { token: other.s.accessToken });
  assert.equal(foreign.statusCode, 404); assert.equal(await count(`SELECT count(*)::int n FROM auth_identities WHERE provider_uid=$1`, [String(tg)]), 0);
  assert.equal((await poll(c)).statusCode, 404, 'login-poll не годится для link-challenge');
  const ok = await post(path, { poll_secret: c.poll_secret }, { token: acc.s.accessToken });
  assert.deepEqual(ok.json(), { status: 'ok', linked: true });
  const again = await post(path, { poll_secret: c.poll_secret }, { token: acc.s.accessToken });
  assert.deepEqual(again.json(), { status: 'ok', linked: true }, 'повтор при потере ответа');
  assert.equal(await count(`SELECT count(*)::int n FROM auth_identities WHERE provider_uid=$1 AND user_id=$2`, [String(tg), acc.id]), 1);
  assert.equal((await post('/api/auth/telegram/widget', widget(tg))).statusCode, 200);
  const cl = await newChallenge(); assert.equal((await post(`/api/auth/telegram/link/challenge/${cl.challenge_id}/complete`, { poll_secret: cl.poll_secret }, { token: acc.s.accessToken })).statusCode, 404, 'login-challenge не годится для link');
});

test('привязка через бота: параллельное завершение ×6 → одна привязка, один аудит', async () => {
  const acc = await phoneOnlyAccount(); const tg = newTg();
  const c = (await post('/api/auth/telegram/link/challenge', {}, { token: acc.s.accessToken })).json(); await botConfirm(c, tg);
  const path = `/api/auth/telegram/link/challenge/${c.challenge_id}/complete`;
  const rs = await Promise.all(Array.from({ length: 6 }, () => post(path, { poll_secret: c.poll_secret }, { token: acc.s.accessToken })));
  assert.ok(rs.every((r) => r.statusCode === 200 && r.json().status === 'ok'), rs.map((r) => r.statusCode + ' ' + r.body).join(' | '));
  assert.equal(await count(`SELECT count(*)::int n FROM auth_identities WHERE user_id=$1 AND provider='telegram'`, [acc.id]), 1);
  assert.equal(await count(`SELECT count(*)::int n FROM audit_log WHERE action='identity.link' AND details->>'user_id'=$1 AND details->>'provider'='telegram'`, [String(acc.id)]), 1);
});

test('привязка через бота: у Telegram уже есть свой аккаунт → conflict, объединения нет', async () => {
  const acc = await phoneOnlyAccount(); const tg = newTg(); const existing = await resolveTelegramUser({ id: tg, name: 'Already' });
  const c = (await post('/api/auth/telegram/link/challenge', {}, { token: acc.s.accessToken })).json(); await botConfirm(c, tg);
  const r = await post(`/api/auth/telegram/link/challenge/${c.challenge_id}/complete`, { poll_secret: c.poll_secret }, { token: acc.s.accessToken });
  assert.equal(r.statusCode, 409); assert.deepEqual(r.json(), { error: 'identity_conflict' });
  assert.equal(await count(`SELECT count(*)::int n FROM auth_identities WHERE provider='telegram' AND provider_uid=$1 AND user_id=$2`, [String(tg), existing.id]), 1);
  assert.equal(await count(`SELECT count(*)::int n FROM auth_identities WHERE user_id=$1 AND provider='telegram'`, [acc.id]), 0);
});

test('привязка требует свежего входа: сессия старше 15 минут → 403 step_up_required для всех способов; после нового входа — можно', async () => {
  const acc = await phoneOnlyAccount(); const tg = newTg();
  await q(`UPDATE auth_sessions SET auth_time = auth_time - interval '20 minutes' WHERE id=$1`, [acc.s.sessionId]);
  for (const [u, body] of [['/api/auth/telegram/link/challenge', {}], ['/api/auth/telegram/link/widget', widget(tg)], ['/api/auth/telegram/link/miniapp', { init_data: miniapp(tg) }]] as const) {
    const r = await post(u, body, { token: acc.s.accessToken }); assert.equal(r.statusCode, 403, u); assert.deepEqual(r.json(), { error: 'step_up_required' });
  }
  assert.equal((await del('/api/auth/identities/telegram', acc.s.accessToken)).statusCode, 403);
  assert.equal(await count(`SELECT count(*)::int n FROM telegram_auth_replay WHERE tg_id=$1`, [tg]), 0, 'payload не «сожжён» отказом по step-up');
  const fresh = await createSession(acc.id, { method: 'telegram_bot' });
  assert.equal((await post('/api/auth/telegram/link/widget', widget(tg), { token: fresh.accessToken })).statusCode, 200);
});

test('привязка недоступна из отозванной сессии и для заблокированного пользователя', async () => {
  const a = await phoneOnlyAccount(); await post('/api/auth/logout', undefined, { token: a.s.accessToken });
  assert.equal((await post('/api/auth/telegram/link/widget', widget(newTg()), { token: a.s.accessToken })).statusCode, 401);
  const b = await phoneOnlyAccount(); const adm = await makeAdmin(8_200_005); await blockUser(b.id, adm.user.id, 'blocked');
  assert.equal((await post('/api/auth/telegram/link/challenge', {}, { token: b.s.accessToken })).statusCode, 401);
});

test('отвязка Telegram: последний способ входа защищён (409), при наличии телефона — разрешена; нужен свежий вход', async () => {
  const solo = (await post('/api/auth/telegram/widget', widget(newTg()))).json();
  const r = await del('/api/auth/identities/telegram', solo.access_token);
  assert.equal(r.statusCode, 409); assert.deepEqual(r.json(), { error: 'last_identity' });
  const acc = await phoneOnlyAccount(); const tg = newTg();
  await post('/api/auth/telegram/link/widget', widget(tg), { token: acc.s.accessToken });
  assert.equal((await del('/api/auth/identities/telegram', acc.s.accessToken)).statusCode, 200);
  assert.equal(await count(`SELECT count(*)::int n FROM telegram_accounts WHERE tg_id=$1`, [tg]), 0);
  assert.equal(await count(`SELECT count(*)::int n FROM auth_identities WHERE user_id=$1 AND provider='telegram'`, [acc.id]), 0);
  assert.equal((await del('/api/auth/identities/telegram', acc.s.accessToken)).statusCode, 404);
});

// ═════════════ E. Прочее: совместимость, служебное ═════════════

test('старые trx_-токены и JWT-сессия работают на админских маршрутах как раньше; trx_ не пускает в новые маршруты привязки', async () => {
  const adm = await makeAdmin(8_200_006);
  assert.equal((await app.inject({ method: 'GET', url: '/api/admin/stats', headers: adm.headers, remoteAddress: ip() })).statusCode, 200);
  assert.equal((await post('/api/auth/telegram/link/challenge', {}, { token: adm.token })).statusCode, 401);
  assert.equal((await del('/api/auth/identities/telegram', adm.token)).statusCode, 401);
});

test('ответы входа не кэшируются; токены и подписи не попадают в тела ошибок', async () => {
  const tg = newTg(); const w = widget(tg);
  const ok = await post('/api/auth/telegram/widget', w); assert.equal(ok.headers['cache-control'], 'no-store');
  const c = await post('/api/auth/telegram/challenge', {}); assert.equal(c.headers['cache-control'], 'no-store');
  const bad = await post('/api/auth/telegram/widget', w);   // replay
  for (const s of [String(w.hash), ok.json().refresh_token, ok.json().access_token]) assert.ok(!bad.body.includes(s));
});

test('maintenance: старые challenges, replay-записи и счётчики удаляются, свежие остаются', async () => {
  const fresh = await newChallenge();
  await q(`INSERT INTO auth_challenges (purpose, start_token_hash, poll_secret_hash, match_number, created_at, expires_at) VALUES ('login','old1','old2',50, now()-interval '3 days', now()-interval '3 days' + interval '5 minutes')`);
  await q(`INSERT INTO telegram_auth_replay (payload_hash, tg_id, kind, used_at) VALUES ('oldhash', 1, 'widget', now()-interval '3 days')`);
  await q(`INSERT INTO auth_throttle (key, window_start, count) VALUES ('old', now()-interval '3 days', 5)`);
  const r = await runMaintenance(); assert.ok(r.challenges >= 1 && r.replay >= 1 && r.throttle >= 1);
  assert.equal(await count('SELECT count(*)::int n FROM auth_challenges WHERE id=$1', [fresh.challenge_id]), 1);
  assert.equal(await count(`SELECT count(*)::int n FROM telegram_auth_replay WHERE payload_hash='oldhash'`), 0);
});

test('сессия из challenge создаётся тем же createSession: refresh по request_id (1.3) работает, повтор refresh идемпотентен', async () => {
  const c = await newChallenge(); await botConfirm(c, newTg()); const t = (await poll(c)).json();
  const rid = randomUUID();
  const a = await refreshSession(t.refresh_token, rid), b = await refreshSession(t.refresh_token, rid);
  assert.ok(a.ok && b.ok && a.tokens.refreshToken === b.tokens.refreshToken);
});

// ═════════════ Усиление 1.4: challenge, контекст клиента, уведомление, лимит полей ═════════════

const UA_WEB = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const hasButton = (chat: number, text: string) => optionsOf(chat).some((o) => o.text === text);

test('challenge: 6 разных чисел, верное среди них, плюс «Это не я»; в БД только хэши', async () => {
  const tg = newTg(); const c = await newChallenge();
  await bot.handleUpdate(startMsg(tg, tokenOf(c.deep_link)));
  const nums = optionsOf(tg).filter((o) => /^\d{2}$/.test(o.text));
  assert.equal(nums.length, 6); assert.equal(new Set(nums.map((o) => o.text)).size, 6);
  assert.ok(nums.some((o) => o.text === String(c.match_number)));
  assert.ok(hasButton(tg, '❌ Это не я'));
  const r = (await q(`SELECT start_token_hash, poll_secret_hash FROM auth_challenges WHERE id=$1`, [c.challenge_id]))[0];
  assert.ok(!JSON.stringify(r).includes(tokenOf(c.deep_link)) && !JSON.stringify(r).includes(c.poll_secret));
  const txt = lastReply(tg)!.payload.text as string;
  assert.match(txt, /только вход, который вы начали сами/);
});

test('challenge: ОДНА неверная кнопка отклоняет запрос; верное число после этого не помогает (перебор 6 кнопок невозможен)', async () => {
  const tg = newTg(); const c = await newChallenge();
  await bot.handleUpdate(startMsg(tg, tokenOf(c.deep_link)));
  const opts = optionsOf(tg).filter((o) => /^\d{2}$/.test(o.text));
  const wrong = opts.find((o) => o.text !== String(c.match_number))!, right = opts.find((o) => o.text === String(c.match_number))!;
  await bot.handleUpdate(press(tg, wrong.callback_data));
  await bot.handleUpdate(press(tg, right.callback_data));
  const r = await poll(c);
  assert.equal(r.statusCode, 200); assert.equal(r.json().status, 'denied');
  assert.equal(await count(`SELECT count(*)::int n FROM auth_sessions WHERE id IN (SELECT session_id FROM auth_challenges WHERE id=$1)`, [c.challenge_id]), 0);
  assert.equal(await count(`SELECT count(*)::int n FROM audit_log WHERE action='auth.challenge_denied' AND details->>'reason'='wrong_number' AND details->>'challenge_id'=$1`, [c.challenge_id]), 1);
});

test('challenge: «Это не я» отклоняет сразу и навсегда; повторное открытие ссылки — «устарела»', async () => {
  const tg = newTg(); const c = await newChallenge();
  await bot.handleUpdate(startMsg(tg, tokenOf(c.deep_link)));
  await bot.handleUpdate(press(tg, `ac:${c.challenge_id}:no`));
  assert.equal((await poll(c)).json().status, 'denied');
  assert.equal(await count(`SELECT count(*)::int n FROM audit_log WHERE action='auth.challenge_denied' AND details->>'reason'='not_me'`), 1);
  const before = calls.length; await bot.handleUpdate(startMsg(newTg(), tokenOf(c.deep_link)));
  assert.ok(calls.length > before); // ответ один и тот же «ссылка недействительна»
  // подтверждение верным числом после отказа невозможно
  await bot.handleUpdate(press(tg, `ac:${c.challenge_id}:${c.match_number}`));
  assert.equal((await poll(c)).json().status, 'denied');
});

test('фишинг-ретрансляция: жертва нажимает вслепую — шанс 1/6 на кнопку, любая ошибка убивает запрос; без ошибки вслепую вход возможен (ограничение, не защита)', async () => {
  // детерминированно: для 20 запросов жертва жмёт ПЕРВУЮ кнопку; вход проходит не чаще чем в тех случаях, где первая кнопка верна
  let ok = 0, denied = 0;
  for (let i = 0; i < 20; i++) {
    const tg = newTg(); const c = await newChallenge();
    await bot.handleUpdate(startMsg(tg, tokenOf(c.deep_link)));
    const first = optionsOf(tg).find((o) => /^\d{2}$/.test(o.text))!;
    await bot.handleUpdate(press(tg, first.callback_data));
    const st = (await poll(c)).json().status;
    if (st === 'ok') { ok++; assert.equal(first.text, String(c.match_number)); } else { denied++; assert.equal(st, 'denied'); }
  }
  assert.equal(ok + denied, 20); assert.ok(denied >= 8, `denied=${denied}`);   // вероятность обратного ≈ 1e-6
});

test('контекст клиента определяет сервер: свободный device_label игнорируется, UA-типы android/ios/web/unknown, IP маскируется', async () => {
  const mk = async (ua?: string, ip_?: string) => { const c = await newChallenge({ ua, ip: ip_ }); return (await q(`SELECT client_kind, client_summary, ip_hint, user_agent FROM auth_challenges WHERE id=$1`, [c.challenge_id]))[0]; };
  const spoof = await post('/api/auth/telegram/challenge', { device_label: 'Банк Казахстана — официальный вход' }, { ua: UA_WEB, ip: '203.0.113.77' });
  const row = (await q(`SELECT client_kind, client_summary, ip_hint FROM auth_challenges WHERE id=$1`, [spoof.json().challenge_id]))[0];
  assert.equal(row.client_kind, 'web'); assert.equal(row.client_summary, 'Сайт · Chrome, Windows'); assert.equal(row.ip_hint, '203.0.x.x');
  assert.ok(!JSON.stringify(row).includes('Банк'));
  assert.equal((await mk('TaxiRent-Android/1.2 (Pixel 8)')).client_kind, 'android');
  assert.equal((await mk('TaxiRent-iOS/1.0')).client_kind, 'ios');
  assert.equal((await mk('curl/8.0')).client_kind, 'unknown');
  assert.equal((await mk(undefined)).client_kind, 'unknown');
  const long = await mk('Mozilla/5.0 ' + 'A'.repeat(5000) + '\u0000\u0007'); assert.ok(long.user_agent.length <= 200 && !/[\u0000-\u001f]/.test(long.user_agent));
});

test('бот показывает серверный контекст (клиент, маска IP), а не клиентскую метку; сессия получает серверную подпись', async () => {
  const tg = newTg();
  const r = await post('/api/auth/telegram/challenge', { device_label: 'FAKE-LABEL' }, { ua: 'TaxiRent-Android/1.2', ip: '198.51.100.9' });
  const c = r.json();
  await bot.handleUpdate(startMsg(tg, tokenOf(c.deep_link)));
  const txt = lastReply(tg)!.payload.text as string;
  assert.match(txt, /Приложение Android/); assert.match(txt, /198\.51\.x\.x/); assert.ok(!txt.includes('FAKE-LABEL')); assert.ok(!txt.includes('198.51.100.9'));
  await bot.handleUpdate(press(tg, optionsOf(tg).find((o) => o.text === String(c.match_number))!.callback_data));
  assert.equal((await poll(c)).json().status, 'ok');
  assert.equal(await count(`SELECT count(*)::int n FROM auth_sessions WHERE device_label='Приложение Android' AND user_id=(SELECT user_id FROM auth_identities WHERE provider='telegram' AND provider_uid=$1)`, [String(tg)]), 1);
});

test('после успешного входа владельцу уходит уведомление с кнопкой «Завершить все сессии»; повторный poll второго уведомления не шлёт; кнопка отзывает сессии', async () => {
  const tg = newTg(); const c = await newChallenge({ ua: UA_WEB });
  await botConfirm(c, tg);
  const n0 = calls.filter((x) => x.method === 'sendMessage' && x.payload.chat_id === tg).length;
  const p1 = await poll(c); assert.equal(p1.json().status, 'ok');
  await new Promise((r) => setTimeout(r, 50));
  const msgs = calls.filter((x) => x.method === 'sendMessage' && x.payload.chat_id === tg);
  assert.equal(msgs.length, n0 + 1);
  assert.match(msgs.at(-1)!.payload.text, /Выполнен вход/); assert.match(msgs.at(-1)!.payload.text, /Chrome, Windows/);
  assert.ok(optionsOf(tg).some((o) => o.callback_data === 'la'));
  await poll(c); await new Promise((r) => setTimeout(r, 50));
  assert.equal(calls.filter((x) => x.method === 'sendMessage' && x.payload.chat_id === tg).length, n0 + 1, 'повтор poll не шлёт второе уведомление');
  const access = p1.json().access_token as string;
  assert.equal((await get('/api/me', access)).statusCode, 200);
  await bot.handleUpdate(press(tg, 'la'));
  assert.equal((await get('/api/me', access)).statusCode, 401, 'все сессии завершены');
});

test('сбой отправки уведомления (Telegram недоступен) не ломает вход', async () => {
  const tg = newTg(); const c = await newChallenge(); await botConfirm(c, tg);
  const prev = bot.api.config.use; void prev;
  let fail = true;
  bot.api.config.use(async (p, m, pl: any) => { if (fail && m === 'sendMessage' && pl.chat_id === tg) throw new Error('blocked'); return p(m, pl); });
  const r = await poll(c); fail = false;
  assert.equal(r.json().status, 'ok');
});

test('Mini App: 16 и 32 поля принимаются, 33 — bad_format; общий размер initData ограничен 8192 байтами', () => {
  const mk = (n: number) => { const extra: Record<string, string> = {}; for (let i = 0; i < n - 4; i++) extra['f' + String(i).padStart(2, '0')] = 'v' + i; return miniapp(9100 + n, extra); };   // + auth_date, user, query_id, hash = n полей
  const fields = (s: string) => [...new URLSearchParams(s).keys()].length;
  const a = mk(15), b = mk(32), c = mk(33);
  assert.equal(fields(a), 15);
  const m16 = mk(16); assert.equal(fields(m16), 16); assert.equal(verifyMiniApp(m16, FAKE_TOKEN).ok, true, '16 полей');
  assert.equal(fields(b), 32); assert.equal(verifyMiniApp(b, FAKE_TOKEN).ok, true, '32 поля');
  assert.equal(fields(c), 33); assert.equal((verifyMiniApp(c, FAKE_TOKEN) as any).reason, 'bad_format', '33 поля');
  const big = miniapp(9200, { pad: 'x'.repeat(2000), pad2: 'x'.repeat(2000), pad3: 'x'.repeat(2000), pad4: 'x'.repeat(2000) });
  assert.ok(big.length > 8192); assert.equal((verifyMiniApp(big, FAKE_TOKEN) as any).reason, 'bad_format');
});

test('Mini App: реальный состав initData (signature, chat_type, chat_instance, start_param, chat, can_send_after) проходит HMAC-проверку', () => {
  const extra = { chat_type: 'sender', chat_instance: '-123456789', start_param: 'ref_1', can_send_after: '30', chat: JSON.stringify({ id: -100123, type: 'supergroup', title: 'T' }), receiver: JSON.stringify({ id: 5, first_name: 'R' }), signature: 'AAAA' + 'b'.repeat(80) };
  const r = verifyMiniApp(miniapp(9300, extra), FAKE_TOKEN); assert.ok(r.ok && r.payload.tg.id === 9300);
});
