import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { config } from '../config.js';
import type { Bot } from 'grammy';
import { FailureLimiter } from './authGuard.js';
import { describeClient } from '../services/clientContext.js';
import { notifyAuthEvent } from '../bot/authNotice.js';
import { tokenBody } from './authRoutes.js';
import { LastIdentityError } from '../services/authErrors.js';
import { unlinkIdentity } from '../services/authIdentities.js';
import { ipKey, throttleCount, throttleHit } from '../services/throttle.js';
import { verifyMiniApp, verifyWidget, type VerifyResult } from '../services/telegramAuth.js';
import {
  CHALLENGE_TTL_MS, completeLink, createChallenge, hasRecentAuth, linkWithPayload, loginWithPayload, pollLogin,
} from '../services/telegramLogin.js';

const lim = (max: number, timeWindow: string) => ({ config: { rateLimit: { max, timeWindow } } });
const AUTH_FAILED = { error: 'auth_failed' };           // единый ответ на любую неудачу входа: причина и существование аккаунта не раскрываются
const FAIL_LIMIT = 20, FAIL_WINDOW = 15 * 60_000;
const PollBody = z.object({ poll_secret: z.string().min(20).max(100) });
const WidgetBody = z.record(z.string(), z.union([z.string(), z.number()]));
const MiniAppBody = z.object({ init_data: z.string().min(10).max(8192) });

/**
 * Вход и привязка Telegram. Все три способа входа выдают сессию через createSession (этап 1.3): токены, refresh, logout — общие.
 * Защита от перебора и спама — счётчики в БД (общие для экземпляров сервиса).
 */
export async function registerTelegramAuthRoutes(app: FastifyInstance, needAuth: { preHandler: any }, _failures: FailureLimiter, bot?: Bot) {
  // Подпись сессии/устройства определяет сервер (User-Agent/IP); свободная метка устройства от клиента игнорируется.
  const ctxOf = (req: FastifyRequest) => { const ua = String(req.headers['user-agent'] ?? ''); return { ip: req.ip, userAgent: ua, deviceLabel: describeClient(ua, req.ip).summary }; };
  const failKey = (req: FastifyRequest) => ipKey('tgfail', req.ip);
  const tooMany = async (req: FastifyRequest) => (await throttleCount(failKey(req), FAIL_WINDOW)) >= FAIL_LIMIT;
  const noteFail = (req: FastifyRequest) => throttleHit(failKey(req), FAIL_WINDOW);
  const uid = (req: FastifyRequest) => req.auth!.userId;
  const sid = (req: FastifyRequest) => req.auth!.sessionId!;
  const unavailable = (reply: FastifyReply) => reply.code(503).send({ error: 'telegram_auth_unavailable' });
  const botReady = () => !!config.botToken;
  const linkable = () => !!config.botToken && !!config.botUsername;
  const challengeBody = (c: Awaited<ReturnType<typeof createChallenge>>) => ({
    challenge_id: c.id, deep_link: `https://t.me/${config.botUsername}?start=${c.startToken}`, poll_secret: c.pollSecret,
    match_number: c.matchNumber, expires_at: c.expiresAt, expires_in: Math.floor(CHALLENGE_TTL_MS / 1000), poll_interval: 2,
  });
  const stepUp = async (req: FastifyRequest, reply: FastifyReply) => {
    if (await hasRecentAuth(sid(req))) return true;
    reply.code(403).send({ error: 'step_up_required' });
    return false;
  };

  // ───── Вход: deep-link challenge через бота ─────
  app.post('/api/auth/telegram/challenge', lim(30, '1 minute'), async (req, reply) => {
    if (!linkable()) return unavailable(reply);
    if ((await throttleHit(ipKey('chal', req.ip), 10 * 60_000)) > 10) return reply.code(429).send({ error: 'Слишком много запросов' });
    const c = await createChallenge('login', { ip: req.ip, userAgent: String(req.headers['user-agent'] ?? '') });
    return reply.code(201).send(challengeBody(c));
  });

  app.post('/api/auth/telegram/challenge/:id/poll', lim(90, '1 minute'), async (req, reply) => {
    if (await tooMany(req)) return reply.code(429).send({ error: 'Слишком много неудачных попыток' });
    const b = PollBody.safeParse(req.body);
    if (!b.success) { await noteFail(req); return reply.code(404).send({ error: 'not_found' }); }
    const r = await pollLogin((req.params as any).id, b.data.poll_secret, ctxOf(req));
    switch (r.status) {
      case 'ok':
        if (r.notice && !r.replayed) void notifyAuthEvent(bot?.api, 'login', r.notice);   // уведомление владельцу Telegram-аккаунта; на вход не влияет
        return { status: 'ok', ...tokenBody(r.tokens) };
      case 'pending': case 'denied': case 'expired': return { status: r.status };
      case 'failed': return reply.code(401).send(AUTH_FAILED);
      default: await noteFail(req); return reply.code(404).send({ error: 'not_found' });
    }
  });

  // ───── Вход: Login Widget и Mini App ─────
  const payloadLogin = (verify: (body: unknown) => VerifyResult, parse: (body: unknown) => { ok: boolean }) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      if (!botReady()) return unavailable(reply);
      if (await tooMany(req)) return reply.code(429).send({ error: 'Слишком много неудачных попыток' });
      const p = parse(req.body);
      const v = p.ok ? verify(req.body) : null;
      if (!v || !v.ok) { await noteFail(req); return reply.code(401).send(AUTH_FAILED); }
      const r = await loginWithPayload(v.payload, ctxOf(req));
      if (!r.ok) { await noteFail(req); return reply.code(401).send(AUTH_FAILED); }
      return tokenBody(r.tokens);
    };
  app.post('/api/auth/telegram/widget', lim(30, '1 minute'), payloadLogin(
    (b) => verifyWidget(b as Record<string, unknown>, config.botToken), (b) => ({ ok: WidgetBody.safeParse(b).success })));
  app.post('/api/auth/telegram/miniapp', lim(30, '1 minute'), payloadLogin(
    (b) => verifyMiniApp((b as any).init_data, config.botToken), (b) => ({ ok: MiniAppBody.safeParse(b).success })));

  // ───── Привязка Telegram к текущему аккаунту: только из действующей JWT-сессии со свежим входом ─────
  app.post('/api/auth/telegram/link/challenge', { ...needAuth, ...lim(20, '1 minute') }, async (req, reply) => {
    if (!linkable()) return unavailable(reply);
    if (!(await stepUp(req, reply))) return;
    if ((await throttleHit(`linkchal:${uid(req)}`, 10 * 60_000)) > 10) return reply.code(429).send({ error: 'Слишком много запросов' });
    const c = await createChallenge('link', { linkUserId: uid(req), ip: req.ip, userAgent: String(req.headers['user-agent'] ?? '') });
    return reply.code(201).send(challengeBody(c));
  });

  const linkFailure = (reply: FastifyReply, reason: string) => {
    if (reason === 'conflict') return reply.code(409).send({ error: 'identity_conflict' });
    if (reason === 'provider_already_linked') return reply.code(409).send({ error: 'provider_already_linked' });
    if (reason === 'blocked') return reply.code(403).send({ error: 'Недостаточно прав' });
    return reply.code(400).send({ error: 'invalid_payload' });
  };

  app.post('/api/auth/telegram/link/challenge/:id/complete', { ...needAuth, ...lim(90, '1 minute') }, async (req, reply) => {
    if (!(await stepUp(req, reply))) return;
    if (await tooMany(req)) return reply.code(429).send({ error: 'Слишком много неудачных попыток' });
    const b = PollBody.safeParse(req.body);
    if (!b.success) { await noteFail(req); return reply.code(404).send({ error: 'not_found' }); }
    const r = await completeLink((req.params as any).id, b.data.poll_secret, uid(req));
    switch (r.status) {
      case 'ok':
        if (r.notice) void notifyAuthEvent(bot?.api, 'link', r.notice);
        return { status: 'ok', linked: true };
      case 'pending': case 'denied': case 'expired': return { status: r.status };
      case 'not_found': await noteFail(req); return reply.code(404).send({ error: 'not_found' });
      default: return linkFailure(reply, r.status);
    }
  });

  const payloadLink = (verify: (body: unknown) => VerifyResult, shape: z.ZodTypeAny) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      if (!botReady()) return unavailable(reply);
      if (!(await stepUp(req, reply))) return;
      if (await tooMany(req)) return reply.code(429).send({ error: 'Слишком много неудачных попыток' });
      const v = shape.safeParse(req.body).success ? verify(req.body) : null;
      if (!v || !v.ok) { await noteFail(req); return reply.code(400).send({ error: 'invalid_payload' }); }
      const r = await linkWithPayload(v.payload, uid(req));
      if (!r.ok) { if (r.reason === 'replay') await noteFail(req); return linkFailure(reply, r.reason); }
      return { status: 'ok', linked: true };
    };
  app.post('/api/auth/telegram/link/widget', { ...needAuth, ...lim(20, '1 minute') }, payloadLink((b) => verifyWidget(b as Record<string, unknown>, config.botToken), WidgetBody));
  app.post('/api/auth/telegram/link/miniapp', { ...needAuth, ...lim(20, '1 minute') }, payloadLink((b) => verifyMiniApp((b as any).init_data, config.botToken), MiniAppBody));

  // Отвязка: тоже только со свежим входом; последний подтверждённый способ входа отвязать нельзя (триггер БД).
  app.delete('/api/auth/identities/telegram', { ...needAuth, ...lim(10, '1 minute') }, async (req, reply) => {
    if (!(await stepUp(req, reply))) return;
    try {
      return (await unlinkIdentity(uid(req), 'telegram', uid(req))) ? { ok: true } : reply.code(404).send({ error: 'not_found' });
    } catch (e) {
      if (e instanceof LastIdentityError) return reply.code(409).send({ error: 'last_identity' });
      throw e;
    }
  });
}
