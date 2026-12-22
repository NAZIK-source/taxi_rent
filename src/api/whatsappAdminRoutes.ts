import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { verifyAccessToken } from '../services/jwt.js';
import { loadSessionPrincipal } from '../services/sessions.js';
import { cancelDraft, createDraft, listChats, readChat, resolveUnknown, sendDraft } from '../services/whatsapp.js';
import { cookiesOf, COOKIE, csrfOk } from './webAuth.js';

const BASE = '/api/web/admin/whatsapp';

/** Переписка WhatsApp для админ-страницы сайта: только HttpOnly-cookie сессии с ролью admin, POST — с CSRF-защитой, без CORS и кэша. */
export async function whatsappAdminRoutes(app: FastifyInstance) {
  app.addHook('onRequest', async (req, reply) => {
    reply.header('cache-control', 'private, no-store');
    if (req.method !== 'GET' && !csrfOk(req)) return reply.code(403).send({ error: 'forbidden' });
    const at = cookiesOf(req)[COOKIE.access];
    const v = at ? await verifyAccessToken(at) : null;
    const p = v?.ok ? await loadSessionPrincipal(v.claims.userId, v.claims.sessionId) : null;   // роли и отзыв сессии — из БД на каждом запросе
    if (!p) return reply.code(401).send({ error: 'unauthorized' });
    if (!p.roles.includes('admin')) return reply.code(403).send({ error: 'forbidden' });
    req.auth = { userId: p.userId, roles: p.roles, via: 'jwt', sessionId: p.sessionId };
  });
  const admin = (req: FastifyRequest) => req.auth!.userId;
  const contactOf = (req: FastifyRequest) => z.string().regex(/^[0-9a-f]{64}$/).parse((req.params as any).contact);
  const idOf = (req: FastifyRequest) => z.coerce.number().int().positive().parse((req.params as any).id);
  const missing = (reply: FastifyReply) => reply.code(404).send({ error: 'not_found' });

  app.get(`${BASE}/chats`, async () => ({ items: await listChats() }));
  app.get(`${BASE}/chats/:contact`, async (req, reply) => (await readChat(contactOf(req), admin(req))) ?? missing(reply));
  app.post(`${BASE}/chats/:contact/drafts`, async (req, reply) => {
    const { text } = z.object({ text: z.string().trim().min(1).max(4096) }).strict().parse(req.body);
    const id = await createDraft(contactOf(req), text, admin(req));
    return id ? reply.code(201).send({ id, status: 'draft' }) : missing(reply);
  });
  app.post(`${BASE}/drafts/:id/send`, async (req, reply) => {
    z.object({ confirm: z.literal(true) }).strict().parse(req.body);
    const r = await sendDraft(idOf(req), admin(req));
    return reply.code({ sent: 200, disabled: 503, not_draft: 409, unresolved: 409, window_closed: 422, rejected: 502, unknown: 502 }[r]).send({ result: r });
  });
  app.post(`${BASE}/drafts/:id/cancel`, async (req, reply) => ((await cancelDraft(idOf(req), admin(req))) ? { ok: true } : missing(reply)));
  app.post(`${BASE}/messages/:id/resolve`, async (req, reply) => {
    const { delivered } = z.object({ delivered: z.boolean() }).strict().parse(req.body);
    return (await resolveUnknown(idOf(req), delivered, admin(req))) ? { ok: true } : missing(reply);
  });
}
