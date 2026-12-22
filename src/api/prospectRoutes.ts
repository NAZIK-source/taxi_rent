import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { preHandlerHookHandler } from 'fastify';
import { z } from 'zod';
import { photoStorage } from '../services/photoStorage.js';
import { acquireUploadSlot, listDraftPhotos, uploadStaged, DRAFT_ID_RE, StagingError } from '../services/photoStaging.js';
import { PhotoError, PHOTO_MAX_INPUT_BYTES } from '../services/photoProcess.js';
import {
  archiveProspect, createPreparedListing, createProspect, deletePreparedDraft, getProspect, listProspects, ProspectError, searchByPhone, transferProspect, updateProspect,
} from '../services/prospects.js';
import { editWebListing, EditError, getEditForm } from '../services/listingEdit.js';

/**
 * Раздел админ-API «Предварительные карточки арендодателей». Только роль admin (подключается внутри админской области: Bearer-токен/JWT-сессия, журнал по adminId).
 * Телефон в ответах виден администратору (ему нужен для связи), в журнал аудита не пишется.
 */
const HTTP: Record<string, number> = {
  invalid: 422, notfound: 404, forbidden: 409, blocked: 403, rate: 429, account_exists: 409, duplicate_prospect: 409, not_active: 409, phone_mismatch: 409,
  unverified_phone: 409, already_linked: 409, photos_gone: 409, storage: 503, unknown: 503, photos_required: 422, contact_required: 422, too_many_pending: 429, terms_required: 422, stale: 409,
};
const STAGING_HTTP: Record<string, number> = { disabled: 503, draft_full: 409, quota: 429, rate: 429, storage_full: 507, storage: 503, gone: 404, busy: 429 };

export function registerProspectAdminRoutes(admin: FastifyInstance, ADMIN: { preHandler: preHandlerHookHandler | preHandlerHookHandler[] | any }, adminId: (req: FastifyRequest) => number) {
  const idOf = (req: FastifyRequest) => z.coerce.number().int().positive().parse((req.params as any).id);
  const fail = (reply: FastifyReply, e: unknown) => {
    if (e instanceof ProspectError) return reply.code(HTTP[e.code] ?? 500).send({ error: e.code, message: e.message, ...e.extra });
    if (e instanceof EditError) return reply.code(HTTP[e.code] ?? 500).send({ error: e.code, message: e.message, field: e.field });
    throw e;
  };

  admin.get('/api/admin/landlords/search', ADMIN, async (req, reply) => {
    try { return await searchByPhone((req.query as any)?.phone); } catch (e) { return fail(reply, e); }
  });

  // Фото для черновиков: те же обработка и хранилище, что у загрузок сайта; фото принадлежат администратору до привязки к черновику (24 часа).
  admin.addContentTypeParser(['image/jpeg', 'image/png', 'image/webp'], { parseAs: 'buffer', bodyLimit: PHOTO_MAX_INPUT_BYTES + 1024 }, (_req, body, done) => done(null, body));
  admin.post('/api/admin/staged-photos', { ...ADMIN, bodyLimit: PHOTO_MAX_INPUT_BYTES + 1024 }, async (req, reply) => {
    if (!photoStorage()) return reply.code(503).send({ error: 'disabled', message: 'Хранилище фото не настроено' });
    const draft = String((req.query as any)?.draft ?? '');
    if (!DRAFT_ID_RE.test(draft)) return reply.code(422).send({ error: 'invalid', field: 'draft', message: 'Не указан черновик' });
    if (!Buffer.isBuffer(req.body)) return reply.code(415).send({ error: 'format', message: 'Нужен JPEG, PNG или WebP' });
    const slot = acquireUploadSlot(adminId(req));
    if (typeof slot !== 'function') return reply.header('Retry-After', '5').code(429).send({ error: slot === 'user_busy' ? 'upload_in_progress' : 'busy', message: 'Дождитесь окончания предыдущей загрузки' });
    try {
      const r = await uploadStaged(adminId(req), draft, req.body);
      const photos = await listDraftPhotos(adminId(req), draft);
      const dto = (p: any) => ({ id: Number(p.id), width: p.width, height: p.height, bytes: p.bytes, expires_at: p.expires_at });
      return reply.code(r.duplicate ? 200 : 201).send({ photo: dto(r.photo), duplicate: r.duplicate, photos: photos.map(dto) });
    } catch (e) {
      if (e instanceof StagingError) return reply.code(STAGING_HTTP[e.code] ?? 422).send({ error: e.code, message: 'Фото не принято' });
      if (e instanceof PhotoError) return reply.code(422).send({ error: e.code, message: 'Фото не принято' });
      throw e;
    } finally { slot(); }
  });

  admin.get('/api/admin/prospects', ADMIN, async (req) => ({ items: await listProspects(z.enum(['active', 'linked', 'archived']).optional().parse((req.query as any)?.status)) }));
  admin.post('/api/admin/prospects', { ...ADMIN, bodyLimit: 4 * 1024 }, async (req, reply) => {
    try { return reply.code(201).send(await createProspect(adminId(req), req.body)); } catch (e) { return fail(reply, e); }
  });
  admin.get('/api/admin/prospects/:id', ADMIN, async (req, reply) => {
    const p = await getProspect(idOf(req)); return p ?? reply.code(404).send({ error: 'notfound' });
  });
  admin.patch('/api/admin/prospects/:id', { ...ADMIN, bodyLimit: 4 * 1024 }, async (req, reply) => {
    try { return await updateProspect(adminId(req), idOf(req), req.body); } catch (e) { return fail(reply, e); }
  });
  admin.post('/api/admin/prospects/:id/archive', ADMIN, async (req, reply) => {
    try { return await archiveProspect(adminId(req), idOf(req)); } catch (e) { return fail(reply, e); }
  });
  admin.post('/api/admin/prospects/:id/transfer', { ...ADMIN, bodyLimit: 1024 }, async (req, reply) => {
    try {
      const b = z.object({ user_id: z.number().int().positive(), accept_unverified: z.boolean().optional() }).strict().parse(req.body);
      return await transferProspect(adminId(req), idOf(req), b.user_id, { acceptUnverified: b.accept_unverified === true });
    } catch (e) { return fail(reply, e); }
  });

  // Черновики объявлений
  admin.post('/api/admin/prospects/:id/listings', { ...ADMIN, bodyLimit: 16 * 1024 }, async (req, reply) => {
    try { const r = await createPreparedListing(adminId(req), { prospectId: idOf(req) }, req.body); return reply.code(r.created ? 201 : 200).send(r); } catch (e) { return fail(reply, e); }
  });
  admin.post('/api/admin/users/:id/draft-listings', { ...ADMIN, bodyLimit: 16 * 1024 }, async (req, reply) => {
    try { const r = await createPreparedListing(adminId(req), { ownerId: idOf(req) }, req.body); return reply.code(r.created ? 201 : 200).send(r); } catch (e) { return fail(reply, e); }
  });
  admin.get('/api/admin/draft-listings/:id', ADMIN, async (req, reply) => {
    const f = await getEditForm(adminId(req), idOf(req), { admin: true }); return f ? { listing: f } : reply.code(404).send({ error: 'notfound' });
  });
  admin.patch('/api/admin/draft-listings/:id', { ...ADMIN, bodyLimit: 16 * 1024 }, async (req, reply) => {
    try { return await editWebListing(adminId(req), idOf(req), req.body, { admin: true }); } catch (e) { return fail(reply, e); }
  });
  admin.delete('/api/admin/draft-listings/:id', ADMIN, async (req, reply) => {
    try { return await deletePreparedDraft(adminId(req), idOf(req)); } catch (e) { return fail(reply, e); }
  });
}
