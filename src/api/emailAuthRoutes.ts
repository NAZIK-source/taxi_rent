import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Bot } from 'grammy';
import { config } from '../config.js';
import { q } from '../db.js';
import { clearPollCookie, csrfOk, pollCookiesOf, readPollCookie, setPollCookie, setSessionCookies } from './webAuth.js';
import { notifyAuthEvent } from '../bot/authNotice.js';
import {
  cancelAttempt, CODE_TTL_MS, createAccountAfterVerify, declineExisting, DeliveryError, normalizeEmail, resendAttempt, startAttempt, ThrottledError, verifyAttempt,
} from '../services/emailLogin.js';
import { emailLoginEnabled } from '../services/mailer.js';
import { InvalidIdentityError } from '../services/authErrors.js';
import { completeRegistration, ContactError, NotPendingError, registrationPending } from '../services/registration.js';
import { cancelLogin, completeLink, createChallenge, CHALLENGE_TTL_MS, hasRecentAuth } from '../services/telegramLogin.js';
import { ipKey, throttleHit } from '../services/throttle.js';
import {
  checkCurrentPassword, confirmReset, hasPassword, loginWithPassword, PasswordPolicyError, setPassword, startReset, validatePassword, verifiedEmailOf,
} from '../services/password.js';
import { revokeOtherSessions } from '../services/sessions.js';

type Principal = { userId: number; sessionId: string };
export type EmailRouteDeps = {
  cookieUser: (req: FastifyRequest) => Promise<Principal | null>;
  ctxOf: (req: FastifyRequest) => { ip: string; userAgent: string; deviceLabel: string | null };
  bot?: Bot;
};
const lim = (max: number, timeWindow: string) => ({ config: { rateLimit: { max, timeWindow } } });
const UNAUTH = { error: 'unauthorized' };

/** Вход, регистрация и привязка по email-коду; привязка Telegram из кабинета (обратный путь); обязательный контакт при регистрации. */
export function registerEmailRoutes(app: FastifyInstance, d: EmailRouteDeps) {
  const forbidden = (reply: FastifyReply) => reply.code(403).send({ error: 'forbidden' });
  const throttled = (reply: FastifyReply, e: ThrottledError) => reply.code(429).send({ error: 'rate_limited', retry_after: e.retryAfterSec });
  const unavailable = (reply: FastifyReply) => reply.code(503).send({ error: 'email_auth_unavailable' });

  // Незавершённая регистрация: до ввода контакта кабинет и данные владельца недоступны (403), повторный вход этого не обходит.
  app.addHook('onRequest', async (req, reply) => {
    const url = req.url.split('?')[0];
    if (!url.startsWith('/api/web/me') || url.startsWith('/api/web/me/registration')) return;
    const p = await d.cookieUser(req);
    if (p && await registrationPending(p.userId)) return reply.code(403).send({ error: 'registration_incomplete' });
  });

  app.get('/api/web/auth/options', lim(120, '1 minute'), async () => ({ telegram: !!config.botToken && !!config.botUsername, email: emailLoginEnabled(), password: emailLoginEnabled() }));

  // ───── вход / регистрация ─────
  app.post('/api/web/auth/email/start', lim(30, '1 minute'), async (req, reply) => {
    if (!csrfOk(req)) return forbidden(reply);
    if (!emailLoginEnabled()) return unavailable(reply);
    let email: string;
    try { email = normalizeEmail((req.body as any)?.email); } catch (e) { if (e instanceof InvalidIdentityError) return reply.code(422).send({ error: 'invalid', field: 'email', message: e.message }); throw e; }
    for (const prev of pollCookiesOf(req)) { await cancelAttempt(prev.id, prev.secret).catch(() => {}); await cancelLogin(prev.id, prev.secret).catch(() => {}); clearPollCookie(reply, prev.id); }
    try {
      const s = await startAttempt({ email, purpose: 'login', ip: req.ip });
      setPollCookie(reply, s.id, s.browserSecret, Math.floor((CODE_TTL_MS * 3) / 1000));
      return reply.code(201).send({ attempt_id: s.id, masked_email: s.maskedEmail, expires_in: Math.floor(CODE_TTL_MS / 1000), resend_after: s.resendAfterSec });
    } catch (e) {
      if (e instanceof ThrottledError) return throttled(reply, e);
      if (e instanceof DeliveryError) return reply.code(502).send({ error: 'delivery_failed' });       // ложного успеха нет
      throw e;
    }
  });

  const attemptCookie = (req: FastifyRequest) => readPollCookie(req, String((req.params as any).id));

  app.post('/api/web/auth/email/:id/resend', lim(30, '1 minute'), async (req, reply) => {
    if (!csrfOk(req)) return forbidden(reply);
    if (!emailLoginEnabled()) return unavailable(reply);
    const pc = attemptCookie(req); if (!pc) return reply.code(404).send({ status: 'gone' });
    try {
      const r = await resendAttempt(pc.id, pc.secret, req.ip);
      if (r.status === 'sent') return { masked_email: r.maskedEmail, expires_in: Math.floor(CODE_TTL_MS / 1000), resend_after: r.resendAfterSec };
      if (r.status === 'wait') return reply.code(429).send({ error: 'too_soon', retry_after: r.retryAfterSec });
      if (r.status === 'limit') return reply.code(429).send({ error: 'resend_limit' });
      clearPollCookie(reply, pc.id); return reply.code(404).send({ status: 'gone' });
    } catch (e) {
      if (e instanceof ThrottledError) return throttled(reply, e);
      if (e instanceof DeliveryError) return reply.code(502).send({ error: 'delivery_failed' });
      throw e;
    }
  });

  app.post('/api/web/auth/email/:id/verify', lim(60, '1 minute'), async (req, reply) => {
    if (!csrfOk(req)) return forbidden(reply);
    const pc = attemptCookie(req); if (!pc) return reply.code(404).send({ status: 'gone' });
    const principal = await d.cookieUser(req);                                // нужен только для привязки: попытка привязана к пользователю и сессии
    try {
      const r = await verifyAttempt(pc.id, pc.secret, (req.body as any)?.code, d.ctxOf(req), principal);
      switch (r.status) {
        case 'ok': setSessionCookies(reply, r.tokens); clearPollCookie(reply, pc.id); return { status: 'ok', registration: r.registration ? 'pending' : null };
        case 'choose': return { status: 'choose', masked_email: r.maskedEmail };
        case 'linked': clearPollCookie(reply, pc.id); return { status: 'linked' };
        case 'wrong': return reply.code(422).send({ status: 'wrong', attempts_left: r.left });
        case 'expired': clearPollCookie(reply, pc.id); return reply.code(410).send({ status: 'expired' });
        case 'privileged': clearPollCookie(reply, pc.id); return reply.code(403).send({ status: 'privileged' });      // адрес уже подтверждён владельцем ящика: объясняем, как войти
        case 'failed': case 'blocked': clearPollCookie(reply, pc.id); return reply.code(403).send({ status: 'failed' });     // причина не раскрывается
        case 'taken': clearPollCookie(reply, pc.id); return reply.code(409).send({ status: 'taken' });
        case 'already_linked': clearPollCookie(reply, pc.id); return reply.code(409).send({ status: 'already_linked' });
        case 'reauth': return reply.code(403).send({ status: 'reauth_required' });
        default: return reply.code(404).send({ status: 'gone' });           // gone, denied (чужая сессия)
      }
    } catch (e) { if (e instanceof ThrottledError) return throttled(reply, e); throw e; }
  });

  app.post('/api/web/auth/email/:id/create', lim(20, '1 minute'), async (req, reply) => {
    if (!csrfOk(req)) return forbidden(reply);
    const pc = attemptCookie(req); if (!pc) return reply.code(404).send({ status: 'gone' });
    const r = await createAccountAfterVerify(pc.id, pc.secret, d.ctxOf(req));
    if (r.status === 'ok') { setSessionCookies(reply, r.tokens); clearPollCookie(reply, pc.id); return { status: 'ok', registration: r.registration ? 'pending' : null }; }
    if (r.status === 'expired') { clearPollCookie(reply, pc.id); return reply.code(410).send({ status: 'expired' }); }
    if (r.status === 'privileged') { clearPollCookie(reply, pc.id); return reply.code(403).send({ status: 'privileged' }); }
    if (r.status === 'blocked' || r.status === 'failed') { clearPollCookie(reply, pc.id); return reply.code(403).send({ status: 'failed' }); }
    return reply.code(404).send({ status: 'gone' });
  });

  app.post('/api/web/auth/email/:id/existing', lim(20, '1 minute'), async (req, reply) => {
    if (!csrfOk(req)) return forbidden(reply);
    const pc = attemptCookie(req); if (!pc) return reply.code(404).send({ status: 'gone' });
    const ok = await declineExisting(pc.id, pc.secret);
    clearPollCookie(reply, pc.id);
    return ok ? { ok: true } : reply.code(404).send({ status: 'gone' });
  });

  app.post('/api/web/auth/email/:id/cancel', lim(60, '1 minute'), async (req, reply) => {
    if (!csrfOk(req)) return forbidden(reply);
    const pc = attemptCookie(req); if (!pc) return { ok: true };
    clearPollCookie(reply, pc.id); await cancelAttempt(pc.id, pc.secret);
    return { ok: true };
  });


  // ───── вход по паролю и восстановление пароля ─────
  app.post('/api/web/auth/password/login', lim(30, '1 minute'), async (req, reply) => {
    if (!csrfOk(req)) return forbidden(reply);
    if (!emailLoginEnabled()) return unavailable(reply);
    const b = (req.body ?? {}) as any;
    try {
      const r = await loginWithPassword(b.email, b.password, d.ctxOf(req));
      if (r.status === 'ok') { setSessionCookies(reply, r.tokens); return { status: 'ok', registration: (await registrationPending(r.userId)) ? 'pending' : null }; }
      if (r.status === 'privileged') return reply.code(403).send({ status: 'privileged' });
      if (r.status === 'blocked') return reply.code(403).send({ status: 'failed' });
      return reply.code(401).send({ status: 'invalid' });                  // неверный пароль, нет аккаунта и «нет пароля» неразличимы
    } catch (e) { if (e instanceof ThrottledError) return throttled(reply, e); throw e; }
  });

  app.post('/api/web/auth/password/reset/start', lim(20, '1 minute'), async (req, reply) => {
    if (!csrfOk(req)) return forbidden(reply);
    if (!emailLoginEnabled()) return unavailable(reply);
    let email: string;
    try { email = normalizeEmail((req.body as any)?.email); } catch (e) { if (e instanceof InvalidIdentityError) return reply.code(422).send({ error: 'invalid', field: 'email', message: e.message }); throw e; }
    for (const prev of pollCookiesOf(req)) { await cancelAttempt(prev.id, prev.secret).catch(() => {}); clearPollCookie(reply, prev.id); }
    try {
      const s = await startReset(email, req.ip);
      setPollCookie(reply, s.id, s.browserSecret, Math.floor((CODE_TTL_MS * 3) / 1000));
      return reply.code(201).send({ attempt_id: s.id, masked_email: s.maskedEmail, expires_in: Math.floor(CODE_TTL_MS / 1000), resend_after: s.resendAfterSec });
    } catch (e) {
      if (e instanceof ThrottledError) return throttled(reply, e);
      if (e instanceof DeliveryError) return reply.code(502).send({ error: 'delivery_failed' });
      throw e;
    }
  });

  app.post('/api/web/auth/password/reset/:id/confirm', lim(30, '1 minute'), async (req, reply) => {
    if (!csrfOk(req)) return forbidden(reply);
    if (!emailLoginEnabled()) return unavailable(reply);
    const pc = attemptCookie(req); if (!pc) return reply.code(404).send({ status: 'gone' });
    const b = (req.body ?? {}) as any;
    try {
      const r = await confirmReset(pc.id, pc.secret, b.code, b.password, d.ctxOf(req));
      switch (r.status) {
        case 'ok': clearPollCookie(reply, pc.id); setSessionCookies(reply, r.tokens); return { status: 'ok', registration: (await registrationPending(r.userId)) ? 'pending' : null };
        case 'wrong': return reply.code(422).send({ status: 'wrong', attempts_left: r.left });
        case 'weak': return reply.code(422).send({ status: 'weak', message: r.message });
        case 'expired': clearPollCookie(reply, pc.id); return reply.code(410).send({ status: 'expired' });
        case 'privileged': clearPollCookie(reply, pc.id); return reply.code(403).send({ status: 'privileged' });
        case 'failed': case 'blocked': clearPollCookie(reply, pc.id); return reply.code(403).send({ status: 'failed' });
        default: return reply.code(404).send({ status: 'gone' });
      }
    } catch (e) { if (e instanceof ThrottledError) return throttled(reply, e); throw e; }
  });

  // Установка/смена пароля. Путь вне /api/web/me: пароль можно предложить сразу после регистрации, до ввода контакта.
  // Первый пароль — только при свежем входе в этой сессии; смена — по текущему паролю. Почта аккаунта должна быть подтверждена.
  app.post('/api/web/auth/password/set', lim(20, '1 minute'), async (req, reply) => {
    if (!csrfOk(req)) return forbidden(reply);
    const p = await d.cookieUser(req);
    if (!p) return reply.code(401).send(UNAUTH);
    const email = await verifiedEmailOf(p.userId);
    if (!email) return reply.code(409).send({ error: 'email_required' });
    if ((await q(`SELECT 1 FROM user_roles WHERE user_id=$1 AND role IN ('admin','moderator')`, [p.userId])).length) return reply.code(403).send({ status: 'privileged' });   // пароль для админов/модераторов не заводится
    const b = (req.body ?? {}) as any;
    try {
    if (await hasPassword(p.userId)) {
      const key = 'pw-chg:' + p.userId;
      if (await throttleHit(key + ':chk', 0 + 3_600_000) > 10) return reply.code(429).send({ error: 'rate_limited' });
      if (!(await checkCurrentPassword(p.userId, b.current_password))) return reply.code(403).send({ error: 'wrong_current' });
    } else if (!(await hasRecentAuth(p.sessionId))) return reply.code(403).send({ error: 'reauth_required' });
    let pw: string;
    try { pw = validatePassword(b.password, email); } catch (e) { if (e instanceof PasswordPolicyError) return reply.code(422).send({ error: 'weak', message: e.message }); throw e; }
    const status = await setPassword(p.userId, pw);
    if (status === 'changed') await revokeOtherSessions(p.userId, p.sessionId);   // смена пароля закрывает остальные устройства, текущее остаётся
    return { status };
    } catch (e) { if (e instanceof ThrottledError) return throttled(reply, e); throw e; }
  });

  // ───── привязка способов из кабинета: свежий вход в этой сессии + подтверждение нового способа ─────
  const linkPrincipal = async (req: FastifyRequest, reply: FastifyReply): Promise<Principal | null> => {
    if (!csrfOk(req)) { forbidden(reply); return null; }
    const p = await d.cookieUser(req);
    if (!p) { reply.code(401).send(UNAUTH); return null; }
    if (await registrationPending(p.userId)) { reply.code(403).send({ error: 'registration_incomplete' }); return null; }
    if (!(await hasRecentAuth(p.sessionId))) { reply.code(403).send({ error: 'reauth_required' }); return null; }
    return p;
  };
  const has = async (userId: number, provider: 'email' | 'telegram') => (await q('SELECT 1 FROM auth_identities WHERE user_id=$1 AND provider=$2 AND verified_at IS NOT NULL', [userId, provider])).length > 0;

  app.post('/api/web/auth/email/link/start', lim(20, '1 minute'), async (req, reply) => {
    const p = await linkPrincipal(req, reply); if (!p) return;
    if (!emailLoginEnabled()) return unavailable(reply);
    if (await has(p.userId, 'email')) return reply.code(409).send({ error: 'already_linked' });
    let email: string;
    try { email = normalizeEmail((req.body as any)?.email); } catch (e) { if (e instanceof InvalidIdentityError) return reply.code(422).send({ error: 'invalid', field: 'email', message: e.message }); throw e; }
    for (const prev of pollCookiesOf(req)) { await cancelAttempt(prev.id, prev.secret).catch(() => {}); clearPollCookie(reply, prev.id); }
    try {
      const s = await startAttempt({ email, purpose: 'link', ip: req.ip, link: { userId: p.userId, sessionId: p.sessionId } });
      setPollCookie(reply, s.id, s.browserSecret, Math.floor((CODE_TTL_MS * 3) / 1000));
      return reply.code(201).send({ attempt_id: s.id, masked_email: s.maskedEmail, expires_in: Math.floor(CODE_TTL_MS / 1000), resend_after: s.resendAfterSec });
    } catch (e) {
      if (e instanceof ThrottledError) return throttled(reply, e);
      if (e instanceof DeliveryError) return reply.code(502).send({ error: 'delivery_failed' });
      throw e;
    }
  });

  // Обратный путь: владелец аккаунта, созданного по email, подключает Telegram. Подтверждение — число в боте (как при входе).
  app.post('/api/web/auth/telegram/link/start', lim(20, '1 minute'), async (req, reply) => {
    const p = await linkPrincipal(req, reply); if (!p) return;
    if (!config.botToken || !config.botUsername) return reply.code(503).send({ error: 'telegram_auth_unavailable' });
    if (await has(p.userId, 'telegram')) return reply.code(409).send({ error: 'already_linked' });
    if ((await throttleHit(ipKey('webtglink', req.ip), 10 * 60_000)) > 10) return reply.code(429).send({ error: 'rate_limited' });
    for (const prev of pollCookiesOf(req)) { await cancelLogin(prev.id, prev.secret, 'link').catch(() => {}); await cancelLogin(prev.id, prev.secret).catch(() => {}); clearPollCookie(reply, prev.id); }
    const c = await createChallenge('link', { linkUserId: p.userId, ip: req.ip, userAgent: String(req.headers['user-agent'] ?? '') });
    setPollCookie(reply, c.id, c.pollSecret, Math.floor(CHALLENGE_TTL_MS / 1000) + 60);
    return reply.code(201).send({ challenge_id: c.id, deep_link: `https://t.me/${config.botUsername}?start=${c.startToken}`, match_number: c.matchNumber, expires_in: Math.floor(CHALLENGE_TTL_MS / 1000), poll_interval: 2 });
  });
  app.post('/api/web/auth/telegram/link/:id/poll', lim(120, '1 minute'), async (req, reply) => {
    if (!csrfOk(req)) return forbidden(reply);
    const p = await d.cookieUser(req); if (!p) return reply.code(401).send(UNAUTH);
    const pc = attemptCookie(req); if (!pc) return reply.code(404).send({ status: 'gone' });
    const r = await completeLink(pc.id, pc.secret, p.userId);
    switch (r.status) {
      case 'ok': clearPollCookie(reply, pc.id); if (r.notice) void notifyAuthEvent(d.bot?.api, 'link', r.notice); return { status: 'ok' };
      case 'pending': return { status: 'pending' };
      case 'denied': case 'expired': clearPollCookie(reply, pc.id); return { status: r.status };
      case 'conflict': case 'provider_already_linked': clearPollCookie(reply, pc.id); return reply.code(409).send({ status: r.status });
      case 'blocked': clearPollCookie(reply, pc.id); return reply.code(403).send({ status: 'failed' });
      default: return reply.code(404).send({ status: 'gone' });
    }
  });

  app.post('/api/web/auth/telegram/link/:id/cancel', lim(60, '1 minute'), async (req, reply) => {
    if (!csrfOk(req)) return forbidden(reply);
    const p = await d.cookieUser(req); if (!p) return reply.code(401).send(UNAUTH);
    const pc = attemptCookie(req); if (!pc) return { ok: true };
    await cancelLogin(pc.id, pc.secret, 'link').catch(() => {}); clearPollCookie(reply, pc.id);
    return { ok: true };
  });

  // ───── обязательный контакт ─────
  app.get('/api/web/me/registration', lim(120, '1 minute'), async (req, reply) => {
    const p = await d.cookieUser(req); if (!p) return reply.code(401).send(UNAUTH);
    return { pending: await registrationPending(p.userId) };
  });
  app.post('/api/web/me/registration/contact', lim(20, '1 minute'), async (req, reply) => {
    if (!csrfOk(req)) return forbidden(reply);
    const p = await d.cookieUser(req); if (!p) return reply.code(401).send(UNAUTH);
    try { await completeRegistration(p.userId, (req.body as any)?.phone); }
    catch (e) {
      if (e instanceof ContactError) return reply.code(422).send({ error: 'invalid', field: 'phone', message: e.message });
      if (e instanceof NotPendingError) return reply.code(409).send({ error: 'not_pending' });
      throw e;
    }
    return { ok: true };
  });
}
