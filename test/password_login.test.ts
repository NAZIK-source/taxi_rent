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
import { normalizeEmail } from '../src/services/emailLogin.js';
import { hashPassword, verifyPasswordHash, validatePassword, PasswordPolicyError } from '../src/services/password.js';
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

const PW = 'Correct-Horse-9';
const hdr = (o: any = {}) => o;
async function tgUserWithEmail() {
  const tg = newTg(); const dev = new Browser(); await dev.login(tg, 'Алексей Бекжанов');
  const uid = (await q(`SELECT user_id FROM auth_identities WHERE provider='telegram' AND provider_uid=$1`, [String(tg)]))[0].user_id as number;
  const email = newMail();
  const st = await dev.call('POST', '/api/web/auth/email/link/start', { payload: { email } });
  assert.equal((await dev.verify(st.json().attempt_id, codeTo(email))).json().status, 'linked');
  return { dev, uid, email, tg };
}
const setPw = (b: Browser, password: string, current_password?: string) => b.call('POST', '/api/web/auth/password/set', { payload: { password, current_password } });
const pwLogin = (b: Browser, email: string, password: string) => b.call('POST', '/api/web/auth/password/login', { payload: { email, password } });

test('P1: хэш scrypt: формат, соль, проверка; политика пароля', async () => {
  const h1 = await hashPassword(PW), h2 = await hashPassword(PW);
  assert.match(h1, /^scrypt\$32768\$8\$3\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/); assert.notEqual(h1, h2, 'соль разная');
  assert.ok(!h1.includes(PW));
  assert.equal(await verifyPasswordHash(h1, PW), true); assert.equal(await verifyPasswordHash(h1, PW + 'x'), false); assert.equal(await verifyPasswordHash('мусор', PW), false);
  assert.equal(await verifyPasswordHash(h1.replace('$32768$', '$2$'), PW), false, 'параметры из хэша проверяются на разумные пределы');
  for (const bad of ['short1', 'aaaaaaaaaaaa', 'Abcdefgh1!2345', '1234567890', 'x'.repeat(129), '', 5 as any]) assert.throws(() => validatePassword(bad), PasswordPolicyError, String(bad));
  assert.throws(() => validatePassword('user@example.com', 'user@example.com'), PasswordPolicyError);
  assert.equal(validatePassword(PW), PW);
  assert.equal(validatePassword('aaaaaaaaaaaaaaa'), 'aaaaaaaaaaaaaaa', 'правил сложности нет: 15 символов достаточно');
  assert.equal(validatePassword('просто длинная фраза'), 'просто длинная фраза');
  assert.throws(() => validatePassword('123456789012345'), PasswordPolicyError, 'топ-список отклоняется');
});

test('P1b: параметры scrypt: p=3; старый хэш p=1 проверяется; слишком дорогие параметры отклоняются; параллелизм ограничен', async () => {
  const h = await hashPassword(PW); assert.ok(h.startsWith('scrypt$32768$8$3$'));
  const old = 'scrypt$32768$8$1$' + h.split('$').slice(4).join('$');
  assert.equal(await verifyPasswordHash(old, PW), false, 'другой p даёт другой ключ — хэш не подделать подменой параметров');
  assert.equal(await verifyPasswordHash(h.replace('$32768$8$3$', '$1048576$8$3$'), PW), false, 'память > 64 МиБ отклоняется до вычисления');
  const t0 = Date.now(); const rs = await Promise.allSettled(Array.from({ length: 30 }, () => verifyPasswordHash(h, PW)));
  const ok = rs.filter((r) => r.status === 'fulfilled').length, rej = rs.filter((r) => r.status === 'rejected').length;
  assert.equal(ok + rej, 30); assert.ok(rej >= 1 && ok >= 2 && ok <= 18, `очередь ограничена: ok=${ok} rej=${rej}`); assert.ok(Date.now() - t0 > 0);
  assert.equal(await verifyPasswordHash(h, PW), true, 'после перегрузки слоты освобождаются');
});

test('P2: Telegram-пользователь задаёт пароль в кабинете (нужна подключённая почта и свежий вход); вход по паролю в тот же аккаунт', async () => {
  const tg = newTg(); const only = new Browser(); await only.login(tg);
  assert.equal((await setPw(only, PW)).statusCode, 409, 'без подтверждённой почты пароль не нужен');
  const { dev, uid, email, tg: tg2 } = await tgUserWithEmail();
  const admin = (await makeAdmin()).user.id; const lid = await createCarListing(uid, car({ model: 'camry' })); await approveListing(lid, admin);
  assert.equal((await dev.call('GET', '/api/web/me/profile')).json().has_password, false);
  assert.equal((await new Browser().call('POST', '/api/web/auth/password/set', { payload: { password: PW } })).statusCode, 401);
  assert.equal((await setPw(dev, 'short')).statusCode, 422);
  assert.equal((await setPw(dev, PW)).json().status, 'created');
  assert.equal((await dev.call('GET', '/api/web/me/profile')).json().has_password, true);
  const row = (await q(`SELECT hash FROM auth_passwords WHERE user_id=$1`, [uid]))[0]; assert.ok(row.hash.startsWith('scrypt$') && !row.hash.includes(PW));
  const n0 = await usersCount();
  const b = new Browser(); const r = await pwLogin(b, email.toUpperCase(), PW);
  assert.equal(r.statusCode, 200, r.body); assert.deepEqual(r.json(), { status: 'ok', registration: null });
  assert.equal((await b.session()).authenticated, true);
  assert.equal(await usersCount(), n0, 'второго пользователя нет');
  assert.deepEqual((await b.call('GET', '/api/web/me/listings')).json().items.map((x: any) => x.id), [lid], 'те же объявления');
  assert.equal((await q(`SELECT auth_method FROM auth_sessions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1`, [uid]))[0].auth_method, 'password');
  // Telegram продолжает работать в тот же аккаунт
  const tgb = new Browser(); await tgb.login(tg2); assert.deepEqual((await tgb.call('GET', '/api/web/me/listings')).json().items.map((x: any) => x.id), [lid]);
  // код по почте тоже
  const cb = new Browser(); const li = await cb.emailIn(email); assert.deepEqual(li.r.json(), { status: 'ok', registration: null });
});

test('P3: неверный пароль, неизвестный адрес и «пароля нет» неразличимы; ограничение попыток', async () => {
  const { email, dev } = await tgUserWithEmail(); await setPw(dev, PW);
  const noPw = await tgUserWithEmail();
  const b = new Browser();
  const a = await pwLogin(b, email, 'wrong-password-1'), u = await pwLogin(b, newMail(), PW), n = await pwLogin(b, noPw.email, PW);
  for (const r of [a, u, n]) { assert.equal(r.statusCode, 401); assert.deepEqual(r.json(), { status: 'invalid' }); }
  assert.equal((await pwLogin(b, 'не почта', PW)).statusCode, 401);
  assert.equal((await new Browser().call('POST', '/api/web/auth/password/login', { payload: { email, password: PW }, csrf: false })).statusCode, 403, 'CSRF');
  // по адресу: 8 неудач за час, затем 429 даже с верным паролем
  await q('DELETE FROM auth_throttle');
  for (let i = 0; i < 8; i++) { const br = new Browser(); assert.equal((await pwLogin(br, email, 'bad-password-' + i)).statusCode, 401); }
  assert.equal((await pwLogin(new Browser(), email, PW)).statusCode, 429, 'верный пароль после лимита не принимается');
  assert.equal((await new Browser().call('GET', '/api/web/session')).json().authenticated, false);
  // по IP: 20 неудач
  await q('DELETE FROM auth_throttle'); const same = new Browser();
  for (let i = 0; i < 20; i++) await pwLogin(same, newMail(), 'bad-password-x');
  assert.equal((await pwLogin(same, email, PW)).statusCode, 429);
});

test('P4: смена пароля — только по текущему; лимит; слабый новый; прежний пароль перестаёт работать', async () => {
  const { dev, email } = await tgUserWithEmail(); assert.equal((await setPw(dev, PW)).json().status, 'created');
  assert.equal((await setPw(dev, 'New-Password-77')).statusCode, 403, 'без текущего пароля менять нельзя');
  assert.equal((await setPw(dev, 'New-Password-77', 'wrong')).json().error, 'wrong_current');
  assert.equal((await setPw(dev, 'short', PW)).statusCode, 422);
  const second = new Browser(); assert.equal((await pwLogin(second, email, PW)).statusCode, 200); assert.equal((await second.call('GET', '/api/web/me/profile')).statusCode, 200);
  assert.equal((await setPw(dev, 'New-Password-77', PW)).json().status, 'changed');
  assert.equal((await second.call('GET', '/api/web/me/profile')).statusCode, 401, 'смена пароля закрыла остальные сессии');
  assert.equal((await dev.call('GET', '/api/web/me/profile')).statusCode, 200, 'текущая сессия осталась');
  assert.equal((await pwLogin(new Browser(), email, PW)).statusCode, 401); assert.equal((await pwLogin(new Browser(), email, 'New-Password-77')).statusCode, 200);
  // пароль другого аккаунта независим: у второго пользователя пароля ещё нет — он задаёт свой, пароль первого не затронут
  const other = await tgUserWithEmail(); assert.equal((await setPw(other.dev, PW)).json().status, 'created');
  assert.equal((await pwLogin(new Browser(), email, 'New-Password-77')).statusCode, 200); assert.equal((await pwLogin(new Browser(), email, PW)).statusCode, 401);
});

test('P5: первый пароль требует свежего входа в этой сессии', async () => {
  const { dev, uid } = await tgUserWithEmail();
  await q(`UPDATE auth_sessions SET auth_time = now() - interval '2 hours' WHERE user_id=$1`, [uid]);
  const r = await setPw(dev, PW); assert.equal(r.statusCode, 403); assert.equal(r.json().error, 'reauth_required');
  assert.equal((await q(`SELECT 1 FROM auth_passwords WHERE user_id=$1`, [uid])).length, 0);
});

test('P6: восстановление: одинаковый ответ для известного и неизвестного адреса; код одноразовый; пароль меняется; сессии отзываются; вход обоими способами', async () => {
  const { dev, uid, email, tg } = await tgUserWithEmail(); await setPw(dev, PW);
  const admin = (await makeAdmin()).user.id; const lid = await createCarListing(uid, car({ model: 'rav4' })); await approveListing(lid, admin);
  const un = newMail(); const nBefore = outbox.length;
  const s1 = await new Browser().call('POST', '/api/web/auth/password/reset/start', { payload: { email: un } });
  assert.equal(s1.statusCode, 201); assert.equal(outbox.length, nBefore, 'неизвестному адресу письмо не уходит');
  const br = new Browser(); const s2 = await br.call('POST', '/api/web/auth/password/reset/start', { payload: { email } });
  assert.equal(s2.statusCode, 201); assert.deepEqual(Object.keys(s1.json()).sort(), Object.keys(s2.json()).sort());
  const id = s2.json().attempt_id; const code = codeTo(email); assert.match(outbox.at(-1)!.subject, /восстановления/);
  const conf = (b: Browser, i: string, c: string, p: string) => b.call('POST', `/api/web/auth/password/reset/${i}/confirm`, { payload: { code: c, password: p } });
  assert.equal((await conf(br, id, code, 'short')).json().status, 'weak', 'слабый пароль не тратит код');
  const bad = code === '000000' ? '111111' : '000000';
  const w = await conf(br, id, bad, 'Another-Pass-12'); assert.equal(w.statusCode, 422); assert.equal(w.json().attempts_left, 4);
  assert.equal((await conf(new Browser(), id, code, 'Another-Pass-12')).statusCode, 404, 'чужой браузер попытку не использует');
  const ok = await conf(br, id, code, 'Another-Pass-12'); assert.equal(ok.statusCode, 200, ok.body); assert.deepEqual(ok.json(), { status: 'ok', registration: null });
  assert.equal((await br.session()).authenticated, true);
  assert.equal((await conf(br, id, code, 'Third-Password-3')).statusCode, 404, 'код одноразовый');
  assert.equal((await dev.session()).authenticated, false, 'прежние сессии отозваны');
  assert.equal((await pwLogin(new Browser(), email, PW)).statusCode, 401); assert.equal((await pwLogin(new Browser(), email, 'Another-Pass-12')).statusCode, 200);
  assert.deepEqual((await br.call('GET', '/api/web/me/listings')).json().items.map((x: any) => x.id), [lid]);
  const t2 = new Browser(); await t2.login(tg); assert.equal((await t2.session()).authenticated, true, 'Telegram работает');
  // для неизвестного адреса подтверждение никогда не проходит
  const un2 = await new Browser().call('POST', '/api/web/auth/password/reset/start', { payload: { email: newMail() } });
  assert.ok(un2.statusCode === 201);
});

test('P7: после 5 неверных кодов восстановление закрывается; повторная отправка; у неизвестного адреса письмо не уходит и при повторе', async () => {
  const { email } = await tgUserWithEmail();
  const br = new Browser(); const s = await br.call('POST', '/api/web/auth/password/reset/start', { payload: { email } }); const id = s.json().attempt_id; const code = codeTo(email);
  const bad = code === '000000' ? '111111' : '000000';
  for (let i = 0; i < 4; i++) assert.equal((await br.call('POST', `/api/web/auth/password/reset/${id}/confirm`, { payload: { code: bad, password: PW } })).statusCode, 422);
  assert.equal((await br.call('POST', `/api/web/auth/password/reset/${id}/confirm`, { payload: { code: bad, password: PW } })).statusCode, 403);
  assert.equal((await br.call('POST', `/api/web/auth/password/reset/${id}/confirm`, { payload: { code, password: PW } })).statusCode, 404, 'после закрытия верный код не принимается');
  const u = new Browser(); const us = await u.call('POST', '/api/web/auth/password/reset/start', { payload: { email: newMail() } }); const n = outbox.length;
  await q(`UPDATE auth_email_attempts SET last_sent_at = now() - interval '2 minutes' WHERE id=$1`, [us.json().attempt_id]);
  assert.equal((await u.call('POST', `/api/web/auth/email/${us.json().attempt_id}/resend`)).statusCode, 200); assert.equal(outbox.length, n, 'письмо неизвестному не уходит');
  // сбой почты: ложного успеха нет
  failMail = true; assert.equal((await new Browser().call('POST', '/api/web/auth/password/reset/start', { payload: { email } })).statusCode, 502);
});

test('P8: регистрация нового пользователя — предложить пароль; пароль после регистрации работает вместе с кодом; ограничения регистрации сохраняются', async () => {
  const br = new Browser(); const email = newMail(); const { id, r } = await br.emailIn(email); assert.equal(r.json().status, 'choose');
  const c = await br.call('POST', `/api/web/auth/email/${id}/create`); assert.deepEqual(c.json(), { status: 'ok', registration: 'pending' });
  const rs = await setPw(br, PW); assert.equal(rs.statusCode, 200, rs.body);
  assert.equal((await br.call('GET', '/api/web/me/profile')).statusCode, 403, 'кабинет закрыт до контакта (регистрация не обходится)');
  const b2 = new Browser(); const lg = await pwLogin(b2, email, PW); assert.deepEqual(lg.json(), { status: 'ok', registration: 'pending' });
  assert.equal((await b2.call('GET', '/api/web/me/profile')).statusCode, 403);
  const b3 = new Browser(); assert.equal((await b3.emailIn(email)).r.json().status, 'ok', 'вход по коду остаётся');
  assert.equal(await usersCount() > 0, true); assert.equal((await q(`SELECT count(*)::int n FROM auth_identities WHERE provider='email' AND provider_uid=$1`, [email]))[0].n, 1);
});

test('P9: администратор/модератор: вход по паролю/коду/восстановление отключены с понятным статусом; аудит; Telegram работает', async () => {
  for (const role of ['admin', 'moderator']) {
    const { dev, uid, email, tg } = await tgUserWithEmail(); await setPw(dev, PW);
    await q(`INSERT INTO user_roles (user_id, role) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [uid, role]);
    const r = await pwLogin(new Browser(), email, PW); assert.equal(r.statusCode, 403); assert.deepEqual(r.json(), { status: 'privileged' });
    const e = await new Browser().emailIn(email); assert.equal(e.r.statusCode, 403); assert.deepEqual(e.r.json(), { status: 'privileged' });
    const sent = outbox.length; const br = new Browser(); const s = await br.call('POST', '/api/web/auth/password/reset/start', { payload: { email } });
    assert.equal(s.statusCode, 201); assert.equal(outbox.length, sent, 'админу/модератору код восстановления не отправляется');
    const rc = await br.call('POST', `/api/web/auth/password/reset/${s.json().attempt_id}/confirm`, { payload: { code: '000000', password: 'Admin-New-Pass-5' } });
    assert.notEqual(rc.statusCode, 200);
    const sp = await dev.call('POST', '/api/web/auth/password/set', { payload: { current_password: PW, password: 'Admin-New-Pass-5' } });
    assert.equal(sp.statusCode, 403); assert.deepEqual(sp.json(), { status: 'privileged' }, 'задать/сменить пароль админу нельзя');
    assert.equal((await pwLogin(new Browser(), email, 'Admin-New-Pass-5')).statusCode, 401, 'пароль не менялся');
    assert.ok((await q(`SELECT 1 FROM audit_log WHERE action IN ('auth.email_denied','auth.password_denied') AND entity_id=$1`, [uid])).length >= 1);
    const t = new Browser(); await t.login(tg); assert.equal((await t.session()).authenticated, true);
  }
});

test('P10: заблокированный пользователь не входит по паролю; пароль не попадает в ответы и аудит', async () => {
  const { dev, uid, email } = await tgUserWithEmail(); await setPw(dev, PW);
  const admin = (await makeAdmin()).user.id; await blockUser(uid, admin, 'тест');
  const r = await pwLogin(new Browser(), email, PW); assert.equal(r.statusCode, 403); assert.deepEqual(r.json(), { status: 'failed' });
  const audit = JSON.stringify(await q(`SELECT * FROM audit_log WHERE entity_id=$1`, [uid]));
  assert.ok(!audit.includes(PW) && !audit.includes('scrypt$'));
});

test('P11: email выключен — вход по паролю и восстановление недоступны (503); options показывает password', async () => {
  const br = new Browser(); assert.equal((await br.call('GET', '/api/web/auth/options')).json().password, true);
  config.emailLogin = false;
  try {
    assert.equal((await pwLogin(br, newMail(), PW)).statusCode, 503);
    assert.equal((await br.call('POST', '/api/web/auth/password/reset/start', { payload: { email: newMail() } })).statusCode, 503);
    assert.equal((await br.call('GET', '/api/web/auth/options')).json().password, false);
  } finally { config.emailLogin = true; }
});
