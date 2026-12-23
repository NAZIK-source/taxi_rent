import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { verifyAccessToken } from '../services/jwt.js';
import { loadSessionPrincipal } from '../services/sessions.js';
import { COOKIE, cookiesOf } from './webAuth.js';
import { getStats, GROUP_TITLE, StatsQuery, toXlsx } from '../services/listingStats.js';

/** Отчёт JSON или .xlsx. ownerId берётся только из сессии; из запроса он не читается. */
export async function sendStats(req: FastifyRequest, reply: FastifyReply, ownerId: number | null, xlsx: boolean) {
  const p = StatsQuery.safeParse(req.query);
  if (!p.success) return reply.code(400).send({ error: 'bad_period' });
  const report = await getStats(p.data, ownerId);
  reply.header('cache-control', 'private, no-store');
  if (!xlsx) return report;
  return reply.header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    .header('content-disposition', `attachment; filename="taxirent-stats-${report.to}.xlsx"`)
    .send(await toXlsx(report, GROUP_TITLE[ownerId === null ? p.data.groupBy : 'listing']));
}

/** /api/web/admin/stats — только роль admin по cookie-сессии; только чтение. */
export async function statsAdminRoutes(app: FastifyInstance) {
  app.addHook('onRequest', async (req, reply) => {
    const at = cookiesOf(req)[COOKIE.access];
    const v = at ? await verifyAccessToken(at) : null;
    const p = v?.ok ? await loadSessionPrincipal(v.claims.userId, v.claims.sessionId) : null;
    if (!p) return reply.code(401).header('cache-control', 'no-store').send({ error: 'unauthorized' });
    if (!p.roles.includes('admin')) return reply.code(403).header('cache-control', 'no-store').send({ error: 'forbidden' });
  });
  const lim = { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } };
  app.get('/api/web/admin/stats', lim, async (req, reply) => sendStats(req, reply, null, false));
  app.get('/api/web/admin/stats.xlsx', lim, async (req, reply) => sendStats(req, reply, null, true));
}
