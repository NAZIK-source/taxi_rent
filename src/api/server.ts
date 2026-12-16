import { timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import { z, ZodError } from 'zod';
import type { Bot } from 'grammy';
import { config } from '../config.js';
import {
  createVisit, getListing, getMeta, getPhoto, PUBLIC_STATUSES, recordContact, searchListings,
} from '../services/listings.js';
import { approveListing, blockListing, getStats, listPending, rejectListing } from '../services/moderation.js';

function tokenOk(header: string | undefined): boolean {
  if (!config.adminToken) return false;
  const given = Buffer.from((header ?? '').replace(/^Bearer\s+/i, ''));
  const want = Buffer.from(config.adminToken);
  return given.length === want.length && timingSafeEqual(given, want);
}

export function buildServer(bot?: Bot) {
  const app = Fastify({ logger: false });
  app.register(cors, { origin: true });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ZodError) return reply.code(400).send({ error: 'Некорректные параметры', details: err.issues });
    console.error(err);
    reply.code(500).send({ error: 'Внутренняя ошибка' });
  });

  // ---------- публичное ----------
  app.get('/api/health', async () => ({ ok: true }));
  app.get('/api/meta', async () => getMeta());
  app.get('/api/listings', async (req) => searchListings(req.query));

  app.get<{ Params: { id: string } }>('/api/listings/:id', async (req, reply) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return reply.code(400).send({ error: 'Некорректный id' });
    const l = await getListing(id, { countView: true });
    if (!l || !PUBLIC_STATUSES.includes(l.status)) return reply.code(404).send({ error: 'Не найдено' });
    const { owner_id: _o, reject_reason: _r, ...pub } = l; // внутреннее наружу не отдаём
    return pub;
  });

  // Аналитика: клиент при заходе с UTM создаёт визит, затем прикладывает visitId к обращениям.
  app.post('/api/visits', async (req, reply) => reply.code(201).send({ id: await createVisit(req.body) }));
  app.post('/api/events/contact', async (req, reply) => {
    const ok = await recordContact(req.body);
    return ok ? reply.code(201).send({ ok: true }) : reply.code(404).send({ error: 'Объявление не найдено' });
  });

  // Фото из Telegram отдаём через наш сервер, чтобы токен бота не попал в браузер.
  app.get<{ Params: { id: string } }>('/api/photos/:id', async (req, reply) => {
    const photo = await getPhoto(Number(req.params.id));
    if (!photo?.tg_file_id || !bot) return reply.code(404).send({ error: 'Не найдено' });
    const file = await bot.api.getFile(photo.tg_file_id);
    const res = await fetch(`https://api.telegram.org/file/bot${config.botToken}/${file.file_path}`);
    if (!res.ok) return reply.code(502).send({ error: 'Фото недоступно' });
    reply.header('Content-Type', res.headers.get('content-type') ?? 'image/jpeg');
    reply.header('Cache-Control', 'public, max-age=86400');
    return reply.send(Buffer.from(await res.arrayBuffer()));
  });

  // ---------- админ (Bearer ADMIN_TOKEN; полноценные роли — вместе с сайтом) ----------
  app.register(async (admin) => {
    admin.addHook('preHandler', async (req: FastifyRequest, reply: FastifyReply) => {
      if (!tokenOk(req.headers.authorization)) return reply.code(401).send({ error: 'Нет доступа' });
    });
    const idParam = (req: FastifyRequest) => z.coerce.number().int().positive().parse((req.params as any).id);
    const reason = (req: FastifyRequest) => z.object({ reason: z.string().trim().min(3).max(500) }).parse(req.body).reason;

    admin.get('/api/admin/pending', async () => ({ items: await listPending() }));
    admin.get('/api/admin/stats', async () => getStats());
    admin.post('/api/admin/listings/:id/approve', async (req, reply) =>
      (await approveListing(idParam(req), null, bot?.api)) ? { ok: true } : reply.code(404).send({ error: 'Не на модерации' }));
    admin.post('/api/admin/listings/:id/reject', async (req, reply) =>
      (await rejectListing(idParam(req), null, reason(req), bot?.api)) ? { ok: true } : reply.code(404).send({ error: 'Не на модерации' }));
    admin.post('/api/admin/listings/:id/block', async (req, reply) =>
      (await blockListing(idParam(req), null, reason(req), bot?.api)) ? { ok: true } : reply.code(404).send({ error: 'Не найдено' }));
  });

  return app;
}
