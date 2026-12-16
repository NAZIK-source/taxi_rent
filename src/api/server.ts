import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import { z, ZodError } from 'zod';
import { webhookCallback, type Bot } from 'grammy';
import { config } from '../config.js';
import { pool } from '../db.js';
import {
  createVisit, getContactLink, getListing, getMeta, getPhoto, PUBLIC_STATUSES, recordView, searchListings, toPublic,
} from '../services/listings.js';
import { approveListing, blockListing, blockUser, getStats, listAudit, listPending, rejectListing, retryChannelJob, unblockUser } from '../services/moderation.js';
import { listJobs } from '../services/channelQueue.js';
import { verifyAdminToken } from '../services/adminAuth.js';

const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
const FAIL_LIMIT = 10;                 // неудачных попыток входа админа с одного IP…
const FAIL_WINDOW_MS = 15 * 60_000;    // …за 15 минут, после чего IP блокируется до конца окна

function corsAllowed(origin: string): boolean {
  const list = new Set(config.corsOrigins);
  try { list.add(new URL(config.siteUrl).origin); } catch { /* siteUrl проверен в config */ }
  if (list.has(origin)) return true;
  return !config.isProd && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

async function sendTelegramPhoto(bot: Bot | undefined, photo: { tg_file_id: string | null } | null, reply: FastifyReply, isPublic: boolean) {
  if (!photo?.tg_file_id || !bot) return reply.code(404).send({ error: 'Не найдено' });
  try {
    const file = await bot.api.getFile(photo.tg_file_id);
    const res = await fetch(`https://api.telegram.org/file/bot${config.botToken}/${file.file_path}`, { signal: AbortSignal.timeout(8000) });
    const type = res.headers.get('content-type') ?? '';
    if (!res.ok || !type.startsWith('image/') || Number(res.headers.get('content-length') ?? 0) > MAX_PHOTO_BYTES) {
      return reply.code(502).send({ error: 'Фото недоступно' });
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_PHOTO_BYTES) return reply.code(502).send({ error: 'Фото недоступно' });
    reply.header('Content-Type', type);
    reply.header('Cache-Control', isPublic ? 'public, max-age=86400' : 'private, no-store');
    return reply.send(buf);
  } catch {
    return reply.code(502).send({ error: 'Фото недоступно' });
  }
}

export function buildServer(bot?: Bot) {
  const app = Fastify({ logger: false, trustProxy: config.trustProxy, bodyLimit: 64 * 1024 });

  app.setErrorHandler((err: any, _req, reply) => {
    if (err instanceof ZodError) return reply.code(400).send({ error: 'Некорректные параметры', details: err.issues });
    if (err?.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: err.message });
    console.error(err);
    reply.code(500).send({ error: 'Внутренняя ошибка' });
  });

  // Заголовки безопасности и общий лимит запросов. Остальное регистрируется после — порядок важен для хуков.
  app.register(helmet, { crossOriginResourcePolicy: { policy: 'cross-origin' } });
  app.register(rateLimit, { global: true, max: 300, timeWindow: '1 minute' });

  // ---------- Telegram webhook (production) ----------
  if (bot && config.botMode === 'webhook') {
    app.register(async (hook) => {
      hook.post('/telegram/webhook', { config: { rateLimit: false } },
        webhookCallback(bot, 'fastify', { secretToken: config.webhookSecret }) as any);
    });
  }

  // ---------- публичное API (CORS только для разрешённых сайтов) ----------
  app.register(async (pub) => {
    await pub.register(cors, {
      origin: (origin, cb) => cb(null, !!origin && corsAllowed(origin)),
      methods: ['GET', 'POST'],
    });
    const lim = (max: number, timeWindow: string) => ({ config: { rateLimit: { max, timeWindow } } });
    const idOf = (req: FastifyRequest) => z.coerce.number().int().positive().parse((req.params as any).id);

    pub.get('/api/health', async (_req, reply) => {
      try { await pool.query('SELECT 1'); return { ok: true, db: true }; }
      catch { return reply.code(503).send({ ok: false, db: false }); }
    });
    pub.get('/api/meta', async () => getMeta());

    pub.get('/api/listings', async (req) => {
      const r = await searchListings(req.query);
      return { total: r.total, items: r.items.map(toPublic) };
    });

    pub.get('/api/listings/:id', async (req, reply) => {
      const l = await getListing(idOf(req));
      if (!l || !PUBLIC_STATUSES.includes(l.status)) return reply.code(404).send({ error: 'Не найдено' });
      return toPublic(l);
    });

    // Просмотр считается отдельным запросом клиента (не GET карточки): боты и превью ссылок не накручивают счётчик.
    pub.post('/api/listings/:id/view', lim(60, '1 minute'), async (req, reply) => {
      const counted = await recordView(idOf(req), req.ip, String(req.headers['user-agent'] ?? ''));
      return reply.code(202).send({ counted });
    });

    // Контакты выдаются только по явному запросу, с лимитом и записью обращения.
    const contactHandler = async (req: FastifyRequest, reply: FastifyReply) => {
      const params = req.params as any;
      const listingId = params?.id ?? (req.body as any)?.listingId;
      const r = await getContactLink(z.coerce.number().int().positive().parse(listingId), req.body);
      return r ? r : reply.code(404).send({ error: 'Контакт недоступен' });
    };
    pub.post('/api/listings/:id/contact', lim(20, '10 minutes'), contactHandler);
    pub.post('/api/events/contact', lim(20, '10 minutes'), contactHandler); // прежний путь, тот же обработчик

    pub.post('/api/visits', lim(30, '1 minute'), async (req, reply) => reply.code(201).send({ id: await createVisit(req.body) }));

    // Фото из Telegram отдаём через наш сервер (токен бота не покидает сервер). Только для опубликованных объявлений.
    pub.get('/api/photos/:id', lim(120, '1 minute'), async (req, reply) =>
      sendTelegramPhoto(bot, await getPhoto(idOf(req)), reply, true));
  });

  // ---------- админ (без CORS; Bearer-токен конкретного администратора) ----------
  app.register(async (admin) => {
    const failures = new Map<string, { n: number; reset: number }>();

    admin.addHook('preHandler', async (req: FastifyRequest, reply: FastifyReply) => {
      const now = Date.now();
      const f = failures.get(req.ip);
      if (f && f.reset > now && f.n >= FAIL_LIMIT) return reply.code(429).send({ error: 'Слишком много неудачных попыток' });

      const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '');
      const who = m ? await verifyAdminToken(m[1]) : null;
      if (!who) {
        const cur = f && f.reset > now ? f : { n: 0, reset: now + FAIL_WINDOW_MS };
        cur.n++;
        failures.set(req.ip, cur);
        return reply.code(401).send({ error: 'Нет доступа' });
      }
      failures.delete(req.ip);
      (req as any).adminId = who.userId;
    });

    const adminId = (req: FastifyRequest): number => (req as any).adminId;
    const idOf = (req: FastifyRequest) => z.coerce.number().int().positive().parse((req.params as any).id);
    const reason = (req: FastifyRequest) => z.object({ reason: z.string().trim().min(3).max(500) }).parse(req.body).reason;
    const notFound = (reply: FastifyReply, msg: string) => reply.code(404).send({ error: msg });

    admin.get('/api/admin/pending', async () => ({ items: await listPending() }));
    admin.get('/api/admin/stats', async () => getStats());
    admin.get('/api/admin/audit', async (req) => {
      const { limit, entity } = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100), entity: z.string().max(30).optional() }).parse(req.query);
      return { items: await listAudit(limit, entity) };
    });
    admin.get('/api/admin/channel-jobs', async (req) => {
      const { status } = z.object({ status: z.enum(['pending', 'processing', 'done', 'failed']).optional() }).parse(req.query);
      return { items: await listJobs(status) };
    });
    admin.post('/api/admin/channel-jobs/:id/retry', async (req, reply) =>
      (await retryChannelJob(idOf(req), adminId(req))) ? { ok: true } : notFound(reply, 'Нет упавшей задачи'));

    admin.post('/api/admin/listings/:id/approve', async (req, reply) =>
      (await approveListing(idOf(req), adminId(req), bot?.api)) ? { ok: true } : notFound(reply, 'Не на модерации'));
    admin.post('/api/admin/listings/:id/reject', async (req, reply) =>
      (await rejectListing(idOf(req), adminId(req), reason(req), bot?.api)) ? { ok: true } : notFound(reply, 'Не на модерации'));
    admin.post('/api/admin/listings/:id/block', async (req, reply) =>
      (await blockListing(idOf(req), adminId(req), reason(req))) ? { ok: true } : notFound(reply, 'Не найдено'));
    admin.post('/api/admin/users/:id/block', async (req, reply) =>
      (await blockUser(idOf(req), adminId(req), reason(req))) ? { ok: true } : notFound(reply, 'Не найден, уже заблокирован или администратор'));
    admin.post('/api/admin/users/:id/unblock', async (req, reply) =>
      (await unblockUser(idOf(req), adminId(req))) ? { ok: true } : notFound(reply, 'Не заблокирован'));

    // Админ видит фото любых объявлений (для модерации).
    admin.get('/api/admin/photos/:id', async (req, reply) => sendTelegramPhoto(bot, await getPhoto(idOf(req), true), reply, false));
  });

  return app;
}
