import { ownerFacts, publicLevel } from '../services/levels.js';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import { buildSitemap } from '../services/seo.js';
import { renderCarPage } from '../services/carPage.js';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import { z, ZodError } from 'zod';
import { webhookCallback, type Bot } from 'grammy';
import { config } from '../config.js';
import { pool, q } from '../db.js';
import {
  createVisit, getContactLink, getListing, getMeta, getPhoto, PUBLIC_STATUSES, recordView, searchListings, toPublic,
} from '../services/listings.js';
import { approveListing, PhotosUnavailableError, blockListing, blockUser, getStats, listAudit, listPending, rejectListing, retryChannelJob, unblockUser, reconcileChannelPost, ReconcileError } from '../services/moderation.js';
import { listJobs } from '../services/channelQueue.js';
import { approveCatalogRequest, listCatalogRequests, listMakes, listModels, rejectCatalogRequest, searchCatalog } from '../services/carCatalog.js';
import { FailureLimiter, authenticate, requireRoles } from './authGuard.js';
import { registerAuthRoutes } from './authRoutes.js';
import { closeReport, DeletionError, eraseUser, listReports } from '../services/compliance.js';
import { viewerOf } from './viewer.js';
import { statsAdminRoutes } from './statsRoutes.js';
import { BOT_UA, recordEventsSafe } from '../services/listingEvents.js';
import { whatsappWebhook } from './whatsappWebhook.js';
import { whatsappAdminRoutes } from './whatsappAdminRoutes.js';
import { prospectWebRoutes } from './prospectRoutes.js';
import { automodWebRoutes } from './automodRoutes.js';
import { specialRoutes } from './specialRoutes.js';
import { isOwnerHidden } from '../services/userBlocks.js';
import { registerWebAuthRoutes } from './webAuthRoutes.js';
import { registerProspectAdminRoutes } from './prospectRoutes.js';
import { listAutoDecisions, overrideAutoDecision, OverrideError } from '../services/automod.js';
import { readLimited, sniffImage, TooLargeError } from '../services/imageSniff.js';
import { matchesStored, type StoredMeta } from '../services/photoIntegrity.js';
import { photoStorage, type PhotoStorage } from '../services/photoStorage.js';

const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
/** Публичные фото кэшируются 5 минут (браузер и nginx): снятое/заблокированное объявление пропадает быстро. Закрытые — никогда. */
export const PUBLIC_PHOTO_CACHE = 'public, max-age=300';
export const PRIVATE_PHOTO_CACHE = 'private, no-store';

function corsAllowed(origin: string): boolean {
  const list = new Set(config.corsOrigins);
  try { list.add(new URL(config.siteUrl).origin); } catch { /* siteUrl проверен в config */ }
  if (list.has(origin)) return true;
  return !config.isProd && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

/** Причина отказа — одно слово без токена, URL, file_id и текста ошибок библиотек (в них может быть адрес с токеном). */
const photoFail = (reason: string, extra = '') => console.error(`photo: отказ (${reason}${extra ? ' ' + extra : ''})`);

const MAX_STORED_READ = 2 * 1024 * 1024;   // файл на диске (WebP ≤ 1 МБ) крупнее — считаем повреждённым

type StoredPhoto = StoredMeta & { tg_file_id: string | null };
/** Файл с диска, только если он цел: размер и sha256 совпали с записанными при переносе, это WebP. Иначе null (причина — в журнал). */
async function readVerified(storage: PhotoStorage, key: string, sha: string | null | undefined, bytes: number | null | undefined): Promise<Buffer | null> {
  try {
    const data = await storage.read(key, MAX_STORED_READ);
    if (!data) { photoFail('диск: файла нет'); return null; }
    if (!matchesStored(data, sha, bytes)) { photoFail('диск: файл повреждён'); return null; }
    return data;
  } catch { photoFail('диск: ошибка чтения'); return null; }
}

/** Сначала локальный диск (если у фото есть storage_key и хранилище включено), при любой неудаче — прежний путь через Telegram.
 *  Каждый файл проверяется по записанным размеру и sha256: повреждённый не отдаётся. Для миниатюры при её повреждении пробуем полное фото
 *  с диска, затем Telegram. Имя функции прежнее (его используют кабинет и админка); заголовки кэширования и проверки доступа не менялись. */
export async function sendTelegramPhoto(
  bot: Bot | undefined, photo: StoredPhoto | null, reply: FastifyReply, isPublic: boolean, variant: 'full' | 'thumb' = 'full',
) {
  if (!photo) return reply.code(404).send({ error: 'Не найдено' });
  const key = photo.storage_key ?? null;
  const storage = key ? photoStorage() : null;
  if (key && storage) {
    let data: Buffer | null = null;
    if (variant === 'thumb' && photo.thumb_key) data = await readVerified(storage, photo.thumb_key, photo.thumb_sha256, photo.thumb_bytes);
    if (!data) data = await readVerified(storage, key, photo.sha256, photo.bytes);
    if (data) {
      reply.header('Content-Type', 'image/webp');
      reply.header('Cache-Control', isPublic ? PUBLIC_PHOTO_CACHE : PRIVATE_PHOTO_CACHE);
      return reply.send(data);
    }
  }
  if (!photo.tg_file_id || !bot) return key ? reply.code(502).send({ error: 'Фото недоступно' }) : reply.code(404).send({ error: 'Не найдено' });
  const fail = (reason: string, extra = '') => { photoFail(reason, extra); return reply.code(502).send({ error: 'Фото недоступно' }); };
  try {
    let file;
    try { file = await bot.api.getFile(photo.tg_file_id); } catch (e: any) { return fail('getFile', `code=${Number(e?.error_code) || 0}`); }
    if (!file?.file_path) return fail('getFile', 'нет file_path');
    const res = await fetch(`https://api.telegram.org/file/bot${config.botToken}/${file.file_path}`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return fail('download', `http=${res.status}`);
    // Content-Type от Telegram не важен (бывает application/octet-stream): тип определяем по сигнатуре самого файла.
    let buf: Buffer;
    try { buf = await readLimited(res, MAX_PHOTO_BYTES); } catch (e) { return e instanceof TooLargeError ? fail('слишком большой') : fail('download', 'обрыв'); }
    const kind = sniffImage(buf);
    if (!kind) return fail('формат не изображение', `размер=${buf.length}`);
    reply.header('Content-Type', kind);
    reply.header('Cache-Control', isPublic ? PUBLIC_PHOTO_CACHE : PRIVATE_PHOTO_CACHE);
    return reply.send(buf);
  } catch (e: any) {
    return fail(e?.name === 'TimeoutError' || e?.name === 'AbortError' ? 'таймаут' : 'ошибка сети');
  }
}

/**
 * CSP серверной карточки /car/. Стандартная политика helmet (script-src 'self', connect-src только 'self') блокировала бы Google tag и отправку событий;
 * статические страницы nginx отдаёт без CSP. Здесь — узкое разрешение ТОЛЬКО для GA4 (без рекламных доменов doubleclick/googleadservices и без 'unsafe-inline' для скриптов).
 */
export const CAR_PAGE_CSP = [
  "default-src 'self'", "base-uri 'self'", "object-src 'none'", "frame-ancestors 'self'", "form-action 'self'",
  "script-src 'self' https://www.googletagmanager.com",
  "connect-src 'self' https://www.googletagmanager.com https://www.google-analytics.com https://*.google-analytics.com https://*.analytics.google.com",
  "img-src 'self' data: https://www.google-analytics.com https://*.google-analytics.com https://www.googletagmanager.com",
  "style-src 'self' 'unsafe-inline'", "font-src 'self' data:", 'upgrade-insecure-requests',
].join('; ');

export function buildServer(bot?: Bot) {
  const app = Fastify({ logger: false, trustProxy: config.trustProxy as any, bodyLimit: 64 * 1024 });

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

  // ---------- WhatsApp Business webhook (без CORS; подлинность — по подписи Meta) ----------
  if (config.whatsappAppSecret && config.whatsappVerifyToken && config.whatsappDataKey) {
    app.register(whatsappWebhook, { appSecret: config.whatsappAppSecret, verifyToken: config.whatsappVerifyToken });
  }

  // ---------- публичное API (CORS только для разрешённых сайтов) ----------
  app.register(async (pub) => {
    await pub.register(cors, {
      origin: (origin, cb) => cb(null, !!origin && corsAllowed(origin)),
      methods: ['GET', 'POST'],
    });
    const lim = (max: number, timeWindow: string) => ({ config: { rateLimit: { max, timeWindow } } });
    const visitorFrom = async (req: FastifyRequest) => ({ ip: req.ip, userAgent: String(req.headers['user-agent'] ?? ''), userId: await viewerOf(req), ...((req.query as any)?.src === 'tg' ? { source: 'telegram' as const } : {}) });
    const idOf = (req: FastifyRequest) => z.coerce.number().int().positive().parse((req.params as any).id);

    // Карточка с серверной SEO-разметкой (nginx проксирует сюда только /car/; при недоступности приложения отдаёт статический файл)
    pub.get('/car/', async (req, reply) => {
      const r = await renderCarPage((req.query as any)?.id);
      return reply.code(r.status).header('content-security-policy', CAR_PAGE_CSP).header('content-type', 'text/html; charset=utf-8').header('cache-control', r.status === 200 ? 'public, max-age=300' : 'public, max-age=60').send(r.html);
    });
    pub.get('/sitemap.xml', async (_req, reply) => {
      reply.header('content-type', 'application/xml; charset=utf-8').header('cache-control', 'public, max-age=900');
      return buildSitemap();
    });
    pub.get('/api/health', async (_req, reply) => {
      try { await pool.query('SELECT 1'); return { ok: true, db: true }; }
      catch { return reply.code(503).send({ ok: false, db: false }); }
    });
    pub.get('/api/meta', async () => getMeta());
    // Единый справочник марок и моделей (сайт, бот, будущие Android/iOS). Идентификатор slug стабилен.
    pub.get('/api/catalog/makes', async () => ({ items: await listMakes() }));
    pub.get('/api/catalog/makes/:slug/models', async (req, reply) => {
      const items = await listModels(z.string().min(1).max(60).parse((req.params as any).slug));
      return items ? { items } : reply.code(404).send({ error: 'Марка не найдена' });
    });
    pub.get('/api/catalog/search', lim(120, '1 minute'), async (req) => {
      const o = z.object({ q: z.string().max(60).default(''), kind: z.enum(['make', 'model', 'all']).default('all'), make: z.string().max(60).optional(), limit: z.coerce.number().int().min(1).max(20).default(8) }).parse(req.query);
      return searchCatalog({ q: o.q, kind: o.kind, makeSlug: o.make, limit: o.limit });
    });

    pub.get('/api/listings', async (req, reply) => {
      const viewer = await viewerOf(req);
      if (viewer) reply.header('cache-control', 'private, no-store');                 // выдача зависит от скрытых этим пользователем арендодателей
      const r = await searchListings(req.query, viewer);
      return { total: r.total, items: r.items.map(toPublic) };
    });

    pub.get('/api/listings/:id', async (req, reply) => {
      const l = await getListing(idOf(req));
      if (!l || !PUBLIC_STATUSES.includes(l.status) || config.seoExcludeListingIds.includes(Number(l.id)) || l.is_test) return reply.code(404).send({ error: 'Не найдено' });
      const viewer = await viewerOf(req);
      if (viewer) { reply.header('cache-control', 'private, no-store'); if (await isOwnerHidden(viewer, Number(l.owner_id))) return reply.code(404).send({ error: 'Не найдено' }); }
      // уровень арендодателя — из тех же фактов и правил, что в кабинете; наружу только уровень, без внутренних данных владельца
      const lvl = publicLevel((await ownerFacts([l.owner_id])).get(Number(l.owner_id)));
      return { ...toPublic(l), owner_level: lvl };
    });

    // Просмотр считается отдельным запросом клиента (не GET карточки): боты и превью ссылок не накручивают счётчик.
    pub.post('/api/listings/:id/view', lim(60, '1 minute'), async (req, reply) => {
      const counted = await recordView(idOf(req), req.ip, String(req.headers['user-agent'] ?? ''));
      await recordEventsSafe('view', [idOf(req)], await visitorFrom(req));
      return reply.code(202).send({ counted });
    });

    // Показы в каталоге и переходы из каталога в карточку (пачкой). Просмотры и контакты пишутся своими обработчиками.
    const CatalogEvents = z.object({ type: z.enum(['impression', 'click']), ids: z.array(z.number().int().positive()).min(1).max(50) });
    pub.post('/api/events/catalog', lim(60, '1 minute'), async (req, reply) => {
      const b = CatalogEvents.parse(req.body);
      await recordEventsSafe(b.type, b.ids, await visitorFrom(req));
      return reply.code(202).send({ ok: true });
    });

    // Контакты выдаются только по явному запросу, с лимитом и записью обращения.
    const contactHandler = async (req: FastifyRequest, reply: FastifyReply) => {
      const params = req.params as any;
      const listingId = params?.id ?? (req.body as any)?.listingId;
      const r = await getContactLink(z.coerce.number().int().positive().parse(listingId), req.body, await viewerOf(req), await visitorFrom(req));
      return r ? r : reply.code(404).send({ error: 'Контакт недоступен' });
    };
    pub.post('/api/listings/:id/contact', lim(20, '10 minutes'), contactHandler);
    pub.post('/api/events/contact', lim(20, '10 minutes'), contactHandler); // прежний путь, тот же обработчик

    // Кнопки постов канала: считаем нажатие и сразу перенаправляем. Адрес берётся только из БД (не открытый редирект).
    // Боты, превью и HEAD контакт не получают и не считаются. Нет контакта (сдано, снято) — на карточку.
    pub.get('/api/go/:id/:kind', lim(60, '1 minute'), async (req, reply) => {
      reply.header('cache-control', 'no-store').header('x-robots-tag', 'noindex, nofollow').header('referrer-policy', 'no-referrer');
      const p = z.object({ id: z.coerce.number().int().positive(), kind: z.enum(['whatsapp', 'telegram']) }).safeParse(req.params);
      if (!p.success) return reply.redirect(`${config.siteUrl}/cars/?src=tg`, 302);
      const card = `${config.siteUrl}/car/?id=${p.data.id}&src=tg`;
      const ua = String(req.headers['user-agent'] ?? '');
      if (req.method === 'HEAD' || !ua || BOT_UA.test(ua)) return reply.redirect(card, 302);
      const viewerId = await viewerOf(req);
      const r = await getContactLink(p.data.id, { kind: p.data.kind }, viewerId, { ip: req.ip, userAgent: ua, userId: viewerId, source: 'telegram' });
      return reply.redirect(r?.url ?? card, 302);
    });

    pub.post('/api/visits', lim(30, '1 minute'), async (req, reply) => reply.code(201).send({ id: await createVisit(req.body) }));

    // Фото из Telegram отдаём через наш сервер (токен бота не покидает сервер). Только для опубликованных объявлений.
    pub.get('/api/photos/:id', lim(120, '1 minute'), async (req, reply) =>
      sendTelegramPhoto(bot, await getPhoto(idOf(req)), reply, true));
    // Миниатюра (если ещё не перенесена на диск — отдаётся обычное фото). Путь без query: кэш nginx ключуется по $uri.
    pub.get('/api/photos/:id/thumb', lim(120, '1 minute'), async (req, reply) =>
      sendTelegramPhoto(bot, await getPhoto(idOf(req)), reply, true, 'thumb'));
  });

  // ---------- сессии и профиль (без CORS: браузерная схема с cookie — на этапе сайта) ----------
  app.register(registerAuthRoutes, { bot });
  // ---------- сайт: вход через Telegram с HttpOnly-cookie и приватные данные владельца (без CORS) ----------
  app.register(registerWebAuthRoutes, { bot });

  if (config.whatsappDataKey) app.register(whatsappAdminRoutes);
  app.register(prospectWebRoutes);
  app.register(automodWebRoutes, { bot });
  app.register(specialRoutes, { bot });
  app.register(statsAdminRoutes);

  // ---------- админ (без CORS; Bearer-токен конкретного администратора) ----------
  app.register(async (admin) => {
    // Единый middleware: JWT-сессия или прежний trx_-токен; роли — из user_roles. Права по маршрутам: матрица ниже.
    admin.addHook('preHandler', authenticate(new FailureLimiter()));
    const ADMIN = { preHandler: requireRoles('admin') };
    const STAFF = { preHandler: requireRoles('admin', 'moderator') };   // модератор: очередь, одобрить/отклонить, блокировка объявления, фото

    const adminId = (req: FastifyRequest): number => req.auth!.userId;
    const idOf = (req: FastifyRequest) => z.coerce.number().int().positive().parse((req.params as any).id);
    const reason = (req: FastifyRequest) => z.object({ reason: z.string().trim().min(3).max(500) }).parse(req.body).reason;
    const notFound = (reply: FastifyReply, msg: string) => reply.code(404).send({ error: msg });

    registerProspectAdminRoutes(admin, ADMIN, adminId);
    admin.get('/api/admin/pending', STAFF, async () => ({ items: await listPending() }));
    admin.get('/api/admin/stats', ADMIN, async () => getStats());
    admin.get('/api/admin/audit', ADMIN, async (req) => {
      const { limit, entity } = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100), entity: z.string().max(30).optional() }).parse(req.query);
      return { items: await listAudit(limit, entity) };
    });
    admin.get('/api/admin/channel-jobs', ADMIN, async (req) => {
      const { status } = z.object({ status: z.enum(['pending', 'processing', 'done', 'failed']).optional() }).parse(req.query);
      return { items: await listJobs(status) };
    });
    admin.post('/api/admin/channel-jobs/:id/retry', ADMIN, async (req, reply) => {
      if ((await q('SELECT 1 FROM channel_send_guard WHERE listing_id=$1', [idOf(req)])).length) return reply.code(409).send({ error: 'needs_reconcile', message: 'Исход прошлой отправки в канал неизвестен: сначала сверьте канал (reconcile)' });
      return (await retryChannelJob(idOf(req), adminId(req))) ? { ok: true } : notFound(reply, 'Нет упавшей задачи');
    });
    // Ручная сверка после неопределённой отправки: {action:'posted', message_id, chat_id?} — пост найден в канале; {action:'not_posted'} — поста нет.
    admin.post('/api/admin/channel-jobs/:id/reconcile', ADMIN, async (req, reply) => {
      const b = z.discriminatedUnion('action', [
        z.object({ action: z.literal('posted'), message_id: z.number().int().positive().optional(), chat_id: z.number().int().optional() }).strict(),
        z.object({ action: z.literal('not_posted') }).strict()]).parse(req.body ?? {});
      try {
        await reconcileChannelPost(idOf(req), adminId(req), b.action === 'posted' ? { action: 'posted', messageId: b.message_id, chatId: b.chat_id } : { action: 'not_posted' });
        return { ok: true };
      } catch (e) {
        if (e instanceof ReconcileError) return reply.code(e.code === 'no_guard' ? 404 : e.code === 'busy' ? 409 : 422).send({ error: e.code, message: e.message });
        throw e;
      }
    });

    admin.get('/api/admin/catalog/requests', STAFF, async (req) => ({ items: await listCatalogRequests(z.enum(['pending', 'approved', 'rejected']).default('pending').parse((req.query as any)?.status)) }));
    admin.post('/api/admin/catalog/requests/:id/approve', STAFF, async (req, reply) => {
      const b = z.object({ makeId: z.number().int().positive().optional(), makeNameEn: z.string().trim().min(1).max(40).optional(), makeNameRu: z.string().trim().max(40).optional(),
        modelNameEn: z.string().trim().min(1).max(40).optional(), modelNameRu: z.string().trim().max(40).optional() }).parse(req.body ?? {});
      const r = await approveCatalogRequest(idOf(req), adminId(req), b);
      return r ? { ok: true, ...r } : notFound(reply, 'Заявка не найдена или уже обработана');
    });
    admin.post('/api/admin/catalog/requests/:id/reject', STAFF, async (req, reply) =>
      (await rejectCatalogRequest(idOf(req), adminId(req), reason(req))) ? { ok: true } : notFound(reply, 'Заявка не найдена или уже обработана'));
    admin.post('/api/admin/listings/:id/approve', STAFF, async (req, reply) => {
      try { return (await approveListing(idOf(req), adminId(req), bot?.api)) ? { ok: true } : notFound(reply, 'Не на модерации'); }
      catch (e) {
        if (e instanceof PhotosUnavailableError) return reply.code(409).send({ error: 'photos_unavailable', bad: e.bad, message: 'Часть фото не открывается — одобрить нельзя' });
        throw e;
      }
    });
    // Автомодерация: журнал решений бота и отмена решения администратором (единый путь для сайта, Android и Telegram)
    admin.get('/api/admin/automod', STAFF, async (req) => {
      const x = z.object({ decision: z.enum(['approve', 'review', 'reject']).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }).parse(req.query);
      return { items: await listAutoDecisions(x.decision, x.limit) };
    });
    admin.post('/api/admin/listings/:id/automod-override', STAFF, async (req, reply) => {
      const { action } = z.object({ action: z.enum(['approve', 'revoke']) }).parse(req.body);
      try { return { ok: true, ...(await overrideAutoDecision(idOf(req), adminId(req), action, bot?.api)) }; }
      catch (e) { if (e instanceof OverrideError) return reply.code(e.code === 'notfound' ? 404 : 409).send({ error: e.code, message: e.message }); throw e; }
    });
    admin.post('/api/admin/listings/:id/reject', STAFF, async (req, reply) =>
      (await rejectListing(idOf(req), adminId(req), reason(req), bot?.api)) ? { ok: true } : notFound(reply, 'Не на модерации'));
    admin.post('/api/admin/listings/:id/block', STAFF, async (req, reply) =>
      (await blockListing(idOf(req), adminId(req), reason(req))) ? { ok: true } : notFound(reply, 'Не найдено'));
    admin.post('/api/admin/users/:id/block', ADMIN, async (req, reply) =>
      (await blockUser(idOf(req), adminId(req), reason(req))) ? { ok: true } : notFound(reply, 'Не найден, уже заблокирован или администратор'));
    admin.get('/api/admin/reports', STAFF, async (req) => ({ items: await listReports(z.enum(['open', 'resolved', 'rejected']).default('open').parse((req.query as any)?.status)) }));
    admin.post('/api/admin/reports/:id/close', STAFF, async (req, reply) =>
      (await closeReport(idOf(req), adminId(req), z.enum(['resolved', 'rejected']).parse((req.body as any)?.status))) ? { ok: true } : notFound(reply, 'Жалоба не найдена или уже закрыта'));
    admin.post('/api/admin/users/:id/erase', ADMIN, async (req, reply) => {
      try { const r = await eraseUser(idOf(req), adminId(req), { force: (req.query as any)?.force === '1' }); return r === 'deferred' ? reply.code(409).send({ error: 'deferred', message: 'Пост в канале ещё не снят; повторите позже или укажите ?force=1' }) : r === 'already' ? { ok: true, already: true } : { ok: true }; }
      catch (e) { if (e instanceof DeletionError) return notFound(reply, e.message); throw e; }
    });
    admin.post('/api/admin/users/:id/unblock', ADMIN, async (req, reply) =>
      (await unblockUser(idOf(req), adminId(req))) ? { ok: true } : notFound(reply, 'Не заблокирован'));

    // Админ видит фото любых объявлений (для модерации).
    admin.get('/api/admin/photos/:id', STAFF, async (req, reply) => sendTelegramPhoto(bot, await getPhoto(idOf(req), true), reply, false));
  });

  return app;
}
