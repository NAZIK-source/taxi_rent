import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { pool, q, withTx } from '../db.js';
import { writeAudit } from './audit.js';
import { resolveTelegramUser, linkIdentity, unlinkIdentity } from './authIdentities.js';
import { IdentityConflictError, ProviderAlreadyLinkedError, UserBlockedError } from './authErrors.js';
import { authNow } from './clock.js';
import { describeClient } from './clientContext.js';
import { createSession, recoverInitialSession, ROTATION_RETRY_WINDOW_MS, SessionDeniedError, type AuthMethod, type SessionTokens } from './sessions.js';
import type { TgProfile, VerifiedPayload } from './telegramAuth.js';

/**
 * Вход и привязка Telegram. Три способа (бот-challenge, Login Widget, Mini App) приводят к ОДНОЙ модели:
 * подтверждённый Telegram ID → resolveTelegramUser (находит или создаёт единый аккаунт) → createSession (этап 1.3).
 * Telegram ID берётся только из проверенного источника: подписанного апдейта бота или подписанного payload (HMAC).
 */
export const CHALLENGE_TTL_MS = 5 * 60_000;
export const CHALLENGE_OPTIONS = 6;               // кнопок с числами: шанс угадать вслепую 1/6
export const CHALLENGE_MAX_WRONG = 1;             // одна неверная попытка (или «Это не я») отклоняет challenge сразу
export const STEP_UP_MAX_AGE_MS = 15 * 60_000;     // привязка/отвязка — только при «свежем» входе в этой сессии

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const eqHex = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const START_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export type NewChallenge = { id: string; startToken: string; pollSecret: string; matchNumber: number; expiresAt: Date };
/** deviceLabel — подпись сессии, вычисленная СЕРВЕРОМ (clientContext); от клиента не принимается. */
export type Ctx = { ip?: string; userAgent?: string; deviceLabel?: string | null };

export async function createChallenge(purpose: 'login' | 'link', input: { linkUserId?: number; ip?: string; userAgent?: string }): Promise<NewChallenge> {
  const startToken = randomBytes(32).toString('base64url');
  const pollSecret = randomBytes(32).toString('base64url');
  const matchNumber = randomInt(10, 100);
  const now = authNow();
  const expiresAt = new Date(now.getTime() + CHALLENGE_TTL_MS);
  const cx = describeClient(input.userAgent, input.ip);     // контекст определяет сервер; свободной метки устройства от клиента нет
  const r = await q<{ id: string }>(
    `INSERT INTO auth_challenges (purpose, start_token_hash, poll_secret_hash, link_user_id, match_number, client_kind, user_agent, client_summary, ip_hint, created_at, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
    [purpose, sha(startToken), sha(pollSecret), input.linkUserId ?? null, matchNumber, cx.kind, cx.userAgent, cx.summary, cx.ipHint, now, expiresAt]);
  return { id: r[0].id, startToken, pollSecret, matchNumber, expiresAt };
}

// ───────────────────────────── сторона бота ─────────────────────────────

export type StartInfo = { id: string; purpose: 'login' | 'link'; summary: string | null; ipHint: string | null; createdAt: Date; options: number[] };
/** Открытие deep-link в боте: активный challenge, серверный контекст запроса и 6 чисел для выбора (верное — на экране клиента). */
export async function challengeForStart(startToken: string): Promise<StartInfo | null> {
  if (!START_TOKEN_RE.test(startToken)) return null;
  const c = (await q(`SELECT id, purpose, client_summary, ip_hint, created_at, match_number FROM auth_challenges WHERE start_token_hash=$1 AND status='pending' AND expires_at > $2`, [sha(startToken), authNow()]))[0];
  if (!c) return null;
  const set = new Set<number>([c.match_number]);
  while (set.size < CHALLENGE_OPTIONS) set.add(randomInt(10, 100));
  const options = [...set];
  for (let i = options.length - 1; i > 0; i--) { const j = randomInt(0, i + 1); [options[i], options[j]] = [options[j], options[i]]; }   // Fisher–Yates
  return { id: c.id, purpose: c.purpose, summary: c.client_summary, ipHint: c.ip_hint, createdAt: c.created_at, options };
}

export type ConfirmResult = 'confirmed' | 'denied' | 'invalid';
/**
 * Нажатие кнопки с числом или «Это не я». tgId — из подписанного апдейта бота. Верное число → confirmed; любое другое нажатие
 * отклоняет challenge сразу. Один challenge подтверждается один раз (строка под блокировкой).
 */
export async function confirmChallengeByBot(challengeId: string, tgId: number, picked: number | 'deny'): Promise<{ result: ConfirmResult; purpose: 'login' | 'link' | null }> {
  if (!UUID_RE.test(challengeId)) return { result: 'invalid', purpose: null };
  return withTx(async (tx) => {
    const c = (await tx.query('SELECT * FROM auth_challenges WHERE id=$1 FOR UPDATE', [challengeId])).rows[0];
    const now = authNow();
    const res = (result: ConfirmResult) => ({ result, purpose: (c?.purpose ?? null) as 'login' | 'link' | null });
    if (!c || c.status !== 'pending') return res('invalid');
    if (c.expires_at <= now) { await tx.query(`UPDATE auth_challenges SET status='expired' WHERE id=$1`, [c.id]); return res('invalid'); }
    if (picked !== 'deny' && picked === c.match_number) {
      await tx.query(`UPDATE auth_challenges SET status='confirmed', tg_id=$2, confirmed_at=$3 WHERE id=$1`, [c.id, tgId, now]);
      return res('confirmed');
    }
    // Неверное число или «Это не я»: challenge отклоняется сразу и навсегда. Перебор кнопок невозможен.
    await tx.query(`UPDATE auth_challenges SET attempts=attempts+1, status='denied' WHERE id=$1`, [c.id]);
    await writeAudit(tx, null, 'auth.challenge_denied', 'challenge', null, { challenge_id: c.id, purpose: c.purpose, reason: picked === 'deny' ? 'not_me' : 'wrong_number' });
    return res('denied');
  });
}

// ───────────────────────────── сторона клиента ─────────────────────────────

/** Данные для уведомления пользователя в Telegram о состоявшемся входе (только при первой выдаче, не при повторе). */
export type LoginNotice = { tgId: number; summary: string | null; ipHint: string | null; at: Date };
export type PollResult =
  | { status: 'pending' | 'denied' | 'expired' }
  | { status: 'ok'; tokens: SessionTokens; replayed: boolean; notice?: LoginNotice }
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
        const t = await recoverInitialSession(c.session_id, tx);
        return t ? { status: 'ok', tokens: t, replayed: true } : { status: 'expired' };
      }
      // confirmed
      if (c.expires_at <= now) { await tx.query(`UPDATE auth_challenges SET status='expired' WHERE id=$1`, [c.id]); return { status: 'expired' }; }
      const user = (await tx.query(`SELECT i.user_id FROM auth_identities i WHERE i.provider='telegram' AND i.provider_uid=$1 AND i.verified_at IS NOT NULL`, [String(c.tg_id)])).rows[0];
      if (!user) throw new SessionDeniedError();
      // Новая регистрация на сайте: пользователь создан этим входом (позже challenge) → контакт обязателен; существующие аккаунты ничем не ограничиваются.
      const nu = (await tx.query(`SELECT created_at, phone, (SELECT count(*) FROM listings WHERE owner_id=$1)::int AS n FROM users WHERE id=$1`, [user.user_id])).rows[0];
      if (nu && nu.n === 0 && new Date(nu.created_at).getTime() >= new Date(c.created_at).getTime())
        await tx.query(`INSERT INTO web_registrations (user_id, completed_at) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [user.user_id, nu.phone ? now : null]);
      const tokens = await createSession(user.user_id, { method: 'telegram_bot', deviceLabel: c.client_summary ?? undefined, ip: ctx.ip, userAgent: c.user_agent ?? ctx.userAgent }, tx);
      await tx.query(`UPDATE auth_challenges SET status='consumed', consumed_at=$2, session_id=$3 WHERE id=$1`, [c.id, now, tokens.sessionId]);
      return { status: 'ok', tokens, replayed: false, notice: { tgId: c.tg_id, summary: c.client_summary, ipHint: c.ip_hint, at: now } };
    });
  } catch (e) {
    if (e instanceof SessionDeniedError) return { status: 'failed' };
    throw e;
  }
}

/**
 * Отмена входа клиентом (закрыл окно / начал заново). Ожидающий или подтверждённый, но не выданный challenge закрывается (denied) —
 * запоздавший опрос уже ничего не выдаст. Если опрос успел выдать сессию — она отзывается. Нужен poll_secret (знает только инициатор).
 */
export async function cancelLogin(id: string, pollSecret: string): Promise<{ found: boolean; revokedSession: boolean }> {
  return withTx(async (tx) => {
    const c = await loadOwned(id, pollSecret, 'login', tx, true);
    if (!c) return { found: false, revokedSession: false };
    if (c.status === 'pending' || c.status === 'confirmed') { await tx.query(`UPDATE auth_challenges SET status='denied' WHERE id=$1`, [c.id]); return { found: true, revokedSession: false }; }
    if (c.status === 'consumed' && c.session_id) {
      const r = await tx.query(`UPDATE auth_sessions SET revoked_at=$2, revoke_reason='logout' WHERE id=$1 AND revoked_at IS NULL RETURNING id`, [c.session_id, authNow()]);
      return { found: true, revokedSession: r.rows.length > 0 };
    }
    return { found: true, revokedSession: false };
  });
}

export type LinkResult =
  | { status: 'pending' | 'denied' | 'expired' | 'not_found' }
  | { status: 'ok'; created: boolean; notice?: LoginNotice }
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
    return { status: 'ok', created: r.created, notice: r.created ? { tgId: c.tg_id, summary: c.client_summary, ipHint: c.ip_hint, at: now } : undefined };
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
    return { ok: true, tokens: await createSession(user.id, { method, deviceLabel: ctx.deviceLabel ?? undefined, ip: ctx.ip, userAgent: ctx.userAgent }) };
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
