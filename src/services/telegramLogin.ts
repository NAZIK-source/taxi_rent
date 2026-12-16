import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { pool, q, withTx } from '../db.js';
import { writeAudit } from './audit.js';
import { resolveTelegramUser, linkIdentity, unlinkIdentity } from './authIdentities.js';
import { IdentityConflictError, ProviderAlreadyLinkedError, UserBlockedError } from './authErrors.js';
import { authNow } from './clock.js';
import { createSession, recoverInitialSession, ROTATION_RETRY_WINDOW_MS, SessionDeniedError, type AuthMethod, type SessionTokens } from './sessions.js';
import type { TgProfile, VerifiedPayload } from './telegramAuth.js';

/**
 * Вход и привязка Telegram. Три способа (бот-challenge, Login Widget, Mini App) приводят к ОДНОЙ модели:
 * подтверждённый Telegram ID → resolveTelegramUser (находит или создаёт единый аккаунт) → createSession (этап 1.3).
 * Telegram ID берётся только из проверенного источника: подписанного апдейта бота или подписанного payload (HMAC).
 */
export const CHALLENGE_TTL_MS = 5 * 60_000;
export const CHALLENGE_MAX_WRONG = 3;
export const STEP_UP_MAX_AGE_MS = 15 * 60_000;     // привязка/отвязка — только при «свежем» входе в этой сессии

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const eqHex = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const START_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
export const cleanDeviceLabel = (s?: string | null) => (s ?? '').replace(/[^\p{L}\p{N} ._-]/gu, '').trim().slice(0, 40) || null;

export type NewChallenge = { id: string; startToken: string; pollSecret: string; matchNumber: number; expiresAt: Date };
export type Ctx = { ip?: string; userAgent?: string; deviceLabel?: string | null };

export async function createChallenge(purpose: 'login' | 'link', input: { linkUserId?: number; deviceLabel?: string | null; ip?: string }): Promise<NewChallenge> {
  const startToken = randomBytes(32).toString('base64url');
  const pollSecret = randomBytes(32).toString('base64url');
  const matchNumber = randomInt(10, 100);
  const now = authNow();
  const expiresAt = new Date(now.getTime() + CHALLENGE_TTL_MS);
  const r = await q<{ id: string }>(
    `INSERT INTO auth_challenges (purpose, start_token_hash, poll_secret_hash, link_user_id, match_number, device_label, created_at, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [purpose, sha(startToken), sha(pollSecret), input.linkUserId ?? null, matchNumber, cleanDeviceLabel(input.deviceLabel), now, expiresAt]);
  return { id: r[0].id, startToken, pollSecret, matchNumber, expiresAt };
}

// ───────────────────────────── сторона бота ─────────────────────────────

export type StartInfo = { id: string; purpose: 'login' | 'link'; deviceLabel: string | null; options: number[] };
/** Открытие deep-link в боте: активный challenge и три числа для выбора (верное — то, что видно на экране клиента). */
export async function challengeForStart(startToken: string): Promise<StartInfo | null> {
  if (!START_TOKEN_RE.test(startToken)) return null;
  const c = (await q(`SELECT id, purpose, device_label, match_number FROM auth_challenges WHERE start_token_hash=$1 AND status='pending' AND expires_at > $2`, [sha(startToken), authNow()]))[0];
  if (!c) return null;
  const set = new Set<number>([c.match_number]);
  while (set.size < 3) set.add(randomInt(10, 100));
  const options = [...set];
  for (let i = options.length - 1; i > 0; i--) { const j = randomInt(0, i + 1); [options[i], options[j]] = [options[j], options[i]]; }   // Fisher–Yates
  return { id: c.id, purpose: c.purpose, deviceLabel: c.device_label, options };
}

export type ConfirmResult = 'confirmed' | 'wrong' | 'denied' | 'invalid';
/**
 * Нажатие кнопки с числом. tgId — из подписанного апдейта бота. Верное число → confirmed; неверное — счётчик попыток,
 * после CHALLENGE_MAX_WRONG ошибок challenge отклоняется. Один challenge подтверждается один раз (строка под блокировкой).
 */
export async function confirmChallengeByBot(challengeId: string, tgId: number, picked: number): Promise<{ result: ConfirmResult; purpose: 'login' | 'link' | null }> {
  if (!UUID_RE.test(challengeId)) return { result: 'invalid', purpose: null };
  return withTx(async (tx) => {
    const c = (await tx.query('SELECT * FROM auth_challenges WHERE id=$1 FOR UPDATE', [challengeId])).rows[0];
    const now = authNow();
    const res = (result: ConfirmResult) => ({ result, purpose: (c?.purpose ?? null) as 'login' | 'link' | null });
    if (!c || c.status !== 'pending') return res('invalid');
    if (c.expires_at <= now) { await tx.query(`UPDATE auth_challenges SET status='expired' WHERE id=$1`, [c.id]); return res('invalid'); }
    if (picked === c.match_number) {
      await tx.query(`UPDATE auth_challenges SET status='confirmed', tg_id=$2, confirmed_at=$3 WHERE id=$1`, [c.id, tgId, now]);
      return res('confirmed');
    }
    const attempts = c.attempts + 1;
    const denied = attempts >= CHALLENGE_MAX_WRONG;
    await tx.query(`UPDATE auth_challenges SET attempts=$2, status=$3 WHERE id=$1`, [c.id, attempts, denied ? 'denied' : 'pending']);
    if (denied) await writeAudit(tx, null, 'auth.challenge_denied', 'challenge', null, { challenge_id: c.id, purpose: c.purpose });
    return res(denied ? 'denied' : 'wrong');
  });
}

// ───────────────────────────── сторона клиента ─────────────────────────────

export type PollResult =
  | { status: 'pending' | 'denied' | 'expired' }
  | { status: 'ok'; tokens: SessionTokens; replayed: boolean }
  | { status: 'not_found' }                                   // неизвестный id, чужой секрет или не тот тип — не различаются
  | { status: 'failed' };                                     // подтверждено, но войти нельзя (например, пользователь заблокирован)

async function loadOwned(id: string, pollSecret: string, purpose: 'login' | 'link', db: { query: (t: string, p?: unknown[]) => Promise<{ rows: any[] }> } = pool, lock = false) {
  if (!UUID_RE.test(id) || typeof pollSecret !== 'string' || pollSecret.length < 20 || pollSecret.length > 100) return null;
  const c = (await db.query(`SELECT * FROM auth_challenges WHERE id=$1 ${lock ? 'FOR UPDATE' : ''}`, [id])).rows[0];
  if (!c || c.purpose !== purpose || !eqHex(c.poll_secret_hash, sha(pollSecret))) return null;
  return c;
}

/**
 * Опрос результата входа. Итог выдаётся ОДИН раз: параллельные опросы сериализуются блокировкой строки, победитель потребляет challenge.
 * Потерянный ответ: повтор с тем же poll_secret в окне повтора возвращает те же refresh-токены, пока клиент не выполнил ротацию.
 */
export async function pollLogin(id: string, pollSecret: string, ctx: Ctx): Promise<PollResult> {
  const pre = await loadOwned(id, pollSecret, 'login');
  if (!pre) return { status: 'not_found' };
  const now0 = authNow();
  if (pre.status === 'confirmed' && pre.expires_at > now0 && pre.tg_id !== null) await resolveTelegramUser({ id: pre.tg_id });   // идемпотентно: единый аккаунт

  try {
    return await withTx(async (tx): Promise<PollResult> => {
      const c = await loadOwned(id, pollSecret, 'login', tx, true);
      if (!c) return { status: 'not_found' };
      const now = authNow();
      if (c.status === 'denied') return { status: 'denied' };
      if (c.status === 'expired') return { status: 'expired' };
      if (c.status === 'pending') {
        if (c.expires_at <= now) { await tx.query(`UPDATE auth_challenges SET status='expired' WHERE id=$1`, [c.id]); return { status: 'expired' }; }
        return { status: 'pending' };
      }
      if (c.status === 'consumed') {
        if (!c.session_id || now.getTime() - new Date(c.consumed_at).getTime() > ROTATION_RETRY_WINDOW_MS) return { status: 'expired' };
        const t = await recoverInitialSession(c.session_id);
        return t ? { status: 'ok', tokens: t, replayed: true } : { status: 'expired' };
      }
      // confirmed
      if (c.expires_at <= now) { await tx.query(`UPDATE auth_challenges SET status='expired' WHERE id=$1`, [c.id]); return { status: 'expired' }; }
      const user = (await tx.query(`SELECT i.user_id FROM auth_identities i WHERE i.provider='telegram' AND i.provider_uid=$1 AND i.verified_at IS NOT NULL`, [String(c.tg_id)])).rows[0];
      if (!user) throw new SessionDeniedError();
      const tokens = await createSession(user.user_id, { method: 'telegram_bot', deviceLabel: c.device_label ?? ctx.deviceLabel ?? undefined, ip: ctx.ip, userAgent: ctx.userAgent }, tx);
      await tx.query(`UPDATE auth_challenges SET status='consumed', consumed_at=$2, session_id=$3 WHERE id=$1`, [c.id, now, tokens.sessionId]);
      return { status: 'ok', tokens, replayed: false };
    });
  } catch (e) {
    if (e instanceof SessionDeniedError) return { status: 'failed' };
    throw e;
  }
}

export type LinkResult =
  | { status: 'pending' | 'denied' | 'expired' | 'not_found' }
  | { status: 'ok'; created: boolean }
  | { status: 'conflict' | 'provider_already_linked' | 'blocked' };

/**
 * Завершение привязки Telegram к аккаунту. Выполняется ТОЛЬКО из действующей JWT-сессии владельца challenge (userId из middleware).
 * Telegram ID, принадлежащий другому аккаунту, не переносится и не объединяется (conflict).
 */
export async function completeLink(id: string, pollSecret: string, userId: number): Promise<LinkResult> {
  const c = await loadOwned(id, pollSecret, 'link');
  if (!c || c.link_user_id !== userId) return { status: 'not_found' };
  const now = authNow();
  if (c.status === 'denied') return { status: 'denied' };
  if (c.status === 'expired') return { status: 'expired' };
  if (c.status === 'pending') return c.expires_at <= now ? { status: 'expired' } : { status: 'pending' };
  if (c.status === 'consumed' && now.getTime() - new Date(c.consumed_at).getTime() > ROTATION_RETRY_WINDOW_MS) return { status: 'expired' };
  if (c.status === 'confirmed' && c.expires_at <= now) return { status: 'expired' };
  try {
    const r = await linkIdentity(userId, 'telegram', c.tg_id, { verifiedVia: 'telegram_bot' });   // идемпотентно: повтор — «уже привязан к этому пользователю»
    await q(`UPDATE auth_challenges SET status='consumed', consumed_at=COALESCE(consumed_at,$2) WHERE id=$1 AND status='confirmed'`, [c.id, now]);
    return { status: 'ok', created: r.created };
  } catch (e) {
    if (e instanceof IdentityConflictError) return { status: 'conflict' };
    if (e instanceof ProviderAlreadyLinkedError) return { status: 'provider_already_linked' };
    if (e instanceof UserBlockedError) return { status: 'blocked' };
    throw e;
  }
}

// ───────────────────────────── Login Widget и Mini App ─────────────────────────────

/** Принять подписанный payload ровно один раз. false — уже использован (повтор/replay). */
export async function consumePayload(p: VerifiedPayload): Promise<boolean> {
  const r = await q(`INSERT INTO telegram_auth_replay (payload_hash, tg_id, kind) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1`, [p.replayKey, p.tg.id, p.kind]);
  if (!r[0]) {
    await q(`INSERT INTO audit_log (actor_id, action, entity, entity_id, details) VALUES (NULL,'auth.telegram_replay','telegram',NULL,$1)`, [{ kind: p.kind, tg_id: p.tg.id }]);
    return false;
  }
  return true;
}

export type PayloadLoginResult = { ok: true; tokens: SessionTokens } | { ok: false; reason: 'replay' | 'denied' };
export async function loginWithPayload(p: VerifiedPayload, ctx: Ctx): Promise<PayloadLoginResult> {
  if (!(await consumePayload(p))) return { ok: false, reason: 'replay' };
  const user = await resolveTelegramUser({ id: p.tg.id, username: p.tg.username, name: p.tg.name });
  const method: AuthMethod = p.kind === 'widget' ? 'telegram_widget' : 'telegram_miniapp';
  try {
    return { ok: true, tokens: await createSession(user.id, { method, deviceLabel: cleanDeviceLabel(ctx.deviceLabel) ?? undefined, ip: ctx.ip, userAgent: ctx.userAgent }) };
  } catch (e) {
    if (e instanceof SessionDeniedError) return { ok: false, reason: 'denied' };
    throw e;
  }
}

export type LinkPayloadResult = { ok: true; created: boolean } | { ok: false; reason: 'replay' | 'conflict' | 'provider_already_linked' | 'blocked' };
export async function linkWithPayload(p: VerifiedPayload, userId: number): Promise<LinkPayloadResult> {
  if (!(await consumePayload(p))) return { ok: false, reason: 'replay' };
  try {
    const r = await linkIdentity(userId, 'telegram', p.tg.id, { verifiedVia: p.kind === 'widget' ? 'telegram_widget' : 'telegram_miniapp' });
    return { ok: true, created: r.created };
  } catch (e) {
    if (e instanceof IdentityConflictError) return { ok: false, reason: 'conflict' };
    if (e instanceof ProviderAlreadyLinkedError) return { ok: false, reason: 'provider_already_linked' };
    if (e instanceof UserBlockedError) return { ok: false, reason: 'blocked' };
    throw e;
  }
}

/** Вход в сессии выполнен не позднее STEP_UP_MAX_AGE_MS назад (иначе нужен повторный вход перед чувствительным действием). */
export async function hasRecentAuth(sessionId: string): Promise<boolean> {
  const r = (await q(`SELECT auth_time FROM auth_sessions WHERE id=$1 AND revoked_at IS NULL`, [sessionId]))[0];
  return !!r && authNow().getTime() - new Date(r.auth_time).getTime() <= STEP_UP_MAX_AGE_MS;
}

export { unlinkIdentity };
export type { TgProfile };
