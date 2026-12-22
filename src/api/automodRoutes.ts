import type { FastifyInstance } from 'fastify';
import type { Bot } from 'grammy';
import { z } from 'zod';
import { q } from '../db.js';
import { config } from '../config.js';
import { getPhoto } from '../services/listings.js';
import { approveListing, rejectListing, listPending, PhotosUnavailableError } from '../services/moderation.js';
import { listAutoDecisions, overrideAutoDecision, OverrideError, recheckListing } from '../services/automod.js';
import { verifyAccessToken } from '../services/jwt.js';
import { loadSessionPrincipal } from '../services/sessions.js';
import { cookiesOf, COOKIE, csrfOk } from './webAuth.js';
import { sendTelegramPhoto } from './server.js';

/**
 * Веб-админка модерации (страница /admin/moderation/): очередь «на модерации» с решением бота и причинами, ручное одобрение/отклонение,
 * журнал решений бота и их отмена. Только роль admin (cookie-сессия, CSRF как у остальных /api/web/admin/*). Вся логика — существующие
 * approveListing / rejectListing / overrideAutoDecision, тот же путь, что у Telegram и Bearer-API.
 */
export async function automodWebRoutes(app: FastifyInstance, opts: { bot?: Bot }) {
  app.addHook('onRequest', async (req, reply) => {
    reply.header('cache-control', 'private, no-store');
    if (req.method !== 'GET' && !csrfOk(req)) return reply.code(403).send({ error: 'forbidden' });
    const at = cookiesOf(req)[COOKIE.access];
    const v = at ? await verifyAccessToken(at) : null;
    const p = v?.ok ? await loadSessionPrincipal(v.claims.userId, v.claims.sessionId) : null;
    if (!p) return reply.code(401).send({ error: 'unauthorized' });
    if (!p.roles.includes('admin')) return reply.code(403).send({ error: 'forbidden' });
    req.auth = { userId: p.userId, roles: p.roles, via: 'jwt', sessionId: p.sessionId };
  });
  const idOf = (req: any) => z.coerce.number().int().positive().parse(req.params.id);
  const adminId = (req: any) => req.auth!.userId as number;

  app.get('/api/web/admin/moderation', async () => {
    const pending = await listPending(50) as any[];
    const ids = pending.map((p) => Number(p.id));
    const last = ids.length ? await q<any>(
      `SELECT DISTINCT ON (listing_id) listing_id, decision, mode, reasons FROM listing_automod WHERE listing_id = ANY($1::bigint[]) ORDER BY listing_id, id DESC`, [ids]) : [];
    const by = new Map(last.map((r) => [Number(r.listing_id), r]));
    return {
      mode: config.automodMode,
      pending: pending.map((p) => ({ ...p, auto: by.get(Number(p.id)) ? { decision: by.get(Number(p.id)).decision, reasons: by.get(Number(p.id)).reasons } : null })),
      recent: await listAutoDecisions(undefined, 30),
    };
  });
  app.get('/api/web/admin/moderation/photos/:id', async (req, reply) => sendTelegramPhoto(opts.bot, await getPhoto(idOf(req), true), reply, false));

  app.post('/api/web/admin/moderation/:id/approve', async (req, reply) => {
    try { return (await approveListing(idOf(req), adminId(req), opts.bot?.api)) ? { ok: true } : reply.code(404).send({ error: 'Не на модерации' }); }
    catch (e) {
      if (e instanceof PhotosUnavailableError) return reply.code(409).send({ error: 'photos_unavailable', message: 'Часть фото не открывается — одобрить нельзя' });
      throw e;
    }
  });
  app.post('/api/web/admin/moderation/:id/reject', async (req, reply) => {
    const { reason } = z.object({ reason: z.string().trim().min(3).max(500) }).parse(req.body);
    return (await rejectListing(idOf(req), adminId(req), reason, opts.bot?.api)) ? { ok: true } : reply.code(404).send({ error: 'Не на модерации' });
  });
  // Перепроверка правилами (без действий над объявлением; результат пишется в журнал как пробный)
  app.post('/api/web/admin/moderation/:id/check', async (req, reply) => {
    const v = await recheckListing(idOf(req));
    return v ? { decision: v.decision, reasons: v.reasons } : reply.code(404).send({ error: 'Не найдено' });
  });
  app.post('/api/web/admin/moderation/:id/automod-override', async (req, reply) => {
    const { action } = z.object({ action: z.enum(['approve', 'revoke']) }).parse(req.body);
    try { return { ok: true, ...(await overrideAutoDecision(idOf(req), adminId(req), action, opts.bot?.api)) }; }
    catch (e) { if (e instanceof OverrideError) return reply.code(e.code === 'notfound' ? 404 : 409).send({ error: e.code, message: e.message }); throw e; }
  });
}
