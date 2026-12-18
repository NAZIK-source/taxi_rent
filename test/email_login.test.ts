import './env.js';
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { pool, q } from '../src/db.js';
import { config } from '../src/config.js';
import { buildServer } from '../src/api/server.js';
import { createBot } from '../src/bot/bot.js';
import { confirmChallengeByBot } from '../src/services/telegramLogin.js';
import { confirmPhoneViaTelegramContact } from '../src/services/authIdentities.js';
import { createCarListing, upsertTelegramUser } from '../src/services/listings.js';
import { approveListing, blockUser } from '../src/services/moderation.js';
import { setMailTransportForTests } from '../src/services/mailer.js';
import { normalizeContactPhone } from '../src/services/registration.js';
import { normalizeEmail, maskEmail } from '../src/services/emailLogin.js';
import { car, makeAdmin, resetDb } from './helpers.js';

config.botToken = '123456:FAKE_TOKEN_FOR_TESTS'; config.botUsername = 'taxirent_test_bot'; config.emailLogin = true;
const calls: { method: string; payload: any }[] = [];
const bot = createBot('123456:FAKE_TOKEN_FOR_TESTS');
(bot as any).botInfo = { id: 1, is_bot: true, first_name: 'T', username: 'taxirent_test_bot', can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false };
bot.api.config.use(async (_p, method, payload: any) => { calls.push({ method, payload }); return { ok: true, result: method.startsWith('send') ? { message_id: 1, chat: { id: payload.chat_id, type: 'private' }, date: 0 } : true } as any; });
const app = buildServer(bot);
let upd = 700_000;
const tgFrom = (id: number) => ({ id, is_bot: false, first_name: 'Новый', last_name: 'Человек', username: 'u' + id });
const tgChat = (id: number) => ({ id, type: 'private' as const, first_name: 'U' });
/** Настоящий путь бота: /start <токен> → нажатие верного числа. Пользователь создаётся ТОЛЬКО здесь. */
async function botConfirm(tg: number, c: { deep_link: string; challenge_id: string; match_number: number }) {
  const tok = new URL(c.deep_link).searchParams.get('start')!;
  await bot.handleUpdate({ update_id: ++upd, message: { message_id: 1, date: 0, chat: tgChat(tg), from: tgFrom(tg), text: `/start ${tok}`, entities: [{ type: 'bot_command', offset: 0, length: 6 }] } } as any);
  await bot.handleUpdate({ update_id: ++upd, callback_query: { id: String(upd), from: tgFrom(tg), chat_instance: 'c', data: `ac:${c.challenge_id}:${c.match_number}`, message: { message_id: 1, date: 0, chat: tgChat(tg), text: 'x' } } } as any);
}
const ORIGIN = 'https://taxirent.test';
let ipn = 1, tgSeq = 9_960_000, mailSeq = 0;
const newTg = () => ++tgSeq;
const newMail = () => `user${++mailSeq}@example.com`;
const outbox: { to: string; subject: string; text: string }[] = [];
let failMail = false;
setMailTransportForTests({ send: async (m) => { if (failMail) throw new Error('smtp down'); outbox.push(m); } });
const codeTo = (to: string) => { const m = [...outbox].reverse().find((x) => x.to === to); assert.ok(m, 'письмо для ' + to); return /\b(\d{6})\b/.exec(m!.text)![1]; };

class Browser {
  jar = new Map<string, string>(); addr = `10.55.${Math.floor(ipn / 250)}.${(ipn++ % 250) + 1}`;
  cookieHeader(path: string) { return [...this.jar.entries()].filter(([k]) => !(k === 'tr_rt' || k.startsWith('tr_pc_')) || path.startsWith('/api/web/auth')).map(([k, v]) => `${k}=${v}`).join('; '); }
  async call(method: string, url: string, o: { payload?: any; headers?: Record<string, string>; csrf?: boolean } = {}) {
    const headers: Record<string, string> = { ...(o.csrf === false ? {} : { origin: ORIGIN, 'x-requested-with': 'taxirent-web', 'sec-fetch-site': 'same-origin' }), ...(o.headers ?? {}) };
    const ck = this.cookieHeader(url); if (ck) headers.cookie = ck;
    const r = await app.inject({ method: method as any, url, headers, payload: method === 'GET' ? undefined : (o.payload ?? {}), remoteAddress: this.addr });
    for (const c of ([] as string[]).concat(r.headers['set-cookie'] ?? [])) {
      const [kv, ...attrs] = c.split(';'); const i = kv.indexOf('='); const k = kv.slice(0, i), v = kv.slice(i + 1);
      if (attrs.some((a) => /^\s*Max-Age=0$/i.test(a)) || v === '') this.jar.delete(k); else this.jar.set(k, v);
    }
    return r;
  }
  async login(tg: number, name = 'Иван Петров') {
    await upsertTelegramUser({ id: tg, username: 'u' + tg, name });      // прежний аккаунт: создан раньше, не через веб-вход
    const b = (await this.call('POST', '/api/web/auth/challenge')).json();
    assert.equal((await confirmChallengeByBot(b.challenge_id, tg, b.match_number)).result, 'confirmed');
    assert.equal((await this.call('POST', `/api/web/auth/challenge/${b.challenge_id}/poll`)).json().status, 'ok');
  }
  async challenge() { const r = await this.call('POST', '/api/web/auth/challenge'); assert.equal(r.statusCode, 201, r.body); return r.json(); }
  poll = async (id: string) => (await this.call('POST', `/api/web/auth/challenge/${id}/poll`)).json().status;
  /** Новая регистрация через сайт: настоящий бот создаёт пользователя при подтверждении входа. */
  async loginNew(tg: number, o: { phone?: string } = {}) {
    const b = await this.challenge();
    await botConfirm(tg, b);
    const uid = (await q(`SELECT user_id FROM auth_identities WHERE provider='telegram' AND provider_uid=$1`, [String(tg)]))[0].user_id as number;
    if (o.phone) await confirmPhoneViaTelegramContact(uid, o.phone);
    assert.equal(await this.poll(b.challenge_id), 'ok');
    return uid;
  }
  start = (email: string) => this.call('POST', '/api/web/auth/email/start', { payload: { email } });
  verify = (id: string, code: string) => this.call('POST', `/api/web/auth/email/${id}/verify`, { payload: { code } });
  /** Полный путь: старт → код из письма → подтверждение. Возвращает ответ подтверждения и id попытки. */
  async emailIn(email: string) { const s = await this.start(email); assert.equal(s.statusCode, 201, s.body); const id = s.json().attempt_id; return { id, r: await this.verify(id, codeTo(email)) }; }
  session = async () => (await this.call('GET', '/api/web/session')).json();
}
const uidByEmail = async (e: string) => (await q(`SELECT user_id FROM auth_identities WHERE provider='email' AND provider_uid=$1`, [e]))[0]?.user_id as number | undefined;
const usersCount = async () => (await q('SELECT count(*)::int n FROM users'))[0].n as number;
const PHONE = '+7 700 123 45 67';

before(async () => { await resetDb(); });
beforeEach(async () => { outbox.length = 0; failMail = false; await q('DELETE FROM auth_throttle'); });
after(async () => { setMailTransportForTests(null); await app.close(); await pool.end(); });

test('1: нормализация email и контакта; маска адреса', () => {
  assert.equal(normalizeEmail('  Ivan.Petrov@Example.COM '), 'ivan.petrov@example.com');
  for (const bad of ['', 'a', 'a@b', 'a@@b.kz', 'a b@c.kz', '.a@c.kz', 'a..b@c.kz', 'a@-c.kz', 'a@c', 'x'.repeat(70) + '@c.kz', 5 as any]) assert.throws(() => normalizeEmail(bad), /почт|адрес/i, String(bad));
  assert.equal(maskEmail('ivan.petrov@example.com'), 'i*****@example.com'); assert.ok(!maskEmail('ab@c.kz').includes('b@'));
  for (const [raw, want] of [['+7 700 123 45 67', '+77001234567'], ['8 700 123-45-67', '+77001234567'], ['7001234567', '+77001234567'], ['+7(700)1234567', '+77001234567'], ['+44 20 7946 0958', '+442079460958']])
    assert.equal(normalizeContactPhone(raw), want, raw);
  for (const bad of ['', '   ', '12345', '+7 700 123', '+7 000 123 45 67', 'abc', '+7 700 123 45 67 89', '+7700123456789012345', null, 7001234567 as any]) assert.throws(() => normalizeContactPhone(bad), /Введите|Проверьте|должен|только/, String(bad));
});

test('2: email выключен по умолчанию: опции, маршруты 503, Telegram работает', async () => {
  config.emailLogin = false;
  try {
    const br = new Browser();
    assert.deepEqual((await br.call('GET', '/api/web/auth/options')).json(), { telegram: true, email: false, password: false });
    assert.equal((await br.start(newMail())).statusCode, 503); assert.equal(outbox.length, 0);
    await br.login(newTg()); assert.equal((await br.session()).authenticated, true);
  } finally { config.emailLogin = true; }
  assert.deepEqual((await new Browser().call('GET', '/api/web/auth/options')).json(), { telegram: true, email: true, password: true });
});

test('3: регистрация по email: код, «Создать аккаунт», обязательный контакт; кабинет закрыт до контакта; номер не в users.phone', async () => {
  const br = new Browser(); const email = newMail();
  const s = await br.start(email); assert.equal(s.statusCode, 201);
  const sj = s.json(); assert.ok(!JSON.stringify(sj).match(/\b\d{6}\b/) && sj.masked_email.endsWith('@example.com') && sj.expires_in === 300 && sj.resend_after === 60);
  assert.match(String(s.headers['set-cookie']), /tr_pc_.*HttpOnly/); assert.equal(s.headers['cache-control'], 'no-store');
  const code = codeTo(email); assert.match(code, /^\d{6}$/);
  const row = (await q('SELECT code_hash, browser_hash FROM auth_email_attempts WHERE id=$1', [sj.attempt_id]))[0];
  assert.ok(row.code_hash !== code && !row.code_hash.includes(code) && /^[0-9a-f]{64}$/.test(row.code_hash), 'в БД только хэш');
  const wrong = await br.verify(sj.attempt_id, code === '000000' ? '111111' : '000000'); assert.equal(wrong.statusCode, 422); assert.equal(wrong.json().attempts_left, 4);
  const ok = await br.verify(sj.attempt_id, code); assert.deepEqual(ok.json(), { status: 'choose', masked_email: sj.masked_email });
  assert.equal(await uidByEmail(email), undefined, 'до выбора аккаунт не создан');
  const n0 = await usersCount();
  const cr = await br.call('POST', `/api/web/auth/email/${sj.attempt_id}/create`); assert.equal(cr.statusCode, 200); assert.deepEqual(cr.json(), { status: 'ok', registration: 'pending' });
  const names = ([] as string[]).concat(cr.headers['set-cookie'] as any).map((c) => c.split('=')[0]); assert.equal(new Set(names).size, names.length, 'без дублей Set-Cookie');
  assert.equal(await usersCount(), n0 + 1);
  const uid = (await uidByEmail(email))!; assert.ok(uid);
  assert.equal((await q('SELECT auth_method FROM auth_sessions WHERE user_id=$1', [uid]))[0].auth_method, 'email_code');
  assert.equal((await br.session()).user.registration, 'pending'); assert.equal((await br.session()).authenticated, true);
  for (const p of ['/api/web/me/profile', '/api/web/me/listings', '/api/web/me']) { const r = await br.call('GET', p); assert.equal(r.statusCode, 403, p); assert.equal(r.json().error, 'registration_incomplete'); }
  assert.equal((await br.call('PUT', '/api/web/me/profile', { payload: { type: 'private', name: 'Хакер' } })).statusCode, 403);
  assert.equal((await br.call('GET', '/api/web/me/avatar')).statusCode, 403);
  assert.equal((await br.call('GET', '/api/web/me/registration')).json().pending, true);
  for (const bad of ['', '   ', '12345', '+7 700 12', 'abc', '+7 000 123 45 67']) { const r = await br.call('POST', '/api/web/me/registration/contact', { payload: { phone: bad } }); assert.equal(r.statusCode, 422, bad); assert.equal(r.json().field, 'phone'); }
  assert.equal((await br.call('POST', '/api/web/me/registration/contact', { payload: { phone: PHONE }, csrf: false })).statusCode, 403);
  assert.equal((await br.call('POST', '/api/web/me/registration/contact', { payload: { phone: PHONE } })).statusCode, 200);
  assert.equal((await br.session()).user.registration, null);
  const p = (await br.call('GET', '/api/web/me/profile')).json();
  assert.equal(p.contact_phone, '+77001234567'); assert.deepEqual(p.providers, ['email']); assert.equal(p.phone, null); assert.match(p.email_masked, /^u\*+@example\.com$/);
  assert.equal((await q('SELECT phone FROM users WHERE id=$1', [uid]))[0].phone, null, 'вручную введённый номер не попадает в users.phone (его берёт бот)');
  assert.equal((await q(`SELECT count(*)::int n FROM auth_identities WHERE user_id=$1 AND provider='phone'`, [uid]))[0].n, 0, 'и не становится привязкой');
  assert.equal((await br.call('POST', '/api/web/me/registration/contact', { payload: { phone: '+7 701 000 00 00' } })).statusCode, 409, 'повторно не меняется');
  assert.ok(!JSON.stringify(await q(`SELECT details FROM audit_log WHERE actor_id=$1`, [uid])).includes('7001234567'), 'номер не в аудите');
});

test('4: незавершённая регистрация переживает выход и повторный вход; обойти повторной попыткой нельзя', async () => {
  const email = newMail(); const a = new Browser();
  const { id } = await a.emailIn(email); await a.call('POST', `/api/web/auth/email/${id}/create`);
  assert.equal((await a.call('GET', '/api/web/me/profile')).statusCode, 403);
  assert.equal((await a.call('POST', '/api/web/auth/logout')).statusCode, 200);
  const b = new Browser(); const { r } = await b.emailIn(email);
  assert.deepEqual(r.json(), { status: 'ok', registration: 'pending' }, 'известный адрес входит сразу и снова упирается в контакт');
  assert.equal((await b.call('GET', '/api/web/me/listings')).statusCode, 403);
  assert.equal((await b.call('POST', '/api/web/me/registration/contact', { payload: { phone: PHONE } })).statusCode, 200);
  assert.equal((await b.call('GET', '/api/web/me/profile')).statusCode, 200);
  const c = new Browser(); assert.equal((await c.emailIn(email)).r.json().registration, null, 'после завершения контакт больше не просят');
});

test('5: регистрация через Telegram: контакт обязателен; старый аккаунт и контакт из бота не блокируются', async () => {
  const fresh = new Browser(); const uid = await fresh.loginNew(newTg());
  assert.equal((await fresh.session()).user.registration, 'pending');
  assert.equal((await fresh.call('GET', '/api/web/me/listings')).statusCode, 403);
  await fresh.call('POST', '/api/web/auth/logout');
  const again = new Browser(); await again.login((await q(`SELECT provider_uid FROM auth_identities WHERE user_id=$1 AND provider='telegram'`, [uid]))[0].provider_uid);
  assert.equal((await again.session()).user.registration, 'pending', 'повторный вход не снимает ограничение');
  assert.equal((await again.call('POST', '/api/web/me/registration/contact', { payload: { phone: PHONE } })).statusCode, 200);
  assert.equal((await q('SELECT phone FROM users WHERE id=$1', [uid]))[0].phone, null);
  const old = new Browser(); await old.login(newTg());                                   // существующий пользователь (создан до входа), телефона нет
  assert.equal((await old.session()).user.registration, null); assert.equal((await old.call('GET', '/api/web/me/profile')).statusCode, 200);
  const botPhone = new Browser(); const bid = await botPhone.loginNew(newTg(), { phone: '+77015550001' });
  assert.equal((await botPhone.session()).user.registration, null, 'собственный контакт через бота повторно не запрашивается');
  assert.equal((await botPhone.call('GET', '/api/web/me/profile')).json().contact_phone, '+77015550001'); void bid;
});

test('6: введённый номер совпадает с чужим подтверждённым: чужой не блокируется и не меняется, утечек нет', async () => {
  const owner = new Browser(); const oid = await owner.loginNew(newTg(), { phone: '+77012223344' });
  const e = newMail(); const br = new Browser(); const { id } = await br.emailIn(e); await br.call('POST', `/api/web/auth/email/${id}/create`);
  assert.equal((await br.call('POST', '/api/web/me/registration/contact', { payload: { phone: '8 701 222 33 44' } })).statusCode, 200, 'совпадение с чужим номером не ошибка и ничего не раскрывает');
  assert.equal((await q('SELECT phone FROM users WHERE id=$1', [oid]))[0].phone, '+77012223344');
  assert.equal((await q(`SELECT count(*)::int n FROM auth_identities WHERE provider='phone' AND provider_uid='+77012223344'`))[0].n, 1);
  const admin = (await makeAdmin()).user.id; const lid = await createCarListing(oid, car({ model: 'camry', contactPhone: '+77012223344' })); await approveListing(lid, admin);
  const myUid = (await uidByEmail(e))!; const lid2 = await createCarListing(myUid, car({ model: 'rav4' })); await approveListing(lid2, admin);
  const pub = (await new Browser().call('GET', `/api/listings/${lid2}`)).body + (await new Browser().call('GET', '/api/listings?limit=50')).body;
  assert.ok(!pub.includes('7012223344') && !pub.includes('7001234567'), 'контактный номер не в публичном API');
  assert.equal((await q('SELECT contact_phone FROM listings WHERE id=$1', [lid2]))[0].contact_phone, null, 'в объявление не попадает');
  assert.ok(!(await br.call('GET', '/api/web/session')).body.includes('7012223344'));
});

test('7: главный сценарий: владелец из бота привязывает почту и входит с другого устройства — тот же user_id, то же объявление, без дублей', async () => {
  const tg = newTg(); const dev1 = new Browser(); await dev1.login(tg, 'Алексей Бекжанов');
  const uid = (await q(`SELECT user_id FROM auth_identities WHERE provider='telegram' AND provider_uid=$1`, [String(tg)]))[0].user_id;
  await q(`UPDATE users SET phone='+77011112233' WHERE id=$1`, [uid]);
  const admin = (await makeAdmin()).user.id; const lid = await createCarListing(uid, car({ model: 'camry', contactPhone: '+77011112233' })); await approveListing(lid, admin);
  assert.equal((await dev1.call('GET', '/api/web/me/profile')).json().can_link.email, true);
  const email = newMail(); const n0 = await usersCount();
  const st = await dev1.call('POST', '/api/web/auth/email/link/start', { payload: { email } }); assert.equal(st.statusCode, 201);
  assert.equal((await dev1.verify(st.json().attempt_id, codeTo(email))).json().status, 'linked');
  assert.equal(await uidByEmail(email), uid); assert.equal(await usersCount(), n0, 'второго пользователя нет');
  const prof = (await dev1.call('GET', '/api/web/me/profile')).json(); assert.deepEqual(prof.providers.sort(), ['email', 'telegram']); assert.equal(prof.can_link.email, false);
  const dev2 = new Browser(); const li = await dev2.emailIn(email); assert.deepEqual(li.r.json(), { status: 'ok', registration: null });
  const items = (await dev2.call('GET', '/api/web/me/listings')).json().items; assert.deepEqual(items.map((x: any) => x.id), [lid]);
  assert.equal((await q('SELECT contact_phone FROM listings WHERE id=$1', [lid]))[0].contact_phone, '+77011112233', 'контакты объявления не менялись');
  assert.equal((await q('SELECT phone FROM users WHERE id=$1', [uid]))[0].phone, '+77011112233');
  assert.equal(await usersCount(), n0);
  assert.equal((await q('SELECT auth_method FROM auth_sessions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1', [uid]))[0].auth_method, 'email_code');
});

test('8: «У меня уже есть аккаунт»: ничего не создаётся; чужой адрес не переносится; повторная привязка и свежесть входа', async () => {
  const email = newMail(); const br = new Browser(); const s = await br.start(email); const id = s.json().attempt_id;
  await br.verify(id, codeTo(email)); const n0 = await usersCount();
  assert.equal((await br.call('POST', `/api/web/auth/email/${id}/existing`)).statusCode, 200); assert.equal(await usersCount(), n0); assert.equal(await uidByEmail(email), undefined);
  assert.equal((await br.call('POST', `/api/web/auth/email/${id}/create`)).statusCode, 404, 'после отказа создать нельзя');
  // чужой занятый адрес
  const other = new Browser(); const oe = newMail(); const o = await other.emailIn(oe); await other.call('POST', `/api/web/auth/email/${o.id}/create`);
  const me = new Browser(); await me.login(newTg()); const e2 = oe;
  const st = await me.call('POST', '/api/web/auth/email/link/start', { payload: { email: e2 } }); assert.equal(st.statusCode, 201, 'до подтверждения адрес не раскрывается');
  const r = await me.verify(st.json().attempt_id, codeTo(e2)); assert.equal(r.statusCode, 409); assert.equal(r.json().status, 'taken');
  assert.equal(await uidByEmail(e2), (await uidByEmail(oe)), 'привязка прежнего владельца цела');
  const mine = (await me.call('GET', '/api/web/me/profile')).json(); assert.ok(!mine.providers.includes('email'));
  // уже есть своя почта
  const ok = await me.call('POST', '/api/web/auth/email/link/start', { payload: { email: newMail() } }); const ok2e = outbox.at(-1)!.to;
  assert.equal((await me.verify(ok.json().attempt_id, codeTo(ok2e))).json().status, 'linked');
  assert.equal((await me.call('POST', '/api/web/auth/email/link/start', { payload: { email: newMail() } })).statusCode, 409);
  // нужна свежая сессия
  const old = new Browser(); await old.login(newTg()); await q(`UPDATE auth_sessions SET auth_time = now() - interval '20 minutes' WHERE user_id=(SELECT user_id FROM auth_identities WHERE provider='telegram' ORDER BY id DESC LIMIT 1)`);
  const stale = await old.call('POST', '/api/web/auth/email/link/start', { payload: { email: newMail() } }); assert.equal(stale.statusCode, 403); assert.equal(stale.json().error, 'reauth_required');
  assert.equal((await new Browser().call('POST', '/api/web/auth/email/link/start', { payload: { email: newMail() } })).statusCode, 401);
});

test('9: привязка закреплена за пользователем, сессией и браузером', async () => {
  const a1 = new Browser(); const tg = newTg(); await a1.login(tg); const a2 = new Browser(); await a2.login(tg); const b = new Browser(); await b.login(newTg());
  const email = newMail(); const st = await a1.call('POST', '/api/web/auth/email/link/start', { payload: { email } }); const id = st.json().attempt_id; const code = codeTo(email);
  assert.equal((await a2.verify(id, code)).statusCode, 404, 'другое устройство без cookie попытки');
  a2.jar.set(`tr_pc_${id}`, [...a1.jar.entries()].find(([k]) => k === `tr_pc_${id}`)![1]);
  assert.equal((await a2.verify(id, code)).statusCode, 404, 'тот же пользователь, но другая сессия');
  b.jar.set(`tr_pc_${id}`, a1.jar.get(`tr_pc_${id}`)!);
  assert.equal((await b.verify(id, code)).statusCode, 404, 'другой пользователь');
  assert.equal((await new Browser().verify(id, code)).statusCode, 404);
  const anon = new Browser(); anon.jar.set(`tr_pc_${id}`, a1.jar.get(`tr_pc_${id}`)!); assert.equal((await anon.verify(id, code)).statusCode, 404, 'без сессии');
  assert.equal(await uidByEmail(email), undefined);
  assert.equal((await a1.verify(id, code)).json().status, 'linked');
});

test('10: неверный код, 5 проверок, повтор, истечение; повторная отправка делает старый код недействительным', async () => {
  const br = new Browser(); const email = newMail(); const s = await br.start(email); const id = s.json().attempt_id; const code = codeTo(email);
  const bad = code === '123456' ? '654321' : '123456';
  for (let i = 4; i >= 1; i--) assert.equal((await br.verify(id, bad)).json().attempts_left, i);
  const last = await br.verify(id, bad); assert.equal(last.statusCode, 403); assert.equal(last.json().status, 'failed');
  assert.equal((await br.verify(id, code)).statusCode, 404, 'после 5 ошибок верный код не принимается');
  // истечение
  const e2 = newMail(); const s2 = await br.start(e2); await q(`UPDATE auth_email_attempts SET expires_at = now() - interval '1 second' WHERE id=$1`, [s2.json().attempt_id]);
  const ex = await br.verify(s2.json().attempt_id, codeTo(e2)); assert.equal(ex.statusCode, 410);
  // повтор отправки
  const e3 = newMail(); const s3 = await br.start(e3); const id3 = s3.json().attempt_id; const c1 = codeTo(e3);
  const soon = await br.call('POST', `/api/web/auth/email/${id3}/resend`); assert.equal(soon.statusCode, 429); assert.equal(soon.json().error, 'too_soon');
  await q(`UPDATE auth_email_attempts SET last_sent_at = now() - interval '61 seconds' WHERE id=$1`, [id3]);
  assert.equal((await br.call('POST', `/api/web/auth/email/${id3}/resend`)).statusCode, 200);
  assert.equal(outbox.filter((m) => m.to === e3).length, 2); const c2 = codeTo(e3);
  if (c2 !== c1) { assert.equal((await br.verify(id3, c1)).statusCode, 422, 'старый код недействителен'); }
  assert.equal((await br.verify(id3, c2)).json().status, 'choose');
  assert.equal((await br.verify(id3, c2)).json().status, 'choose', 'повтор после подтверждения безвреден и сессию не выдаёт');
  assert.equal((await br.call('GET', '/api/web/session')).json().authenticated, false);
  // лимит отправок на попытку
  const e4 = newMail(); const id4 = (await br.start(e4)).json().attempt_id; let last429 = 0;
  for (let i = 0; i < 6; i++) { await q(`UPDATE auth_email_attempts SET last_sent_at = now() - interval '61 seconds' WHERE id=$1`, [id4]); const r = await br.call('POST', `/api/web/auth/email/${id4}/resend`); if (r.statusCode === 429) { last429 = r.statusCode; assert.equal(r.json().error, 'resend_limit'); break; } }
  assert.equal(last429, 429);
  // код нельзя подобрать: формат
  const e5 = newMail(); const id5 = (await br.start(e5)).json().attempt_id; for (const junk of ['', 'abcdef', '12345', '1234567', null, 123456]) { const r = await br.call('POST', `/api/web/auth/email/${id5}/verify`, { payload: { code: junk } }); assert.ok([422, 403, 404].includes(r.statusCode), String(junk)); }
});

test('11: пределы: по адресу, по IP, общий; сбой доставки без ложного успеха; CSRF; чужая попытка', async () => {
  const br = new Browser(); const same = newMail();
  for (let i = 0; i < 5; i++) assert.equal((await br.start(same)).statusCode, 201);
  const lim = await br.start(same); assert.equal(lim.statusCode, 429); assert.equal(lim.json().error, 'rate_limited');
  assert.equal((await new Browser().start(same)).statusCode, 429, 'лимит по адресу общий для всех IP');
  await q('DELETE FROM auth_throttle'); const ipb = new Browser(); let got429 = false;
  for (let i = 0; i < 12; i++) { const r = await ipb.start(newMail()); if (r.statusCode === 429) { got429 = true; break; } }
  assert.ok(got429, 'лимит по IP');
  await q('DELETE FROM auth_throttle'); failMail = true; const nb = new Browser(); const e = newMail();
  const d = await nb.start(e); assert.equal(d.statusCode, 502); assert.equal(d.json().error, 'delivery_failed'); assert.ok(!String(d.headers['set-cookie'] ?? '').includes('tr_pc_'), 'cookie попытки не выдана');
  assert.equal((await q(`SELECT count(*)::int n FROM auth_email_attempts WHERE email=$1 AND status='pending'`, [e]))[0].n, 0, 'неудавшаяся попытка закрыта');
  failMail = false;
  const e2 = newMail(); const id = (await nb.start(e2)).json().attempt_id; failMail = true; await q(`UPDATE auth_email_attempts SET last_sent_at = now() - interval '61 seconds' WHERE id=$1`, [id]);
  assert.equal((await nb.call('POST', `/api/web/auth/email/${id}/resend`)).statusCode, 502); failMail = false;
  assert.equal((await nb.verify(id, codeTo(e2))).json().status, 'choose', 'сбой повторной отправки не отменяет действующий код');
  assert.equal((await nb.call('POST', '/api/web/auth/email/start', { payload: { email: newMail() }, csrf: false })).statusCode, 403);
  assert.equal((await nb.call('POST', '/api/web/auth/email/start', { payload: { email: 'не почта' } })).statusCode, 422);
  assert.equal((await nb.call('POST', '/api/web/auth/email/start', { payload: {} })).statusCode, 422);
  assert.equal((await new Browser().verify(id, '123456')).statusCode, 404, 'чужая попытка без cookie');
  assert.equal((await nb.call('POST', '/api/web/auth/email/not-a-uuid/verify', { payload: { code: '123456' } })).statusCode, 404);
});

test('12: параллельные подтверждения: одна сессия, один пользователь', async () => {
  const email = newMail(); const br = new Browser(); const id = (await br.start(email)).json().attempt_id; const code = codeTo(email);
  const [v1, v2] = await Promise.all([br.verify(id, code), br.verify(id, code)]); assert.deepEqual([v1.json().status, v2.json().status], ['choose', 'choose']);
  const n0 = await usersCount();
  const res = await Promise.all([br.call('POST', `/api/web/auth/email/${id}/create`), br.call('POST', `/api/web/auth/email/${id}/create`), br.call('POST', `/api/web/auth/email/${id}/create`)]);
  assert.equal(res.filter((r) => r.statusCode === 200).length, 1, res.map((r) => r.statusCode).join()); assert.equal(await usersCount(), n0 + 1);
  assert.equal((await q(`SELECT count(*)::int n FROM auth_identities WHERE provider='email' AND provider_uid=$1`, [email]))[0].n, 1);
  // известный адрес: два параллельных входа с одним кодом — одна сессия
  const e2 = newMail(); const a = new Browser(); const r0 = await a.emailIn(e2); await a.call('POST', `/api/web/auth/email/${r0.id}/create`);
  const b = new Browser(); const id2 = (await b.start(e2)).json().attempt_id; const c2 = codeTo(e2);
  const uid = (await uidByEmail(e2))!; const before = (await q('SELECT count(*)::int n FROM auth_sessions WHERE user_id=$1', [uid]))[0].n;
  const ps = await Promise.all([b.verify(id2, c2), b.verify(id2, c2)]);
  assert.equal(ps.filter((r) => r.json().status === 'ok').length, 1, ps.map((r) => r.body).join()); assert.equal((await q('SELECT count(*)::int n FROM auth_sessions WHERE user_id=$1', [uid]))[0].n, before + 1);
});

test('13: администратор/модератор не входят по почте; заблокированный не входит; параллельные вкладки независимы', async () => {
  const adm = (await makeAdmin(790101)).user.id; const ae = newMail();
  await q(`INSERT INTO auth_identities (user_id, provider, provider_uid, verified_at, verified_via) VALUES ($1,'email',$2,now(),'email_code')`, [adm, ae]);
  const b = new Browser(); const r = (await b.emailIn(ae)).r; assert.equal(r.statusCode, 403); assert.equal(r.json().status, 'privileged'); assert.equal((await b.session()).authenticated, false);
  const u = new Browser(); const ue = newMail(); const x = await u.emailIn(ue); await u.call('POST', `/api/web/auth/email/${x.id}/create`);
  await blockUser((await uidByEmail(ue))!, adm, 'тест'); assert.equal((await u.session()).authenticated, false, 'блокировка действует сразу');
  const again = new Browser(); const ar = (await again.emailIn(ue)).r; assert.equal(ar.statusCode, 403);
  const tabs = new Browser(); const e1 = newMail(), e2 = newMail(); const s1 = (await tabs.start(e1)).json().attempt_id; const s2 = (await tabs.start(e2)).json().attempt_id;
  assert.equal((await tabs.verify(s1, codeTo(e1))).statusCode, 404, 'новая попытка закрывает прежнюю в этом браузере');
  assert.equal((await tabs.verify(s2, codeTo(e2))).json().status, 'choose');
});

test('14: обратный путь: владелец email подключает Telegram; чужой Telegram не переносится; бот replace:true не трогает вход по почте', async () => {
  const email = newMail(); const br = new Browser(); const x = await br.emailIn(email); await br.call('POST', `/api/web/auth/email/${x.id}/create`);
  await br.call('POST', '/api/web/me/registration/contact', { payload: { phone: PHONE } }); const uid = (await uidByEmail(email))!;
  assert.equal((await br.call('GET', '/api/web/me/profile')).json().can_link.telegram, true);
  const tg = newTg(); const st = await br.call('POST', '/api/web/auth/telegram/link/start'); assert.equal(st.statusCode, 201); const sj = st.json();
  assert.match(sj.deep_link, /^https:\/\/t\.me\/taxirent_test_bot\?start=/); assert.ok(!JSON.stringify(sj).includes('secret'));
  assert.equal((await br.call('POST', `/api/web/auth/telegram/link/${sj.challenge_id}/poll`)).json().status, 'pending');
  assert.equal((await confirmChallengeByBot(sj.challenge_id, tg, sj.match_number)).result, 'confirmed');
  assert.equal((await br.call('POST', `/api/web/auth/telegram/link/${sj.challenge_id}/poll`)).json().status, 'ok');
  assert.equal((await q(`SELECT user_id FROM auth_identities WHERE provider='telegram' AND provider_uid=$1`, [String(tg)]))[0].user_id, uid);
  assert.deepEqual((await br.call('GET', '/api/web/me/profile')).json().providers.sort(), ['email', 'telegram']);
  const viaTg = new Browser(); await viaTg.login(tg); assert.equal((await q(`SELECT count(*)::int n FROM users`))[0].n > 0, true);
  assert.equal((await viaTg.call('GET', '/api/web/me/profile')).json().email_masked !== null, true, 'Telegram-вход ведёт в тот же аккаунт');
  // бот: собственный контакт с replace:true не отключает почту и не создаёт второй аккаунт
  await confirmPhoneViaTelegramContact(uid, '+77015550002'); await confirmPhoneViaTelegramContact(uid, '+77015550003');
  assert.equal((await q(`SELECT count(*)::int n FROM auth_identities WHERE user_id=$1 AND provider='email' AND verified_at IS NOT NULL`, [uid]))[0].n, 1);
  assert.equal((await new Browser().emailIn(email)).r.json().status, 'ok');
  // конфликт: Telegram уже принадлежит другому аккаунту
  const other = new Browser(); await other.login(newTg()); const otherTg = (await q(`SELECT provider_uid FROM auth_identities WHERE provider='telegram' ORDER BY id DESC LIMIT 1`))[0].provider_uid;
  const e2 = newMail(); const m = new Browser(); const y = await m.emailIn(e2); await m.call('POST', `/api/web/auth/email/${y.id}/create`); await m.call('POST', '/api/web/me/registration/contact', { payload: { phone: PHONE } });
  const s2 = (await m.call('POST', '/api/web/auth/telegram/link/start')).json(); await confirmChallengeByBot(s2.challenge_id, Number(otherTg), s2.match_number);
  const cf = await m.call('POST', `/api/web/auth/telegram/link/${s2.challenge_id}/poll`); assert.equal(cf.statusCode, 409); assert.equal(cf.json().status, 'conflict');
  assert.equal((await q(`SELECT user_id FROM auth_identities WHERE provider='telegram' AND provider_uid=$1`, [otherTg]))[0].user_id !== (await uidByEmail(e2)), true);
  assert.equal((await new Browser().call('POST', '/api/web/auth/telegram/link/start')).statusCode, 401);
});

test('15: вход по привязанной почте с другого устройства: тот же user_id, объявление и аватар', async () => {
  const email = newMail(); const a = new Browser(); const x = await a.emailIn(email); await a.call('POST', `/api/web/auth/email/${x.id}/create`);
  await a.call('POST', '/api/web/me/registration/contact', { payload: { phone: PHONE } }); const uid = (await uidByEmail(email))!;
  const sharp = (await import('sharp')).default;
  const png = await sharp({ create: { width: 200, height: 200, channels: 3, background: '#39c' } }).png().toBuffer();
  const pr = await a.call('PUT', '/api/web/me/profile', { payload: { type: 'private', name: 'Серик', avatar: { data: png.toString('base64') } } }); assert.equal(pr.statusCode, 200, pr.body);
  const lid = await createCarListing(uid, car({ model: 'solaris' })); await approveListing(lid, (await makeAdmin()).user.id);
  const dev2 = new Browser(); assert.equal((await dev2.emailIn(email)).r.json().status, 'ok');
  assert.equal((await dev2.call('GET', '/api/web/me/profile')).json().avatar_v, pr.json().avatar_v);
  assert.deepEqual((await dev2.call('GET', '/api/web/me/listings')).json().items.map((i: any) => i.id), [lid]);
  assert.equal((await dev2.call('GET', '/api/web/me/avatar')).statusCode, 200);
  assert.equal((await q(`SELECT count(*)::int n FROM users WHERE name='Серик'`))[0].n, 1);
});

test('16: выход отзывает сессию email; смена пользователя; кэш и cookie', async () => {
  const email = newMail(); const br = new Browser(); const x = await br.emailIn(email); await br.call('POST', `/api/web/auth/email/${x.id}/create`);
  await br.call('POST', '/api/web/me/registration/contact', { payload: { phone: PHONE } });
  const cookies = ([] as string[]).concat((await br.call('GET', '/api/web/session')).headers['set-cookie'] ?? []);
  assert.equal(cookies.length, 0);
  for (const p of ['/api/web/session', '/api/web/auth/options', '/api/web/me/registration']) assert.equal((await br.call('GET', p)).headers['cache-control'], 'no-store', p);
  assert.equal((await br.call('POST', '/api/web/auth/logout')).statusCode, 200);
  assert.equal((await br.session()).authenticated, false); assert.equal((await br.call('GET', '/api/web/me/profile')).statusCode, 401);
  assert.equal((await q(`SELECT count(*)::int n FROM auth_sessions WHERE user_id=$1 AND revoked_at IS NULL`, [(await uidByEmail(email))!]))[0].n, 0);
});

test('17: код и адрес не попадают в логи и ответы; секрет отличает хэши', async () => {
  const logs: string[] = []; const orig = { l: console.log, e: console.error, w: console.warn };
  console.log = (...a) => logs.push(a.join(' ')); console.error = (...a) => logs.push(a.join(' ')); console.warn = (...a) => logs.push(a.join(' '));
  try {
    const br = new Browser(); const email = newMail(); const s = await br.start(email); const code = codeTo(email); await br.verify(s.json().attempt_id, code); await br.verify(s.json().attempt_id, '000000');
    assert.ok(!logs.join('\n').includes(code) && !logs.join('\n').includes(email), 'ни кода, ни адреса в логах');
    assert.ok(!s.body.includes(email), 'ответ старта не содержит полного адреса');
    const e2 = newMail(); const s2 = await br.start(e2); const c2 = codeTo(e2); const prevSecret = config.emailCodeSecret; config.emailCodeSecret = 'x'.repeat(40);
    assert.equal((await br.verify(s2.json().attempt_id, c2)).statusCode, 422, 'с другим серверным секретом прежний хэш не сходится'); config.emailCodeSecret = prevSecret;
  } finally { console.log = orig.l; console.error = orig.e; console.warn = orig.w; }
});

const pending = async (uid: number) => (await import('../src/services/registration.js')).registrationPending(uid);
const uidOfTg = async (tg: number) => (await q(`SELECT user_id FROM auth_identities WHERE provider='telegram' AND provider_uid=$1`, [String(tg)]))[0]?.user_id as number | undefined;
const regRows = async (uid: number) => (await q('SELECT count(*)::int n FROM web_registrations WHERE user_id=$1', [uid]))[0].n as number;

test('18: прерванный вход: бот создал пользователя, браузер закрыт до первого poll — при повторном входе контакт всё равно обязателен', async () => {
  const tg = newTg(); const first = new Browser(); const c = await first.challenge();
  await botConfirm(tg, c);                                   // подтверждено и создано; первый poll не выполнялся (вкладка закрыта)
  const uid = (await uidOfTg(tg))!; assert.ok(uid);
  assert.equal(await regRows(uid), 1, 'факт веб-регистрации записан вместе с созданием пользователя');
  assert.equal(await pending(uid), true);
  const again = new Browser(); await again.login(tg);        // спустя время, новый вход тем же Telegram
  assert.equal((await again.session()).user.registration, 'pending', 'ограничение не пропало');
  assert.equal((await again.call('GET', '/api/web/me/listings')).statusCode, 403);
  assert.equal(await first.poll(c.challenge_id), 'ok', 'запоздалый poll первого браузера выдаёт сессию');
  assert.equal((await first.session()).user.registration, 'pending');
  assert.equal(await regRows(uid), 1);
});

test('19: повторное подтверждение и параллельные входы: одна запись, без дублей пользователя; завершённая регистрация не сбрасывается', async () => {
  const tg = newTg(); const a = new Browser(), b = new Browser(); const ca = await a.challenge(), cb = await b.challenge(); const n0 = await usersCount();
  await Promise.all([botConfirm(tg, ca), botConfirm(tg, cb)]);
  assert.equal(await usersCount(), n0 + 1, 'один пользователь на два параллельных подтверждения');
  const uid = (await uidOfTg(tg))!; assert.equal(await regRows(uid), 1);
  assert.deepEqual([await a.poll(ca.challenge_id), await b.poll(cb.challenge_id)], ['ok', 'ok']);
  assert.equal((await a.session()).user.registration, 'pending'); assert.equal((await b.session()).user.registration, 'pending');
  await bot.handleUpdate({ update_id: ++upd, callback_query: { id: String(upd), from: tgFrom(tg), chat_instance: 'c', data: `ac:${ca.challenge_id}:${ca.match_number}`, message: { message_id: 1, date: 0, chat: tgChat(tg), text: 'x' } } } as any);   // повторное нажатие
  assert.equal(await regRows(uid), 1); assert.equal(await usersCount(), n0 + 1);
  assert.equal((await a.call('POST', '/api/web/me/registration/contact', { payload: { phone: PHONE } })).statusCode, 200);
  const c3 = new Browser(); const ch = await c3.challenge(); await botConfirm(tg, ch); assert.equal(await c3.poll(ch.challenge_id), 'ok');
  assert.equal((await c3.session()).user.registration, null, 'после завершения новый вход не возвращает шаг контакта');
  assert.equal(await regRows(uid), 1);
});

test('20: контакт, полученный ботом, снимает обязательность; прежний аккаунт без телефона и без объявлений не считается новым', async () => {
  const tg = newTg(); const br = new Browser(); const c = await br.challenge(); await botConfirm(tg, c);
  const uid = (await uidOfTg(tg))!; assert.equal(await pending(uid), true);
  await confirmPhoneViaTelegramContact(uid, '+77015559900');
  assert.equal(await pending(uid), false, 'собственный контакт через бота: повторно не спрашиваем');
  assert.equal(await br.poll(c.challenge_id), 'ok'); assert.equal((await br.session()).user.registration, null);
  // прежний аккаунт (создан ботом вне веб-входа, в том числе УЖЕ ПОСЛЕ начала входа на сайте) — не ограничивается
  const tg2 = newTg(); const w = new Browser(); const c2 = await w.challenge();
  const oldU = await upsertTelegramUser({ id: tg2, username: 'old', name: 'Старый' });
  await botConfirm(tg2, c2); assert.equal(await w.poll(c2.challenge_id), 'ok');
  assert.equal(await regRows(oldU.id), 0); assert.equal((await w.session()).user.registration, null);
  assert.equal((await w.call('GET', '/api/web/me/profile')).statusCode, 200);
  // обычный вход через бота (без сайта) регистрации не помечает
  const tg3 = newTg(); const viaBot = await upsertTelegramUser({ id: tg3, username: 'b', name: 'Из бота' }); assert.equal(await regRows(viaBot.id), 0);
});

test('R1: повторный вход по почте — обычный пользователь и администратор/модератор (воспроизведение сообщения «Не удалось подтвердить адрес»)', async () => {
  for (const role of [null, 'admin', 'moderator'] as const) {
    const tg = newTg(); const dev = new Browser(); await dev.login(tg, 'Назар Тест');
    const uid = (await q(`SELECT user_id FROM auth_identities WHERE provider='telegram' AND provider_uid=$1`, [String(tg)]))[0].user_id as number;
    if (role) await q(`INSERT INTO user_roles (user_id, role) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [uid, role]);
    const email = newMail();
    const st = await dev.call('POST', '/api/web/auth/email/link/start', { payload: { email } });
    assert.equal((await dev.verify(st.json().attempt_id, codeTo(email))).json().status, 'linked', String(role));
    assert.equal((await dev.call('POST', '/api/web/auth/logout')).statusCode < 300, true);
    const b2 = new Browser(); const li = await b2.emailIn(email);
    if (role) { assert.equal(li.r.statusCode, 403); assert.deepEqual(li.r.json(), { status: 'privileged' }, 'причина названа (адрес уже подтверждён владельцем ящика)'); }
    else { assert.equal(li.r.statusCode, 200); assert.deepEqual(li.r.json(), { status: 'ok', registration: null }); }
  }
});
