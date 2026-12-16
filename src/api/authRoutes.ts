import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Bot } from 'grammy';
import { z } from 'zod';
import { FailureLimiter, authenticate } from './authGuard.js';
import { listIdentities } from '../services/authIdentities.js';
import { listSessions, refreshSession, revokeAllSessions, revokeByRefreshToken, revokeSession } from '../services/sessions.js';
import { q } from '../db.js';
import { registerTelegramAuthRoutes } from './telegramAuthRoutes.js';

const lim = (max: number, timeWindow: string) => ({ config: { rateLimit: { max, timeWindow } } });
const RefreshBody = z.object({ refresh_token: z.string().min(10).max(200), request_id: z.string().uuid() });
const LogoutBody = z.object({ refresh_token: z.string().min(10).max(200).optional() }).optional();
export const tokenBody = (t: { accessToken: string; accessExpiresIn: number; refreshToken: string; refreshExpiresAt: Date; sessionExpiresAt: Date; sessionId: string }) =>
  ({ token_type: 'Bearer', access_token: t.accessToken, expires_in: t.accessExpiresIn, refresh_token: t.refreshToken, refresh_expires_at: t.refreshExpiresAt, session_expires_at: t.sessionExpiresAt, session_id: t.sessionId });
const INVALID = { error: 'invalid_token' };           // единый ответ на любую неудачу обновления

/**
 * API сессий. Ответы с токенами не кэшируются; токены не пишутся в логи (логгер выключен, тела запросов не логируются);
 * для обновления любая причина отказа (неизвестный, истёкший, отозванный, повторно использованный токен) возвращается одинаково.
 */
export async function registerAuthRoutes(app: FastifyInstance, opts: { bot?: Bot } = {}) {
  const failures = new FailureLimiter();
  const needAuth = { preHandler: authenticate(failures, { jwtOnly: true }) };
  const sid = (req: FastifyRequest) => req.auth!.sessionId!;
  const uid = (req: FastifyRequest) => req.auth!.userId;

  app.addHook('onSend', async (_req, reply) => { reply.header('Cache-Control', 'no-store'); });

  // Обновление: Access Token не нужен (он мог истечь). Защита от перебора — лимит по IP и счётчик неудач.
  app.post('/api/auth/refresh', lim(30, '1 minute'), async (req, reply) => {
    if (failures.blocked(req.ip)) return reply.code(429).send({ error: 'Слишком много неудачных попыток' });
    const b = RefreshBody.safeParse(req.body);
    if (!b.success) { failures.fail(req.ip); return reply.code(401).send(INVALID); }
    const r = await refreshSession(b.data.refresh_token, b.data.request_id);
    if (!r.ok) { failures.fail(req.ip); return reply.code(401).send(INVALID); }
    failures.ok(req.ip);
    const t = r.tokens;
    return tokenBody(t);
  });

  // Выход из текущей сессии. Если Access Token уже истёк — можно передать refresh_token в теле.
  app.post('/api/auth/logout', lim(30, '1 minute'), async (req, reply) => {
    if (req.headers.authorization) {
      await needAuth.preHandler(req, reply);
      if (reply.sent) return;
      await revokeSession(uid(req), sid(req), 'logout');
      return { ok: true };
    }
    const b = LogoutBody.safeParse(req.body);
    if (!b.success || !b.data?.refresh_token) { failures.fail(req.ip); return reply.code(401).send({ error: 'Нет доступа' }); }
    await revokeByRefreshToken(b.data.refresh_token);
    return { ok: true };                                   // одинаковый ответ для известного и неизвестного токена
  });

  app.post('/api/auth/logout-all', { ...needAuth, ...lim(10, '1 minute') }, async (req) => ({ ok: true, revoked: await revokeAllSessions(uid(req)) }));

  app.get('/api/auth/sessions', needAuth, async (req) => ({ items: await listSessions(uid(req), sid(req)) }));

  // Чужая и несуществующая сессия неотличимы: 404 в обоих случаях.
  app.delete('/api/auth/sessions/:id', { ...needAuth, ...lim(30, '1 minute') }, async (req, reply) => {
    const { id } = req.params as { id: string };
    return (await revokeSession(uid(req), id, 'revoked_by_user')) ? { ok: true } : reply.code(404).send({ error: 'Не найдено' });
  });

  app.get('/api/me', needAuth, async (req) => {
    const u = (await q('SELECT id, name, phone, created_at FROM users WHERE id=$1', [uid(req)]))[0];
    const ids = await listIdentities(uid(req));
    return {
      id: u.id, name: u.name, phone: u.phone, created_at: u.created_at,
      roles: req.auth!.roles,                                                    // из user_roles на этом запросе, не из токена
      identities: ids.map((i) => ({ provider: i.provider, uid: i.provider_uid, verified: !!i.verified_at })),
      session: { id: sid(req) },
    };
  });

  await registerTelegramAuthRoutes(app, needAuth, failures, opts.bot);
}
