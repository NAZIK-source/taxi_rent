import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { withTx, q } from '../db.js';
import { config } from '../config.js';
import { writeAudit } from './audit.js';
import { authNow } from './clock.js';
import { InvalidIdentityError, IdentityConflictError, ProviderAlreadyLinkedError, UserBlockedError } from './authErrors.js';
import { linkIdentity, normalizeUid } from './authIdentities.js';
import { createSession, SessionDeniedError, type SessionTokens } from './sessions.js';
import { hasRecentAuth } from './telegramLogin.js';
import { sendMail } from './mailer.js';
import { ipKey, throttleHit } from './throttle.js';

/**
 * Одноразовый код на email: вход/регистрация и привязка почты к аккаунту.
 * Код — 6 случайных цифр, 5 минут, повторная отправка не чаще раза в 60 с (старый код сразу недействителен), до 5 неверных проверок на попытку.
 * В БД только HMAC-хэш кода с серверным секретом. Попытка привязана к цели (email), браузеру (секрет в HttpOnly-cookie), а привязка — ещё к пользователю и сессии.
 */
export const CODE_TTL_MS = 5 * 60_000;
export const CHOOSE_TTL_MS = 10 * 60_000;      // время на выбор «Создать аккаунт / У меня уже есть аккаунт» после подтверждения адреса
export const RESEND_MS = 60_000;
export const MAX_CHECKS = 5;
export const MAX_SENDS = 5;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const sha = (s: string) => createHash('sha256').update(s).digest('hex');
export const eqHex = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
export const codeHash = (id: string, email: string, code: string) => createHmac('sha256', config.emailCodeSecret).update(`${id}:${email}:${code}`).digest('hex');
export const newCode = () => String(randomInt(0, 1_000_000)).padStart(6, '0');

export class DeliveryError extends Error { constructor() { super('Не удалось отправить письмо'); this.name = 'DeliveryError'; } }
export class ThrottledError extends Error { constructor(public retryAfterSec = 60) { super('rate_limited'); this.name = 'ThrottledError'; } }

/** Единая нормализация с auth_identities (normalizeUid) плюс практичные проверки формата. */
export function normalizeEmail(raw: unknown): string {
  if (typeof raw !== 'string') throw new InvalidIdentityError('Введите адрес электронной почты');
  let e: string;
  try { e = normalizeUid('email', raw.normalize('NFC')); } catch { throw new InvalidIdentityError('Проверьте адрес электронной почты'); }
  const [local, domain] = [e.slice(0, e.lastIndexOf('@')), e.slice(e.lastIndexOf('@') + 1)];
  if (local.length > 64 || !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(local) || /^\.|\.$|\.\./.test(local)) throw new InvalidIdentityError('Проверьте адрес электронной почты');
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(domain) || domain.length > 253) throw new InvalidIdentityError('Проверьте адрес электронной почты');
  return e;
}
export function maskEmail(e: string): string {
  const i = e.lastIndexOf('@'); const l = e.slice(0, i);
  return `${l.slice(0, 1)}${'*'.repeat(Math.min(5, Math.max(2, l.length - 1)))}${i > 0 ? '@' + e.slice(i + 1) : ''}`;
}

export const mailFor = (purpose: 'login' | 'link' | 'reset', to: string, code: string) => ({
  to,
  subject: purpose === 'link' ? 'TaxiRent: код для добавления почты' : purpose === 'reset' ? 'TaxiRent: код для восстановления пароля' : 'TaxiRent: код для входа',
  text: [`Ваш код: ${code}`, '', 'Код действует 5 минут. Никому его не сообщайте.',
    purpose === 'reset' ? 'Он нужен, чтобы задать новый пароль для входа в TaxiRent. Если это были не вы, пароль не изменится.' : purpose === 'link' ? 'Он нужен, чтобы добавить эту почту как способ входа в ваш аккаунт TaxiRent.' : 'Он нужен для входа или регистрации на сайте TaxiRent.',
    'Если вы ничего не запрашивали, просто проигнорируйте письмо.'].join('\n'),
});

// ───── пределы расхода: по адресу, по IP и общий ─────
const HOUR = 3_600_000, TEN_MIN = 600_000;
const LIMITS = { sendIp: [10, TEN_MIN], sendEmail: [5, HOUR], sendGlobal: [600, HOUR], checkIp: [40, TEN_MIN], checkEmail: [20, HOUR] } as const;
async function hit(key: string, [max, win]: readonly [number, number]) { if ((await throttleHit(key, win)) > max) throw new ThrottledError(Math.ceil(win / 60_000) * 60); }
export const sendLimits = async (ip: string | undefined, email: string) => {
  await hit(ipKey('em-send-ip', ip ?? 'unknown'), LIMITS.sendIp);
  await hit('em-send-to:' + sha(email).slice(0, 24), LIMITS.sendEmail);
  await hit('em-send-all', LIMITS.sendGlobal);
};
export const checkLimits = async (ip: string | undefined, email: string) => {
  await hit(ipKey('em-chk-ip', ip ?? 'unknown'), LIMITS.checkIp);
  await hit('em-chk-to:' + sha(email).slice(0, 24), LIMITS.checkEmail);
};

export type Started = { id: string; browserSecret: string; maskedEmail: string; expiresAt: Date; resendAfterSec: number };

/** Начало попытки. Ответ одинаков для известного и неизвестного адреса: наличие аккаунта до подтверждения адреса не раскрывается. */
export async function startAttempt(input: { email: string; purpose: 'login' | 'link'; ip?: string; link?: { userId: number; sessionId: string } }): Promise<Started> {
  await sendLimits(input.ip, input.email);
  const browserSecret = randomBytes(32).toString('base64url');
  const code = newCode();
  const now = authNow(); const expiresAt = new Date(now.getTime() + CODE_TTL_MS);
  const row = (await q<{ id: string }>(
    `INSERT INTO auth_email_attempts (purpose, email, browser_hash, code_hash, link_user_id, link_session_id, last_sent_at, created_at, expires_at)
     VALUES ($1,$2,$3,'-',$4,$5,$6,$6,$7) RETURNING id`,
    [input.purpose, input.email, sha(browserSecret), input.link?.userId ?? null, input.link?.sessionId ?? null, now, expiresAt]))[0];
  try {
    await q('UPDATE auth_email_attempts SET code_hash=$2 WHERE id=$1', [row.id, codeHash(row.id, input.email, code)]);
    await sendMail(mailFor(input.purpose, input.email, code));
  } catch {
    await q(`UPDATE auth_email_attempts SET status='cancelled' WHERE id=$1`, [row.id]);       // ложного успеха нет: попытка закрыта, пользователь увидит ошибку
    throw new DeliveryError();
  }
  return { id: row.id, browserSecret, maskedEmail: maskEmail(input.email), expiresAt, resendAfterSec: RESEND_MS / 1000 };
}

export type Lock = { query: (t: string, p?: unknown[]) => Promise<{ rows: any[] }> };
export async function load(tx: Lock, id: string, secret: string) {
  if (!UUID_RE.test(id) || typeof secret !== 'string' || secret.length < 20 || secret.length > 100) return null;
  const c = (await tx.query('SELECT * FROM auth_email_attempts WHERE id=$1 FOR UPDATE', [id])).rows[0];
  return c && eqHex(c.browser_hash, sha(secret)) ? c : null;       // чужая и несуществующая попытки неразличимы
}

export type ResendResult = { status: 'sent'; maskedEmail: string; expiresAt: Date; resendAfterSec: number } | { status: 'wait'; retryAfterSec: number } | { status: 'gone' | 'limit' };
export async function resendAttempt(id: string, secret: string, ip?: string): Promise<ResendResult> {
  const now = authNow();
  const claim = await withTx(async (tx) => {
    const c = await load(tx, id, secret);
    if (!c || c.status !== 'pending' || c.expires_at <= now) return null;
    const since = now.getTime() - new Date(c.last_sent_at).getTime();
    if (since < RESEND_MS) return { wait: Math.ceil((RESEND_MS - since) / 1000) };
    if (c.sends >= MAX_SENDS) return { limit: true as const };
    await sendLimits(ip, c.email);                                  // повторная отправка тратит те же общие лимиты
    await tx.query('UPDATE auth_email_attempts SET last_sent_at=$2 WHERE id=$1', [id, now]);
    return { c, prevSent: c.last_sent_at };
  });
  if (!claim) return { status: 'gone' };
  if ('wait' in claim) return { status: 'wait', retryAfterSec: claim.wait as number };
  if ('limit' in claim) return { status: 'limit' };
  const code = newCode(); const expiresAt = new Date(now.getTime() + CODE_TTL_MS);
  // Восстановление пароля для неизвестного адреса: ответ тот же, письмо не отправляется.
  const skip = claim.c.purpose === 'reset' && !(await q(`SELECT 1 FROM auth_identities WHERE provider='email' AND provider_uid=$1 AND verified_at IS NOT NULL`, [claim.c.email])).length;
  try { if (!skip) await sendMail(mailFor(claim.c.purpose, claim.c.email, code)); }
  catch { await q('UPDATE auth_email_attempts SET last_sent_at=$2 WHERE id=$1', [id, claim.prevSent]); throw new DeliveryError(); }   // старый код остаётся действующим, повтор можно сразу
  // Старый код недействителен с этого момента: хэш заменён, счётчик проверок начат заново (общие лимиты по адресу и IP остаются).
  await q('UPDATE auth_email_attempts SET code_hash=$2, sends=sends+1, checks=0, expires_at=$3 WHERE id=$1 AND status=\'pending\'', [id, codeHash(id, claim.c.email, code), expiresAt]);
  return { status: 'sent', maskedEmail: maskEmail(claim.c.email), expiresAt, resendAfterSec: RESEND_MS / 1000 };
}

export type Principal = { userId: number; sessionId: string };
export type VerifyResult =
  | { status: 'ok'; tokens: SessionTokens; registration: boolean }
  | { status: 'choose'; maskedEmail: string }
  | { status: 'linked' }
  | { status: 'wrong'; left: number }
  | { status: 'expired' | 'failed' | 'gone' | 'denied' | 'taken' | 'already_linked' | 'reauth' | 'blocked' | 'privileged' };
export type Ctx = { ip?: string; userAgent?: string; deviceLabel?: string | null };

const PRIVILEGED = `EXISTS (SELECT 1 FROM user_roles r WHERE r.user_id=$1 AND r.role IN ('admin','moderator'))`;

async function loginExisting(tx: Lock, c: any, userId: number, ctx: Ctx, now: Date): Promise<VerifyResult> {
  // Администраторы и модераторы входят только прежними (более строгими) способами: письмо не открывает привилегированный аккаунт.
  if ((await tx.query(`SELECT ${PRIVILEGED} AS p`, [userId])).rows[0].p) { await tx.query(`UPDATE auth_email_attempts SET status='failed' WHERE id=$1`, [c.id]); await writeAudit(tx as any, userId, 'auth.email_denied', 'user', userId, { reason: 'privileged' }); return { status: 'privileged' }; }
  let tokens: SessionTokens;
  try { tokens = await createSession(userId, { method: 'email_code', deviceLabel: ctx.deviceLabel ?? undefined, ip: ctx.ip, userAgent: ctx.userAgent }, tx as any); }
  catch (e) { if (e instanceof SessionDeniedError) { await tx.query(`UPDATE auth_email_attempts SET status='failed' WHERE id=$1`, [c.id]); return { status: 'blocked' }; } throw e; }
  await tx.query(`UPDATE auth_email_attempts SET status='consumed', consumed_at=$2, session_id=$3, verified_at=COALESCE(verified_at,$2) WHERE id=$1`, [c.id, now, tokens.sessionId]);
  const pending = (await tx.query('SELECT 1 FROM web_registrations w JOIN users u ON u.id=w.user_id WHERE w.user_id=$1 AND w.completed_at IS NULL AND u.phone IS NULL', [userId])).rows.length > 0;
  return { status: 'ok', tokens, registration: pending };
}

export async function verifyAttempt(id: string, secret: string, rawCode: unknown, ctx: Ctx, principal?: Principal | null): Promise<VerifyResult> {
  const pre = await withTx((tx) => load(tx, id, secret));
  if (!pre) return { status: 'gone' };
  await checkLimits(ctx.ip, pre.email);
  const code = typeof rawCode === 'string' ? rawCode.replace(/\s+/g, '') : '';
  return withTx(async (tx): Promise<VerifyResult> => {
    const c = await load(tx, id, secret);
    if (!c) return { status: 'gone' };
    const now = authNow();
    if (c.status === 'verified' && c.purpose === 'login') return c.expires_at > now ? { status: 'choose', maskedEmail: maskEmail(c.email) } : { status: 'expired' };
    if (c.status !== 'pending') return { status: c.status === 'expired' ? 'expired' : c.status === 'failed' ? 'failed' : 'gone' };
    if (c.expires_at <= now) { await tx.query(`UPDATE auth_email_attempts SET status='expired' WHERE id=$1`, [id]); return { status: 'expired' }; }
    if (c.purpose === 'link' && (!principal || principal.userId !== c.link_user_id || principal.sessionId !== c.link_session_id)) return { status: 'denied' };   // чужая сессия/пользователь
    const ok = /^\d{6}$/.test(code) && eqHex(c.code_hash, codeHash(id, c.email, code));
    if (!ok) {
      const checks = c.checks + 1;
      await tx.query(`UPDATE auth_email_attempts SET checks=$2::int, status=CASE WHEN $2::int >= $3::int THEN 'failed' ELSE status END WHERE id=$1`, [id, checks, MAX_CHECKS]);
      return checks >= MAX_CHECKS ? { status: 'failed' } : { status: 'wrong', left: MAX_CHECKS - checks };
    }
    if (c.purpose === 'link') {
      if (!(await hasRecentAuth(c.link_session_id))) return { status: 'reauth' };
      try {
        await linkIdentity(c.link_user_id, 'email', c.email, { verifiedVia: 'email_code' });
      } catch (e) {
        await tx.query(`UPDATE auth_email_attempts SET status='failed' WHERE id=$1`, [id]);
        if (e instanceof IdentityConflictError) return { status: 'taken' };              // чужой адрес не переносится и аккаунты не объединяются
        if (e instanceof ProviderAlreadyLinkedError) return { status: 'already_linked' };
        if (e instanceof UserBlockedError) return { status: 'blocked' };
        throw e;
      }
      await tx.query(`UPDATE auth_email_attempts SET status='consumed', consumed_at=$2, verified_at=$2 WHERE id=$1`, [id, now]);
      return { status: 'linked' };
    }
    const known = (await tx.query(`SELECT user_id FROM auth_identities WHERE provider='email' AND provider_uid=$1 AND verified_at IS NOT NULL`, [c.email])).rows[0];
    if (known) return loginExisting(tx, c, known.user_id, ctx, now);
    await tx.query(`UPDATE auth_email_attempts SET status='verified', verified_at=$2, expires_at=$3 WHERE id=$1`, [id, now, new Date(now.getTime() + CHOOSE_TTL_MS)]);
    return { status: 'choose', maskedEmail: maskEmail(c.email) };
  });
}

/** «Создать аккаунт» после подтверждения незнакомого адреса: пользователь + привязка + незавершённая регистрация + сессия — одной транзакцией. */
export async function createAccountAfterVerify(id: string, secret: string, ctx: Ctx): Promise<VerifyResult> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await withTx(async (tx): Promise<VerifyResult> => {
        const c = await load(tx, id, secret);
        if (!c || c.purpose !== 'login') return { status: 'gone' };
        const now = authNow();
        if (c.status === 'consumed' || c.status === 'cancelled') return { status: 'gone' };
        if (c.status !== 'verified') return { status: 'denied' };
        if (c.expires_at <= now) { await tx.query(`UPDATE auth_email_attempts SET status='expired' WHERE id=$1`, [id]); return { status: 'expired' }; }
        const known = (await tx.query(`SELECT user_id FROM auth_identities WHERE provider='email' AND provider_uid=$1 AND verified_at IS NOT NULL`, [c.email])).rows[0];
        if (known) return loginExisting(tx, c, known.user_id, ctx, now);          // адрес успели привязать к аккаунту: это вход, дубликат не создаётся
        const u = (await tx.query(`INSERT INTO users (name, role) VALUES (NULL,'renter') RETURNING id`)).rows[0];
        const i = (await tx.query(`INSERT INTO auth_identities (user_id, provider, provider_uid, verified_at, verified_via) VALUES ($1,'email',$2,now(),'email_code') RETURNING id`, [u.id, c.email])).rows[0];
        await tx.query('INSERT INTO web_registrations (user_id) VALUES ($1)', [u.id]);
        await writeAudit(tx as any, u.id, 'auth.register', 'user', u.id, { provider: 'email' });
        await writeAudit(tx as any, u.id, 'identity.link', 'identity', i.id, { provider: 'email', via: 'email_code' });
        return loginExisting(tx, c, u.id, ctx, now);
      });
    } catch (e: any) { if (e?.code === '23505' && attempt === 0) continue; throw e; }
  }
  return { status: 'gone' };
}

/** «У меня уже есть аккаунт»: ничего не создаём, попытка закрывается; пользователь входит прежним способом и привязывает почту в кабинете. */
export async function declineExisting(id: string, secret: string): Promise<boolean> {
  return withTx(async (tx) => {
    const c = await load(tx, id, secret);
    if (!c || c.purpose !== 'login' || c.status !== 'verified') return false;
    await tx.query(`UPDATE auth_email_attempts SET status='cancelled' WHERE id=$1`, [id]);
    return true;
  });
}
export async function cancelAttempt(id: string, secret: string): Promise<void> {
  await withTx(async (tx) => {
    const c = await load(tx, id, secret);
    if (c && (c.status === 'pending' || c.status === 'verified')) await tx.query(`UPDATE auth_email_attempts SET status='cancelled' WHERE id=$1`, [id]);
  });
}
