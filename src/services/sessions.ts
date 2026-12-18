import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { config } from '../config.js';
import { pool, withTx, type Tx } from '../db.js';
import { writeAudit } from './audit.js';
import { authNow } from './clock.js';
import { ACCESS_TTL_SEC, signAccessToken } from './jwt.js';

/**
 * Серверные сессии и ротация refresh-токенов.
 *
 * Refresh-токен поколения N = "rt_" + base64url(HMAC-SHA256(AUTH_REFRESH_KEY, salt_сессии ‖ N)): 256 бит, непредсказуем без ключа.
 * В БД хранится только SHA-256 токена. Токен не хранится, а выводится заново — поэтому повтор потерянного ответа при ротации
 * (тот же токен + тот же request_id) возвращает ТОТ ЖЕ следующий токен, ничего нового не выдавая.
 *
 * Все операции над одной сессией сериализуются блокировкой её строки (FOR UPDATE).
 * Абсолютный срок (expires_at) задаётся при создании и никогда не меняется; refresh-токен не может жить дольше него.
 */
export const REFRESH_IDLE_MS = 30 * 24 * 3600_000;
export const SESSION_ABSOLUTE_MS = 90 * 24 * 3600_000;
/** Окно, в течение которого повтор той же ротации (тот же токен и request_id) отдаёт тот же результат — на случай потери ответа. */
export const ROTATION_RETRY_WINDOW_MS = 5 * 60_000;

export const sha256hex = (s: string) => createHash('sha256').update(s).digest('hex');
const REFRESH_RE = /^rt_[A-Za-z0-9_-]{43}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function deriveRefresh(salt: Buffer, generation: number): string {
  const g = Buffer.alloc(4); g.writeUInt32BE(generation);
  return 'rt_' + createHmac('sha256', config.authRefreshKey).update(Buffer.concat([salt, g])).digest('base64url');
}
const ipHash = (ip?: string) => (ip ? createHmac('sha256', config.authRefreshKey).update('ip:' + ip).digest('hex').slice(0, 32) : null);

export type AuthMethod = 'telegram_bot' | 'telegram_widget' | 'telegram_miniapp' | 'email_code' | 'password';
export type SessionTokens = { sessionId: string; accessToken: string; accessExpiresIn: number; refreshToken: string; refreshExpiresAt: Date; sessionExpiresAt: Date };
type Db = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };

async function tokensFor(userId: number, sessionId: string, refreshToken: string, refreshExpiresAt: Date, sessionExpiresAt: Date): Promise<SessionTokens> {
  const a = await signAccessToken(userId, sessionId);
  return { sessionId, accessToken: a.token, accessExpiresIn: a.expiresIn, refreshToken, refreshExpiresAt, sessionExpiresAt };
}

/** Создаёт сессию и первое поколение refresh-токена. Вызывается ПОСЛЕ успешной проверки способа входа (этап 1.4). Заблокированному — отказ. */
export async function createSession(
  userId: number, input: { method: AuthMethod; deviceLabel?: string; ip?: string; userAgent?: string }, tx?: Tx,
): Promise<SessionTokens> {
  const run = async (t: Db) => {
    const u = (await t.query('SELECT is_blocked FROM users WHERE id=$1 FOR SHARE', [userId])).rows[0];
    if (!u || u.is_blocked) throw new SessionDeniedError();
    const now = authNow();
    const absolute = new Date(now.getTime() + SESSION_ABSOLUTE_MS);
    const salt = randomBytes(32);
    const id = randomUUID();
    await t.query(
      `INSERT INTO auth_sessions (id, user_id, auth_method, refresh_salt, generation, created_at, auth_time, last_used_at, expires_at, device_label, ip_hash, user_agent)
       VALUES ($1,$2,$3,$4,0,$5,$5,$5,$6,$7,$8,$9)`,
      [id, userId, input.method, salt, now, absolute, input.deviceLabel?.slice(0, 80) ?? null, ipHash(input.ip), input.userAgent?.slice(0, 200) ?? null]);
    const token = deriveRefresh(salt, 0);
    const exp = new Date(Math.min(now.getTime() + REFRESH_IDLE_MS, absolute.getTime()));
    await t.query('INSERT INTO refresh_tokens (session_id, generation, token_hash, issued_at, expires_at) VALUES ($1,0,$2,$3,$4)', [id, sha256hex(token), now, exp]);
    await writeAudit(t, userId, 'session.create', 'session', null, { session_id: id, method: input.method });
    return tokensFor(userId, id, token, exp, absolute);
  };
  return tx ? run(tx) : withTx(run);
}
export class SessionDeniedError extends Error { constructor() { super('Вход недоступен'); this.name = 'SessionDeniedError'; } }

export type RefreshResult =
  | { ok: true; tokens: SessionTokens; replayed: boolean }
  | { ok: false; reason: 'invalid' | 'reuse' };

/**
 * Обновление сессии. Любая неудача для клиента одинакова («invalid_token»): причина (reuse/expired/revoked) наружу не отдаётся.
 *  - токен текущего поколения → ротация: старый помечается использованным с request_id, выдаётся поколение N+1;
 *  - тот же токен + тот же request_id в окне повтора, а клиент ещё не ушёл дальше → тот же N+1 (идемпотентно);
 *  - использованный токен с другим request_id / вне окна / после ухода на следующее поколение → сессия отзывается (refresh_reuse).
 */
export async function refreshSession(refreshToken: string, requestId: string): Promise<RefreshResult> {
  if (typeof refreshToken !== 'string' || !REFRESH_RE.test(refreshToken) || typeof requestId !== 'string' || !UUID_RE.test(requestId)) return { ok: false, reason: 'invalid' };
  const hash = sha256hex(refreshToken);
  const rid = requestId.toLowerCase();

  const out = await withTx(async (tx): Promise<{ r: RefreshResult; userId?: number; sessionId?: string }> => {
    const pre = (await tx.query('SELECT session_id FROM refresh_tokens WHERE token_hash=$1', [hash])).rows[0];
    if (!pre) return { r: { ok: false, reason: 'invalid' } };
    // Блокировка сессии сериализует параллельные запросы; строка токена читается уже ПОСЛЕ неё.
    const s = (await tx.query('SELECT * FROM auth_sessions WHERE id=$1 FOR UPDATE', [pre.session_id])).rows[0];
    const t = (await tx.query('SELECT * FROM refresh_tokens WHERE token_hash=$1', [hash])).rows[0];
    if (!s || !t) return { r: { ok: false, reason: 'invalid' } };
    const now = authNow();
    const fail = { r: { ok: false, reason: 'invalid' } as RefreshResult, userId: s.user_id, sessionId: s.id };
    if (s.revoked_at) return fail;
    if (now >= s.expires_at) return fail;                                           // абсолютный срок
    if (now.getTime() - new Date(s.last_used_at).getTime() >= REFRESH_IDLE_MS || now >= t.expires_at) return fail;   // 30 дней бездействия
    const u = (await tx.query('SELECT is_blocked FROM users WHERE id=$1', [s.user_id])).rows[0];
    if (!u || u.is_blocked) {
      await tx.query(`UPDATE auth_sessions SET revoked_at=$2, revoke_reason='user_blocked' WHERE id=$1 AND revoked_at IS NULL`, [s.id, now]);
      return fail;
    }

    if (t.used_at === null) {
      if (t.generation !== s.generation) return fail;                               // защитно: непрочитанный токен всегда текущего поколения
      const next = deriveRefresh(s.refresh_salt, s.generation + 1);
      const exp = new Date(Math.min(now.getTime() + REFRESH_IDLE_MS, new Date(s.expires_at).getTime()));
      await tx.query('UPDATE refresh_tokens SET used_at=$2, rotation_request_id=$3 WHERE id=$1', [t.id, now, rid]);
      await tx.query('INSERT INTO refresh_tokens (session_id, generation, token_hash, issued_at, expires_at) VALUES ($1,$2,$3,$4,$5)', [s.id, s.generation + 1, sha256hex(next), now, exp]);
      await tx.query('UPDATE auth_sessions SET generation=$2, last_used_at=$3 WHERE id=$1', [s.id, s.generation + 1, now]);
      return { r: { ok: true, replayed: false, tokens: await tokensFor(s.user_id, s.id, next, exp, new Date(s.expires_at)) }, userId: s.user_id, sessionId: s.id };
    }

    // Токен уже использован: законный повтор потерянного ответа или кража/гонка разных операций.
    const sameOp = t.rotation_request_id === rid;
    const inWindow = now.getTime() - new Date(t.used_at).getTime() <= ROTATION_RETRY_WINDOW_MS;
    const clientNotMovedOn = s.generation === t.generation + 1;
    if (sameOp && inWindow && clientNotMovedOn) {
      const next = deriveRefresh(s.refresh_salt, s.generation);
      const nt = (await tx.query('SELECT expires_at FROM refresh_tokens WHERE session_id=$1 AND generation=$2', [s.id, s.generation])).rows[0];
      return { r: { ok: true, replayed: true, tokens: await tokensFor(s.user_id, s.id, next, new Date(nt.expires_at), new Date(s.expires_at)) }, userId: s.user_id, sessionId: s.id };
    }
    await tx.query(`UPDATE auth_sessions SET revoked_at=$2, revoke_reason='refresh_reuse' WHERE id=$1`, [s.id, now]);
    await writeAudit(tx, s.user_id, 'auth.refresh_reuse', 'session', null, { session_id: s.id, same_request: sameOp, in_window: inWindow });
    return { r: { ok: false, reason: 'reuse' }, userId: s.user_id, sessionId: s.id };
  });
  return out.r;       // транзакция зафиксирована и при отказе: отзыв сессии при повторном использовании не откатывается
}

/**
 * Повтор потерянного ответа при создании сессии (опрос deep-link challenge): пока клиент НЕ выполнил первую ротацию
 * (поколение 0, токен не использован) и не прошло окно повтора, возвращает ТЕ ЖЕ refresh-токен и срок, новый access.
 * После первой ротации, при отзыве, блокировке, истечении или по окончании окна — null (сессия не воскрешается).
 * tx — соединение вызывающей транзакции: вызов из withTx обязан передавать его, иначе занимается второе соединение пула.
 */
export async function recoverInitialSession(sessionId: string, tx?: Tx): Promise<SessionTokens | null> {
  if (!UUID_RE.test(sessionId)) return null;
  const run = async (t: Db) => {
    const s = (await t.query('SELECT * FROM auth_sessions WHERE id=$1 FOR UPDATE', [sessionId])).rows[0];
    if (!s || s.revoked_at || s.generation !== 0) return null;
    const now = authNow();
    if (now >= s.expires_at || now.getTime() - new Date(s.created_at).getTime() > ROTATION_RETRY_WINDOW_MS) return null;
    const rt = (await t.query('SELECT expires_at, used_at FROM refresh_tokens WHERE session_id=$1 AND generation=0', [sessionId])).rows[0];
    if (!rt || rt.used_at || now >= rt.expires_at) return null;
    const u = (await t.query('SELECT is_blocked FROM users WHERE id=$1', [s.user_id])).rows[0];
    if (!u || u.is_blocked) return null;
    return tokensFor(s.user_id, s.id, deriveRefresh(s.refresh_salt, 0), new Date(rt.expires_at), new Date(s.expires_at));
  };
  return tx ? run(tx) : withTx(run);   // внутри чужой транзакции — на её соединении (второе соединение из пула не занимается)
}

export type SessionInfo = { id: string; auth_method: string; device_label: string | null; user_agent: string | null; created_at: Date; last_used_at: Date; expires_at: Date; current: boolean };

/** Активные сессии пользователя: не отозваны и не истекли по абсолютному сроку и по бездействию. */
export async function listSessions(userId: number, currentSessionId?: string | null, db: Db = pool): Promise<SessionInfo[]> {
  const now = authNow();
  const rows = (await db.query(
    `SELECT id, auth_method, device_label, user_agent, created_at, last_used_at, expires_at FROM auth_sessions
     WHERE user_id=$1 AND revoked_at IS NULL AND expires_at > $2 AND last_used_at > $2::timestamptz - make_interval(secs => $3)
     ORDER BY last_used_at DESC`, [userId, now, REFRESH_IDLE_MS / 1000])).rows;
  return rows.map((r) => ({ ...r, current: r.id === currentSessionId }));
}

/** Состояние сессии для проверки Access Token: пользователь и роли берутся из БД при КАЖДОМ запросе. */
export async function loadSessionPrincipal(userId: number, sessionId: string) {
  const now = authNow();
  const r = (await pool.query(
    `SELECT s.id, s.user_id, u.is_blocked, u.name,
            ARRAY(SELECT r.role FROM user_roles r WHERE r.user_id=u.id ORDER BY r.role) AS roles
     FROM auth_sessions s JOIN users u ON u.id=s.user_id
     WHERE s.id=$1 AND s.user_id=$2 AND s.revoked_at IS NULL AND s.expires_at > $3`, [sessionId, userId, now])).rows[0];
  if (!r || r.is_blocked) return null;
  return { userId: r.user_id as number, sessionId: r.id as string, roles: r.roles as string[], name: r.name as string | null };
}

/** Отзыв одной сессии. Чужую сессию отозвать нельзя: для несуществующей и чужой ответ одинаков (false). */
export async function revokeSession(userId: number, sessionId: string, reason: 'logout' | 'revoked_by_user'): Promise<boolean> {
  if (!UUID_RE.test(sessionId)) return false;
  return withTx(async (tx) => {
    const r = await tx.query(`UPDATE auth_sessions SET revoked_at=$3, revoke_reason=$4 WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL RETURNING id`, [sessionId, userId, authNow(), reason]);
    if (!r.rows[0]) return false;
    await writeAudit(tx, userId, 'session.revoke', 'session', null, { session_id: sessionId, reason });
    return true;
  });
}

/** Выход со всех устройств. Возвращает число отозванных сессий. */
export async function revokeAllSessions(userId: number, reason: 'logout_all' | 'admin_revoke' = 'logout_all', actorId: number = userId): Promise<number> {
  return withTx(async (tx) => {
    const r = await tx.query(`UPDATE auth_sessions SET revoked_at=$2, revoke_reason=$3 WHERE user_id=$1 AND revoked_at IS NULL RETURNING id`, [userId, authNow(), reason]);
    if (r.rows.length) await writeAudit(tx, actorId, 'session.revoke_all', 'user', userId, { count: r.rows.length, reason });
    return r.rows.length;
  });
}

/** Закрывает все сессии пользователя, кроме текущей (после смены пароля). Возвращает число отозванных. */
export async function revokeOtherSessions(userId: number, keepSessionId: string): Promise<number> {
  return withTx(async (tx) => {
    const r = await tx.query(`UPDATE auth_sessions SET revoked_at=$3, revoke_reason='logout_all' WHERE user_id=$1 AND id<>$2 AND revoked_at IS NULL RETURNING id`, [userId, keepSessionId, authNow()]);
    if (r.rows.length) await writeAudit(tx, userId, 'session.revoke_all', 'user', userId, { count: r.rows.length, reason: 'password_change' });
    return r.rows.length;
  });
}

/** Выход по refresh-токену (когда Access Token уже истёк). Токен любого поколения принадлежит своей сессии; неизвестный — false без подробностей. */
export async function revokeByRefreshToken(refreshToken: string): Promise<boolean> {
  if (typeof refreshToken !== 'string' || !REFRESH_RE.test(refreshToken)) return false;
  return withTx(async (tx) => {
    const r = await tx.query(
      `UPDATE auth_sessions s SET revoked_at=$2, revoke_reason='logout' FROM refresh_tokens t
       WHERE t.token_hash=$1 AND s.id=t.session_id AND s.revoked_at IS NULL RETURNING s.id, s.user_id`, [sha256hex(refreshToken), authNow()]);
    if (!r.rows[0]) return false;
    await writeAudit(tx, r.rows[0].user_id, 'session.revoke', 'session', null, { session_id: r.rows[0].id, reason: 'logout' });
    return true;
  });
}
export { ACCESS_TTL_SEC };
