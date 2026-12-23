/** Публичная часть раздела спецтехники. Пока раздел закрыт (SPECIAL_PUBLIC), данные видит только администратор (предпросмотр). */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { config } from '../config.js';
import { q } from '../db.js';
import type { Bot } from 'grammy';
import { verifyAccessToken } from '../services/jwt.js';
import { loadSessionPrincipal } from '../services/sessions.js';
import { COOKIE, cookiesOf } from './webAuth.js';
import { sendTelegramPhoto } from './server.js';
import { getPhoto } from '../services/listings.js';
import { getSpecial, searchSpecial, specialMeta } from '../services/specialCatalog.js';

export async function specialRoutes(app: FastifyInstance, opts: { bot?: Bot }) {
  const access = async (req: FastifyRequest) => {
    const at = cookiesOf(req)[COOKIE.access];
    const v = at ? await verifyAccessToken(at) : null;
    const p = v?.ok ? await loadSessionPrincipal(v.claims.userId, v.claims.sessionId) : null;
    const viewer = p?.userId ?? null, admin = !!p?.roles.includes('admin');
    return { viewer, admin, preview: admin && !config.specialPublic, allowed: config.specialPublic || admin };
  };
  app.addHook('onRequest', async (_req, reply) => { reply.header('cache-control', 'private, no-store'); });
  app.get('/api/special/meta', async (req) => {
    const a = await access(req);
    return { open: config.specialPublic, preview: a.preview, ...(await specialMeta()) };
  });
  app.get('/api/special/listings', async (req, reply) => {
    const a = await access(req);
    return a.allowed ? searchSpecial(req.query, a.viewer) : reply.code(404).send({ error: 'closed' });
  });
  app.get('/api/special/listings/:id', async (req, reply) => {
    const a = await access(req);
    const id = Number((req.params as any).id);
    const l = a.allowed && Number.isSafeInteger(id) && id > 0 ? await getSpecial(id, a.viewer) : null;
    return l ? l : reply.code(404).send({ error: 'notfound' });
  });
  // Фото для предпросмотра и правки черновиков администратором. Отдельный адрес: /api/photos/ кэшируется nginx и не должен отдавать закрытое.
  app.get('/api/special/admin-photos/:id', async (req, reply) => {
    const a = await access(req);
    const id = Number((req.params as any).id);
    const ok = a.admin && Number.isSafeInteger(id) && id > 0
      && (await q(`SELECT 1 FROM photos p JOIN listings l ON l.id=p.listing_id WHERE p.id=$1 AND l.section='special'`, [id])).length > 0;
    return ok ? sendTelegramPhoto(opts.bot as Bot, await getPhoto(id, true), reply, false) : reply.code(404).send({ error: 'notfound' });
  });
}
