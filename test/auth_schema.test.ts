import './env.js';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { pool, q, withTx } from '../src/db.js';
import { createCarListing, upsertTelegramUser } from '../src/services/listings.js';
import { resetDb } from './helpers.js';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const roles = async (uid: number) => (await q<{ role: string }>('SELECT role FROM user_roles WHERE user_id=$1 ORDER BY role', [uid])).map((r) => r.role);
const mkUser = async (role = 'owner', name = 'u') => (await q<{ id: number }>('INSERT INTO users (role, name) VALUES ($1::user_role,$2) RETURNING id', [role, name]))[0].id;
const codeOf = async (p: Promise<unknown>) => p.then(() => null, (e) => e?.code as string);
let seq = 7_000_000;
const tgId = () => ++seq;
const link = (uid: number, provider: string, uid2: string, verified = true) =>
  q(`INSERT INTO auth_identities (user_id, provider, provider_uid, verified_at, verified_via) VALUES ($1,$2,$3,$4,$5)`,
    [uid, provider, uid2, verified ? new Date() : null, verified ? 'test' : null]);

before(async () => { await resetDb(); });
after(async () => { await pool.end(); });

test('таблицы и индексы этапа 1.1 существуют; каждый FK проиндексирован', async () => {
  const tables = (await q<{ t: string }>(`SELECT tablename t FROM pg_tables WHERE schemaname='public'`)).map((r) => r.t);
  for (const t of ['user_roles', 'auth_identities', 'auth_sessions', 'refresh_tokens', 'auth_challenges', 'telegram_auth_replay', 'auth_throttle']) assert.ok(tables.includes(t), t);
  const unindexed = await q(`SELECT c.conname FROM pg_constraint c WHERE c.contype='f' AND NOT EXISTS (
    SELECT 1 FROM pg_index i WHERE i.indrelid=c.conrelid AND (i.indkey::int2[])[0:array_length(c.conkey,1)-1]=c.conkey::int2[])`);
  assert.deepEqual(unindexed, []);
});

test('роли: новый пользователь получает только user, даже при users.role=owner по умолчанию', async () => {
  // сырой SQL старого кода: users.role по умолчанию 'owner' — права landlord это не даёт
  const raw = (await q(`INSERT INTO users (name) VALUES ('raw') RETURNING id, role`))[0];
  assert.equal(raw.role, 'owner');
  assert.deepEqual(await roles(raw.id), ['user']);
  // новый путь бота: legacy-значение 'renter', в user_roles только user
  const u = await upsertTelegramUser({ id: tgId(), username: 'newbie' });
  assert.equal(u.role, 'renter');
  assert.deepEqual(await roles(u.id), ['user']);
});

test('роли: landlord выдаётся только при создании объявления (старый бот, без изменения кода)', async () => {
  const u = await upsertTelegramUser({ id: tgId() });
  assert.deepEqual(await roles(u.id), ['user']);
  await createCarListing(u.id, { make: 'kia', model: 'rio', year: 2020, priceDay: 10000, deposit: 0 } as any);
  assert.deepEqual(await roles(u.id), ['landlord', 'user']);
});

test('роли: admin через старую колонку и через user_roles синхронизируются; понижение старой колонкой запрещено', async () => {
  const a = await mkUser('owner'); const b = await mkUser('owner');
  await q(`UPDATE users SET role='admin' WHERE id=$1`, [a]);                       // старый код (bootstrapAdmins/CLI)
  assert.deepEqual(await roles(a), ['admin', 'user']);
  await q(`INSERT INTO user_roles (user_id, role, granted_by, granted_via) VALUES ($1,'admin',$2,'api')`, [b, a]);
  assert.equal((await q('SELECT role FROM users WHERE id=$1', [b]))[0].role, 'admin', 'старый adminAuth увидит нового админа');
  assert.equal(await codeOf(q(`UPDATE users SET role='owner' WHERE id=$1`, [a])), 'XT003');
  await q(`DELETE FROM user_roles WHERE user_id=$1 AND role='admin'`, [b]);        // есть второй админ — можно
  assert.equal((await q('SELECT role FROM users WHERE id=$1', [b]))[0].role, 'owner', 'зеркало понижено');
});

test('роли: нельзя «переименовать» роль или владельца записью UPDATE', async () => {
  const u = await mkUser();
  assert.equal(await codeOf(q(`UPDATE user_roles SET role='admin' WHERE user_id=$1 AND role='user'`, [u])), 'XT004');
  assert.equal(await codeOf(q(`INSERT INTO user_roles (user_id, role) VALUES ($1,'superuser')`, [u])), '23514');
});

test('последний администратор: снятие роли и каскадное удаление пользователя блокируются в БД', async () => {
  await q(`DELETE FROM user_roles WHERE role='admin' AND user_id NOT IN (SELECT user_id FROM user_roles WHERE role='admin' ORDER BY user_id LIMIT 1)`);
  const sole = (await q<{ user_id: number }>(`SELECT user_id FROM user_roles WHERE role='admin'`));
  assert.equal(sole.length, 1);
  const id = sole[0].user_id;
  assert.equal(await codeOf(q(`DELETE FROM user_roles WHERE user_id=$1 AND role='admin'`, [id])), 'XT001');
  assert.equal(await codeOf(q(`DELETE FROM users WHERE id=$1`, [id])), 'XT001');
  assert.equal(await codeOf(q(`UPDATE users SET role='owner' WHERE id=$1`, [id])), 'XT003');
  assert.deepEqual((await roles(id)).includes('admin'), true);
});

test('последний администратор: 25 раундов, два админа одновременно снимают роль друг у друга — выживает ровно один', async () => {
  for (let i = 0; i < 25; i++) {
    await q(`DELETE FROM user_roles WHERE role='admin'`).catch(() => {}); // очистка: допустимо только если >1; поэтому ниже через TRUNCATE-подобный сброс
    await resetDb();
    const a = await mkUser('admin'); const b = await mkUser('admin');
    const rs = await Promise.all([
      codeOf(q(`DELETE FROM user_roles WHERE user_id=$1 AND role='admin'`, [a])),
      codeOf(q(`DELETE FROM user_roles WHERE user_id=$1 AND role='admin'`, [b])),
    ]);
    assert.equal(rs.filter((c) => c === null).length, 1, `раунд ${i}: ${rs}`);
    assert.equal(rs.filter((c) => c === 'XT001').length, 1);
    assert.equal((await q(`SELECT count(*)::int n FROM user_roles WHERE role='admin'`))[0].n, 1);
  }
});

test('выдача ролей: 30 параллельных выдач одной роли и параллельные разные роли — без дублей и ошибок', async () => {
  await resetDb();
  const u = await mkUser();
  const res = await Promise.allSettled(Array.from({ length: 30 }, () => q(`INSERT INTO user_roles (user_id, role) VALUES ($1,'moderator') ON CONFLICT DO NOTHING`, [u])));
  assert.ok(res.every((r) => r.status === 'fulfilled'));
  assert.equal((await q(`SELECT count(*)::int n FROM user_roles WHERE user_id=$1 AND role='moderator'`, [u]))[0].n, 1);
  const a = await mkUser('admin');
  await Promise.all([
    q(`INSERT INTO user_roles (user_id, role, granted_by) VALUES ($1,'landlord',$2) ON CONFLICT DO NOTHING`, [u, a]),
    q(`INSERT INTO user_roles (user_id, role, granted_by) VALUES ($1,'moderator',$2) ON CONFLICT DO NOTHING`, [u, a]),
    q(`INSERT INTO user_roles (user_id, role, granted_by) VALUES ($1,'admin',$2) ON CONFLICT DO NOTHING`, [u, a]),
  ]);
  assert.deepEqual(await roles(u), ['admin', 'landlord', 'moderator', 'user']);
});

test('идентификаторы: старый бот (telegram_accounts) автоматически даёт подтверждённый вход; форматы проверяются', async () => {
  const tg = tgId();
  const u = await upsertTelegramUser({ id: tg });
  const i = (await q(`SELECT provider_uid, verified_via, verified_at IS NOT NULL ok FROM auth_identities WHERE user_id=$1`, [u.id]))[0];
  assert.equal(i.provider_uid, String(tg)); assert.equal(i.verified_via, 'telegram_bot'); assert.ok(i.ok);
  const v = await mkUser();
  assert.equal(await codeOf(link(v, 'phone', '87001112233')), '23514', 'phone только E.164');
  assert.equal(await codeOf(link(v, 'telegram', 'abc')), '23514');
  assert.equal(await codeOf(link(v, 'email', 'User@Example.com')), '23514', 'email только в нижнем регистре');
  await link(v, 'phone', '+77001112233');
  assert.equal(await codeOf(link(v, 'phone', '+77001112244')), '23505', 'один способ каждого типа на аккаунт');
});

test('привязка Telegram: нет автослияния — один tg_id нельзя привязать ко второму аккаунту', async () => {
  const a = await mkUser(); const b = await mkUser(); const tg = String(tgId());
  await link(a, 'telegram', tg);
  assert.equal(await codeOf(link(b, 'telegram', tg)), '23505');
  assert.equal((await q(`SELECT user_id FROM auth_identities WHERE provider='telegram' AND provider_uid=$1`, [tg]))[0].user_id, a);
});

test('привязка Telegram: 20 раундов гонки двух аккаунтов за один tg_id — ровно один победитель', async () => {
  for (let i = 0; i < 20; i++) {
    const a = await mkUser(); const b = await mkUser(); const tg = String(tgId());
    const rs = await Promise.all([codeOf(link(a, 'telegram', tg)), codeOf(link(b, 'telegram', tg))]);
    assert.equal(rs.filter((c) => c === null).length, 1, String(rs));
    assert.equal(rs.filter((c) => c === '23505').length, 1);
    assert.equal((await q(`SELECT count(*)::int n FROM auth_identities WHERE provider_uid=$1`, [tg]))[0].n, 1);
  }
});

test('привязка: параллельные привязки РАЗНЫХ tg_id к одному аккаунту — проходит одна (один способ на тип)', async () => {
  const a = await mkUser();
  const rs = await Promise.all(Array.from({ length: 6 }, () => codeOf(link(a, 'telegram', String(tgId())))));
  assert.equal(rs.filter((c) => c === null).length, 1);
});

test('отвязка: последний подтверждённый способ входа удалить нельзя; неподтверждённый — можно', async () => {
  const u = await mkUser();
  await link(u, 'telegram', String(tgId()));
  const unverified = await link(u, 'phone', '+77005550001', false).then(() => true);
  assert.ok(unverified);
  assert.equal(await codeOf(q(`DELETE FROM auth_identities WHERE user_id=$1 AND provider='telegram'`, [u])), 'XT002');
  await q(`DELETE FROM auth_identities WHERE user_id=$1 AND provider='phone'`, [u]);   // неподтверждённый — ок
  await link(u, 'phone', '+77005550002', true);
  await q(`DELETE FROM auth_identities WHERE user_id=$1 AND provider='telegram'`, [u]); // есть второй подтверждённый — ок
  assert.equal(await codeOf(q(`DELETE FROM auth_identities WHERE user_id=$1 AND provider='phone'`, [u])), 'XT002');
});

test('отвязка: 25 раундов — два последних способа удаляются одновременно, один обязательно остаётся', async () => {
  for (let i = 0; i < 25; i++) {
    const u = await mkUser();
    await link(u, 'telegram', String(tgId())); await link(u, 'phone', `+7700${String(1000000 + i)}`);
    const rs = await Promise.all([
      codeOf(q(`DELETE FROM auth_identities WHERE user_id=$1 AND provider='telegram'`, [u])),
      codeOf(q(`DELETE FROM auth_identities WHERE user_id=$1 AND provider='phone'`, [u])),
    ]);
    assert.equal(rs.filter((c) => c === null).length, 1, `раунд ${i}: ${rs}`);
    assert.equal((await q(`SELECT count(*)::int n FROM auth_identities WHERE user_id=$1 AND verified_at IS NOT NULL`, [u]))[0].n, 1);
  }
});

test('идентификатор неизменяем: нельзя перепривязать UPDATE-ом и снять подтверждение; удаление пользователя каскадом проходит', async () => {
  const a = await mkUser(); const b = await mkUser(); const tg = String(tgId());
  await link(a, 'telegram', tg);
  assert.equal(await codeOf(q(`UPDATE auth_identities SET user_id=$1 WHERE provider_uid=$2`, [b, tg])), 'XT005');
  assert.equal(await codeOf(q(`UPDATE auth_identities SET verified_at=NULL, verified_via=NULL WHERE provider_uid=$1`, [tg])), 'XT005');
  await q(`UPDATE auth_identities SET last_used_at=now() WHERE provider_uid=$1`, [tg]);
  await q('DELETE FROM users WHERE id=$1', [a]);   // последний подтверждённый способ уходит вместе с аккаунтом
  assert.equal((await q(`SELECT count(*)::int n FROM auth_identities WHERE provider_uid=$1`, [tg]))[0].n, 0);
});

test('сессии: блокировка пользователя в БД немедленно отзывает все его сессии; ограничения схемы', async () => {
  const u = await mkUser();
  const mk = () => q<{ id: string }>(`INSERT INTO auth_sessions (user_id, auth_method, refresh_salt, expires_at) VALUES ($1,'telegram_bot',$2, now()+interval '90 days') RETURNING id`, [u, randomBytes(32)]);
  const [s1, s2] = [(await mk())[0].id, (await mk())[0].id];
  await q('UPDATE users SET is_blocked=true WHERE id=$1', [u]);
  const rows = await q(`SELECT revoked_at IS NOT NULL r, revoke_reason FROM auth_sessions WHERE id = ANY($1)`, [[s1, s2]]);
  assert.ok(rows.every((r: any) => r.r && r.revoke_reason === 'user_blocked'));
  assert.equal(await codeOf(q(`INSERT INTO auth_sessions (user_id, auth_method, refresh_salt, expires_at) VALUES ($1,'telegram_bot',$2, now()-interval '1 day')`, [u, randomBytes(32)])), '23514');
  assert.equal(await codeOf(q(`INSERT INTO auth_sessions (user_id, auth_method, refresh_salt, expires_at) VALUES ($1,'telegram_bot',$2, now()+interval '1 day')`, [u, randomBytes(8)])), '23514');
  assert.equal(await codeOf(q(`INSERT INTO auth_sessions (user_id, auth_method, refresh_salt, expires_at, revoked_at) VALUES ($1,'telegram_bot',$2, now()+interval '1 day', now())`, [u, randomBytes(32)])), '23514');
});

test('refresh-токены: уникальны хэш и пара (сессия, поколение); одно поколение нельзя выдать дважды параллельно', async () => {
  const u = await mkUser();
  const sid = (await q<{ id: string }>(`INSERT INTO auth_sessions (user_id, auth_method, refresh_salt, expires_at) VALUES ($1,'telegram_bot',$2, now()+interval '90 days') RETURNING id`, [u, randomBytes(32)]))[0].id;
  const ins = (gen: number, h: string) => q(`INSERT INTO refresh_tokens (session_id, generation, token_hash, expires_at) VALUES ($1,$2,$3, now()+interval '30 days')`, [sid, gen, h]);
  await ins(0, sha('a'));
  assert.equal(await codeOf(ins(0, sha('b'))), '23505', 'то же поколение другим токеном');
  assert.equal(await codeOf(ins(1, sha('a'))), '23505', 'тот же хэш');
  const rs = await Promise.all(Array.from({ length: 10 }, (_, i) => codeOf(ins(1, sha('p' + i)))));
  assert.equal(rs.filter((c) => c === null).length, 1, 'параллельная ротация создаёт ровно один следующий токен');
  assert.equal(await codeOf(q(`UPDATE refresh_tokens SET used_at=now() WHERE session_id=$1 AND generation=0`, [sid])), '23514', 'used_at без request_id запрещён');
  await q(`UPDATE refresh_tokens SET used_at=now(), rotation_request_id=$2 WHERE session_id=$1 AND generation=0`, [sid, randomUUID()]);
});

test('вызовы входа: ограничения схемы, одноразовость, повтор Telegram payload, счётчики', async () => {
  const u = await mkUser();
  const mk = (extra = '', args: unknown[] = []) => q(`INSERT INTO auth_challenges (purpose, start_token_hash, poll_secret_hash, match_number, expires_at ${extra.split('|')[0]}) VALUES ($1,$2,$3,42, now()+interval '5 minutes' ${extra.split('|')[1] ?? ''})`, args);
  assert.equal(await codeOf(mk('', ['link', sha('s1'), sha('p1')])), '23514', 'link без пользователя');
  await mk(', link_user_id|, $4', ['link', sha('s2'), sha('p2'), u]);
  assert.equal(await codeOf(mk(', link_user_id|, $4', ['login', sha('s3'), sha('p3'), u])), '23514', 'login с link_user_id');
  assert.equal(await codeOf(mk('', ['login', sha('s2'), sha('p4')])), '23505', 'start-токен уникален');
  await mk('', ['login', sha('s5'), sha('p5')]);
  assert.equal(await codeOf(q(`UPDATE auth_challenges SET status='confirmed' WHERE start_token_hash=$1`, [sha('s5')])), '23514', 'confirmed без tg_id');
  assert.equal(await codeOf(q(`UPDATE auth_challenges SET status='consumed', tg_id=5, confirmed_at=now() WHERE start_token_hash=$1`, [sha('s5')])), '23514', 'consumed без consumed_at');
  // одноразовое потребление: из 10 параллельных UPDATE ... WHERE status='confirmed' успешен ровно один
  await q(`UPDATE auth_challenges SET status='confirmed', tg_id=5, confirmed_at=now() WHERE start_token_hash=$1`, [sha('s5')]);
  const wins = await Promise.all(Array.from({ length: 10 }, () => q(`UPDATE auth_challenges SET status='consumed', consumed_at=now() WHERE start_token_hash=$1 AND status='confirmed' RETURNING id`, [sha('s5')])));
  assert.equal(wins.filter((r) => r.length === 1).length, 1);
  const payload = sha('widget-payload');
  const useP = () => q(`INSERT INTO telegram_auth_replay (payload_hash, tg_id, kind) VALUES ($1,1,'widget')`, [payload]);
  await useP();
  assert.equal(await codeOf(useP()), '23505', 'повтор payload');
  const bump = () => q(`INSERT INTO auth_throttle (key, window_start, count) VALUES ('ip:1', date_trunc('minute', now()), 1) ON CONFLICT (key, window_start) DO UPDATE SET count = auth_throttle.count + 1 RETURNING count`);
  await Promise.all(Array.from({ length: 20 }, bump));
  assert.equal((await q(`SELECT count FROM auth_throttle WHERE key='ip:1'`))[0].count, 20, 'счётчик без потерь при параллельных запросах');
});

test('транзакционность: откат при ошибке не оставляет роль/идентификатор', async () => {
  const u = await mkUser();
  await withTx(async (tx) => {
    await tx.query(`INSERT INTO user_roles (user_id, role) VALUES ($1,'moderator')`, [u]);
    throw new Error('rollback');
  }).catch(() => {});
  assert.ok(!(await roles(u)).includes('moderator'));
});

// ---- детерминированные гонки: транзакция A удерживается открытой, пока B пытается сделать конфликтующее действие ----
async function heldRace(a: string, aArgs: unknown[], b: string, bArgs: unknown[]) {
  const ca = await pool.connect(); const cb = await pool.connect();
  try {
    await ca.query('BEGIN'); await cb.query('BEGIN');
    await ca.query(a, aArgs);                                     // A сделал своё, но ещё не закоммитил
    let bDone = false;
    const bp = cb.query(b, bArgs).then(() => null, (e) => e?.code as string).finally(() => { bDone = true; });
    await new Promise((r) => setTimeout(r, 300));                 // B либо ждёт блокировку, либо уже прошёл мимо проверки
    const bFinishedBeforeCommit = bDone;
    await ca.query('COMMIT');
    const bCode = await bp;
    await cb.query(bCode ? 'ROLLBACK' : 'COMMIT');
    return { bCode, bFinishedBeforeCommit };
  } finally { ca.release(); cb.release(); }
}

test('гонка (детерминированно): последний админ — второй снимающий ждёт первого и получает отказ', async () => {
  await resetDb();
  const a = await mkUser('admin'); const b = await mkUser('admin');
  const r = await heldRace(`DELETE FROM user_roles WHERE user_id=$1 AND role='admin'`, [a], `DELETE FROM user_roles WHERE user_id=$1 AND role='admin'`, [b]);
  assert.equal(r.bFinishedBeforeCommit, false, 'второй обязан ждать блокировку первого');
  assert.equal(r.bCode, 'XT001');
  assert.equal((await q(`SELECT count(*)::int n FROM user_roles WHERE role='admin'`))[0].n, 1);
});

test('гонка (детерминированно): последний способ входа — вторая отвязка ждёт первую и получает отказ', async () => {
  const u = await mkUser();
  await link(u, 'telegram', String(tgId())); await link(u, 'phone', '+77009990001');
  const r = await heldRace(`DELETE FROM auth_identities WHERE user_id=$1 AND provider='telegram'`, [u], `DELETE FROM auth_identities WHERE user_id=$1 AND provider='phone'`, [u]);
  assert.equal(r.bFinishedBeforeCommit, false);
  assert.equal(r.bCode, 'XT002');
  assert.equal((await q(`SELECT count(*)::int n FROM auth_identities WHERE user_id=$1`, [u]))[0].n, 1);
});

test('гонка (детерминированно): привязка одного Telegram к двум аккаунтам — второй ждёт и получает 23505', async () => {
  const a = await mkUser(); const b = await mkUser(); const tg = String(tgId());
  const ins = `INSERT INTO auth_identities (user_id, provider, provider_uid, verified_at, verified_via) VALUES ($1,'telegram',$2,now(),'t')`;
  const ca = await pool.connect(); const cb = await pool.connect();
  try {
    await ca.query('BEGIN'); await cb.query('BEGIN');
    await ca.query(ins, [a, tg]);
    let done = false;
    const bp = cb.query(ins, [b, tg]).then(() => null, (e) => e.code as string).finally(() => { done = true; });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(done, false, 'второй должен ждать решения первого');
    await ca.query('COMMIT');
    assert.equal(await bp, '23505');
    await cb.query('ROLLBACK');
  } finally { ca.release(); cb.release(); }
  assert.equal((await q(`SELECT user_id FROM auth_identities WHERE provider_uid=$1`, [tg]))[0].user_id, a);
});

test('гонка (детерминированно): снятие admin при незакоммиченной выдаче другому — безопасный отказ, администратор не пропадает', async () => {
  await resetDb();
  const a = await mkUser('admin'); const c = await mkUser();
  // A выдаёт admin пользователю c, но не коммитит; для B этого админа ещё нет -> a остаётся последним и защищён
  const r = await heldRace(`INSERT INTO user_roles (user_id, role) VALUES ($1,'admin')`, [c], `DELETE FROM user_roles WHERE user_id=$1 AND role='admin'`, [a]);
  assert.equal(r.bCode, 'XT001');
  assert.deepEqual((await q<{ user_id: number }>(`SELECT user_id FROM user_roles WHERE role='admin' ORDER BY user_id`)).map((x) => x.user_id), [a, c]);
  // после коммита выдачи снятие у a уже допустимо
  await q(`DELETE FROM user_roles WHERE user_id=$1 AND role='admin'`, [a]);
  assert.deepEqual((await q<{ user_id: number }>(`SELECT user_id FROM user_roles WHERE role='admin'`)).map((x) => x.user_id), [c]);
});
