import { sendStats } from './statsRoutes.js';
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Bot } from 'grammy';
import { config } from '../config.js';
import { q } from '../db.js';
import { FailureLimiter, authenticate } from './authGuard.js';
import {
  clearPollCookie, clearSessionCookies, COOKIE, cookiesOf, csrfOk, initialsOf, pollCookiesOf, readPollCookie, rotationRequestId, setPollCookie, setSessionCookies,
} from './webAuth.js';
import { describeClient } from '../services/clientContext.js';
import { notifyAuthEvent } from '../bot/authNotice.js';
import { verifyAccessToken } from '../services/jwt.js';
import { loadSessionPrincipal, refreshSession, revokeByRefreshToken, revokeSession } from '../services/sessions.js';
import { cancelLogin, CHALLENGE_TTL_MS, createChallenge, pollLogin } from '../services/telegramLogin.js';
import { listIdentities } from '../services/authIdentities.js';
import {
  archiveListingChecked, brandDisplay, changeOwnerStatus, changePrice, getOwnListing, getOwnPhoto, listOwnerPage, OWNER_FILTERS, ownerCounts, PUBLIC_STATUSES,
  type OwnerFilter, type OwnerStatus,
} from '../services/listings.js';
import { channelPostUrl } from '../services/channel.js';
import { getProfile, ProfileError, updateProfile } from '../services/profile.js';
import { levelForOwner } from '../services/levels.js';
import { avatarVersion, getAvatar } from '../services/avatar.js';
import { ipKey, throttleCount, throttleHit } from '../services/throttle.js';
import { sendTelegramPhoto } from './server.js';
import { registerEmailRoutes } from './emailAuthRoutes.js';
import { emailLoginEnabled } from '../services/mailer.js';
import { ContactError, contactPhoneOf, NotPendingError, PhoneFromBotError, registrationPending, setContactPhone } from '../services/registration.js';
import { maskEmail } from '../services/emailLogin.js';
import { hasPassword } from '../services/password.js';
import { createWebListing, createWebSpecialListing, editWebSpecialListing, WebListingError, WEB_MIN_PHOTOS } from '../services/webListing.js';
import { getSpecialForm, listOwnSpecial, PRICE_UNITS, SPECIAL_CATEGORIES } from '../services/specialListings.js';
import { acquireUploadSlot, deleteStaged, DRAFT_ID_RE, listDraftPhotos, readStagedThumb, StagingError, uploadStaged, type StagedPhoto } from '../services/photoStaging.js';
import { photoStorage } from '../services/photoStorage.js';
import { photoLimit } from '../services/photoLimit.js';
import { PhotoError, PHOTO_MAX_INPUT_BYTES } from '../services/photoProcess.js';
import { routeToModeration } from '../services/automod.js';
import { checkDeletionConfirmation, createReport, DeletionError, issueDeletionConfirmation, notifyReport, ReportError, requestAccountDeletion } from '../services/compliance.js';
import { BlockError, blockOwnerOfListing, listBlockedOwners, unblockOwner } from '../services/userBlocks.js';
import { editWebListing, EditError, getEditForm } from '../services/listingEdit.js';
import { submitDraft, ProspectError } from '../services/prospects.js';

const PRICE_STATUSES = ['pending', 'active', 'paused', 'rented'] as const;
const lim = (max: number, timeWindow: string) => ({ config: { rateLimit: { max, timeWindow } } });
const UNAUTH = { error: 'unauthorized' };
const FAIL_LIMIT = 20, FAIL_WINDOW = 15 * 60_000;

export const STATUS_LABEL: Record<string, string> = {
  active: 'Свободна', rented: 'Занята', paused: 'На паузе', pending: 'На модерации', rejected: 'Отклонено', blocked: 'Заблокировано', draft: 'Черновик',
};

/** Действия, допустимые владельцу в данном статусе (ровно те, что разрешает бот): to_<статус> — смена статуса, price, archive. Модерацию это не обходит. */
export function ownerActions(status: string): string[] {
  switch (status) {
    case 'active': return ['to_rented', 'to_paused', 'price', 'edit', 'archive'];
    case 'rented': return ['to_active', 'to_paused', 'price', 'edit', 'archive'];
    case 'paused': return ['to_active', 'to_rented', 'price', 'edit', 'archive'];
    case 'pending': return ['price', 'edit', 'archive'];
    case 'rejected': return ['edit', 'archive'];
    case 'draft': return ['edit', 'submit', 'archive'];                      // черновик (в т.ч. подготовленный администратором): проверить, исправить, отправить на модерацию
    case 'blocked': return ['archive'];
    default: return [];                                                    // archived: действий нет, восстановления нет
  }
}

/** Явный DTO собственного объявления: без owner_id, контактов, Telegram-идентификаторов и прочих внутренних полей. Причина отказа — только для rejected. */
export function ownListingDto(l: any, photoBase: string) {
  // Объявления тестового аккаунта публично не показываются: у них нет публичных адресов, фото — только защищённой выдачей владельцу.
  const publicStatus = PUBLIC_STATUSES.includes(l.status) && !l.is_test;
  const photoId = Array.isArray(l.photo_ids) && l.photo_ids.length ? Number(l.photo_ids[0]) : null;
  return {
    id: Number(l.id),
    title: brandDisplay(l.title ?? `${l.make} ${l.model} ${l.year}`),
    make: brandDisplay(String(l.make)), model: String(l.model), year: Number(l.year), city: String(l.city),
    price_day: l.price_day ?? null, price_week: l.price_week ?? null, price_month: l.price_month ?? null,
    status: String(l.status), status_label: STATUS_LABEL[l.status] ?? 'На модерации',
    views: Number(l.views ?? 0),
    needs_review: l.needs_review === true,                   // правка занятой/приостановленной машины на проверке (статус сохранён)
    reject_reason: l.status === 'rejected' && l.reject_reason ? String(l.reject_reason).slice(0, 500) : null,
    actions: ownerActions(String(l.status)),
    version: String(l.version ?? ''),                        // точная версия карточки (строка) для проверки актуальности при опасных действиях
    public_url: publicStatus ? `/car/?id=${Number(l.id)}` : null,
    channel_url: publicStatus && l.channel_message_id ? channelPostUrl({ message_id: l.channel_message_id }) : null,
    // опубликованное фото — публичным адресом (как на сайте); неопубликованное — только через защищённую выдачу владельцу
    photo_url: photoId === null ? null : publicStatus ? `/api/photos/${photoId}` : `${photoBase}/${photoId}`,
    updated_at: l.updated_at,
  };
}
export async function ownListingsPage(userId: number, query: any, photoBase: string) {
  const limit = Math.min(50, Math.max(1, Number.parseInt(String(query?.limit ?? '20'), 10) || 20));
  const offset = Math.max(0, Number.parseInt(String(query?.offset ?? '0'), 10) || 0);
  const f = String(query?.status ?? 'all');
  const filter: OwnerFilter = (OWNER_FILTERS as readonly string[]).includes(f) ? (f as OwnerFilter) : 'all';
  const [r, counts] = await Promise.all([listOwnerPage(userId, limit, offset, filter), ownerCounts(userId)]);
  const next = offset + r.items.length;
  return { filter, total: r.total, counts, items: r.items.map((l: any) => ownListingDto(l, photoBase)), next_offset: next < r.total ? next : null };
}

/**
 * Веб-вход через Telegram-бота и приватные маршруты владельца.
 *  /api/web/*  — для сайта: только cookie, same-origin, CSRF-защита, Cache-Control: no-store, CORS не включается.
 *  /api/me/listings, /api/me/photos/:id — те же данные для других клиентов по Bearer-токену (мобильные приложения).
 * Существующий JSON-API (/api/auth/*) не меняется.
 */
export async function registerWebAuthRoutes(app: FastifyInstance, opts: { bot?: Bot } = {}) {
  const failures = new FailureLimiter();
  app.addHook('onSend', async (_req, reply) => { reply.header('Cache-Control', 'no-store'); });

  const ctxOf = (req: FastifyRequest) => { const ua = String(req.headers['user-agent'] ?? ''); return { ip: req.ip, userAgent: ua, deviceLabel: describeClient(ua, req.ip).summary }; };
  const linkable = () => !!config.botToken && !!config.botUsername;
  const failKey = (req: FastifyRequest) => ipKey('webfail', req.ip);
  const tooMany = async (req: FastifyRequest) => (await throttleCount(failKey(req), FAIL_WINDOW)) >= FAIL_LIMIT;
  const forbidden = (reply: FastifyReply) => reply.code(403).send({ error: 'forbidden' });

  /** Пользователь из cookie Access-токена; сессия и пользователь проверяются в БД на каждом запросе (отзыв и блокировка действуют сразу). */
  async function cookieUser(req: FastifyRequest) {
    const at = cookiesOf(req)[COOKIE.access];
    if (!at) return null;
    const v = await verifyAccessToken(at);
    if (!v.ok) return null;
    return loadSessionPrincipal(v.claims.userId, v.claims.sessionId);
  }

  registerEmailRoutes(app, { cookieUser, ctxOf, bot: opts.bot });

  // ───── вход ─────
  app.post('/api/web/auth/challenge', lim(30, '1 minute'), async (req, reply) => {
    if (!csrfOk(req)) return forbidden(reply);
    if (!linkable()) return reply.code(503).send({ error: 'telegram_auth_unavailable' });
    if ((await throttleHit(ipKey('webchal', req.ip), 10 * 60_000)) > 10) return reply.code(429).send({ error: 'rate_limited' });
    for (const prev of pollCookiesOf(req)) {                            // повторное начало входа: прежние попытки закрываются, их cookie стираются (только их)
      await cancelLogin(prev.id, prev.secret).catch(() => {}); clearPollCookie(reply, prev.id);
    }
    const c = await createChallenge('login', { ip: req.ip, userAgent: String(req.headers['user-agent'] ?? '') });
    setPollCookie(reply, c.id, c.pollSecret, Math.floor(CHALLENGE_TTL_MS / 1000) + 60);   // секрет опроса — только в HttpOnly-cookie
    return reply.code(201).send({
      challenge_id: c.id, deep_link: `https://t.me/${config.botUsername}?start=${c.startToken}`, match_number: c.matchNumber,
      expires_in: Math.floor(CHALLENGE_TTL_MS / 1000), expires_at: c.expiresAt, poll_interval: 2,
    });
  });

  app.post('/api/web/auth/challenge/:id/poll', lim(120, '1 minute'), async (req, reply) => {
    if (!csrfOk(req)) return forbidden(reply);
    if (await tooMany(req)) return reply.code(429).send({ error: 'rate_limited' });
    const id = String((req.params as any).id);
    // Опрос принимается только при наличии cookie ИМЕННО этой попытки: отменённый/замещённый challenge больше ничего не выдаст.
    const pc = readPollCookie(req, id);
    if (!pc) return reply.code(404).send({ status: 'gone' });
    const r = await pollLogin(pc.id, pc.secret, ctxOf(req));
    switch (r.status) {
      case 'ok': {
        setSessionCookies(reply, r.tokens); clearPollCookie(reply, pc.id);
        if (r.notice && !r.replayed) void notifyAuthEvent(opts.bot?.api, 'login', r.notice);
        return { status: 'ok' };
      }
      case 'pending': return { status: 'pending' };
      case 'denied': case 'expired': clearPollCookie(reply, pc.id); return { status: r.status };
      case 'failed': clearPollCookie(reply, pc.id); return reply.code(403).send({ status: 'failed' });          // например, пользователь заблокирован; причина не раскрывается
      default: await throttleHit(failKey(req), FAIL_WINDOW); return reply.code(404).send({ status: 'gone' });
    }
  });

  app.post('/api/web/auth/challenge/:id/cancel', lim(60, '1 minute'), async (req, reply) => {
    if (!csrfOk(req)) return forbidden(reply);
    const id = String((req.params as any).id);
    const pc = readPollCookie(req, id);
    if (!pc) return { ok: true };
    clearPollCookie(reply, id);                                          // только cookie этой попытки
    // Сессионные cookie отмена НЕ трогает: ответ запоздавшей отмены не должен стирать сессию более нового входа.
    // Если опрос успел выдать сессию, сервер отзывает её; устаревшие токены в браузере мертвы (проверка в БД на каждом запросе).
    await cancelLogin(pc.id, pc.secret);
    return { ok: true };
  });

  // ───── сессия ─────
  app.get('/api/web/session', lim(120, '1 minute'), async (req) => {
    const p = await cookieUser(req);
    if (!p) return { authenticated: false };
    const row = (await q<{ fleet_name: string | null; av: string | null }>('SELECT fleet_name, (SELECT version FROM user_avatars WHERE user_id=$1) AS av FROM users WHERE id=$1', [p.userId]))[0];
    const f = row?.fleet_name;
    const shown = (f ?? '').trim() || (p.name ?? '').trim();                // в шапке — то же имя, что и в кабинете (бренд компании или имя)
    return { authenticated: true, user: { name: shown.slice(0, 80) || null, initials: initialsOf(shown), avatar_v: row?.av ?? null, admin: p.roles.includes('admin'), registration: (await registrationPending(p.userId)) ? 'pending' : null, has_telegram: (await q(`SELECT 1 FROM auth_identities WHERE user_id=$1 AND provider='telegram' AND verified_at IS NOT NULL`, [p.userId])).length > 0, sid: createHash('sha256').update('cab-sid:' + p.sessionId).digest('hex').slice(0, 16) } };   // sid — не идентификатор пользователя: меняется при каждом новом входе, нужен вкладке, чтобы заметить смену аккаунта
  });

  // Обновление: параллельные вкладки отправляют один и тот же cookie → один request_id → один результат (без ложного отзыва).
  app.post('/api/web/auth/refresh', lim(60, '1 minute'), async (req, reply) => {
    if (!csrfOk(req)) return forbidden(reply);
    if (failures.blocked(req.ip)) return reply.code(429).send({ error: 'rate_limited' });
    const rt = cookiesOf(req)[COOKIE.refresh];
    if (!rt) { clearSessionCookies(reply); return reply.code(401).send(UNAUTH); }
    const r = await refreshSession(rt, rotationRequestId(rt));
    if (!r.ok) { failures.fail(req.ip); clearSessionCookies(reply); return reply.code(401).send(UNAUTH); }
    failures.ok(req.ip);
    setSessionCookies(reply, r.tokens);
    return { ok: true };
  });

  // Выход: сессия отзывается на сервере. Сбой отзыва — не «успех»: cookie остаются, клиент получает ошибку и может повторить.
  app.post('/api/web/auth/logout', lim(30, '1 minute'), async (req, reply) => {
    if (!csrfOk(req)) return forbidden(reply);
    const ck = cookiesOf(req);
    try {
      let revoked = false;
      if (ck[COOKIE.refresh]) revoked = await revokeByRefreshToken(ck[COOKIE.refresh]);
      if (!revoked && ck[COOKIE.access]) {
        const v = await verifyAccessToken(ck[COOKIE.access]);
        if (v.ok) revoked = await revokeSession(v.claims.userId, v.claims.sessionId, 'logout');
      }
      void revoked;                                                     // неизвестная/уже отозванная сессия — клиент всё равно выходит
    } catch (e) {
      console.error('web.logout', (e as any)?.name);
      return reply.code(503).send({ error: 'logout_failed' });
    }
    clearSessionCookies(reply); for (const p of pollCookiesOf(req)) clearPollCookie(reply, p.id);
    return { ok: true };
  });

  // ───── кабинет ─────
  app.get('/api/web/me', lim(120, '1 minute'), async (req, reply) => {
    const p = await cookieUser(req);
    if (!p) return reply.code(401).send(UNAUTH);
    const u = (await q<{ name: string | null; phone: string | null; fleet_name: string | null }>('SELECT name, phone, fleet_name FROM users WHERE id=$1', [p.userId]))[0];
    const ids = await listIdentities(p.userId);
    const shown = (u?.fleet_name ?? '').trim() || (u?.name ?? '').trim();                // компания — бренд, частное лицо — имя
    return {
      name: shown.slice(0, 80) || null, initials: initialsOf(shown), phone: u?.phone ?? null,
      providers: ids.filter((i) => i.verified_at).map((i) => i.provider),      // только тип способа входа, без внешних идентификаторов
    };
  });
  app.get('/api/web/me/listings', lim(120, '1 minute'), async (req, reply) => {
    const p = await cookieUser(req);                                        // владелец определяется сервером из сессии; owner_id от клиента не принимается
    if (!p) return reply.code(401).send(UNAUTH);
    return ownListingsPage(p.userId, req.query, '/api/web/me/photos');
  });
  app.get('/api/web/me/stats', lim(60, '1 minute'), async (req, reply) => {
    const p = await cookieUser(req);
    if (!p) return reply.code(401).send(UNAUTH);
    return sendStats(req, reply, p.userId, false);
  });
  app.get('/api/web/me/stats.xlsx', lim(20, '1 minute'), async (req, reply) => {
    const p = await cookieUser(req);
    if (!p) return reply.code(401).send(UNAUTH);
    return sendStats(req, reply, p.userId, true);
  });
  // ───── профиль ─────
  const webListingsOn = () => !!config.webListingsEnabled && !!photoStorage();
  const profileJson = async (userId: number) => {
    const [pr, u] = await Promise.all([getProfile(userId), q<{ phone: string | null }>('SELECT phone FROM users WHERE id=$1', [userId])]);
    const ids = await listIdentities(userId);
    const ver = ids.filter((i) => i.verified_at); const mail = ver.find((i) => i.provider === 'email');
    return { ...pr, initials: initialsOf(pr?.company_name ?? pr?.name), phone: u[0]?.phone ?? null, providers: ver.map((i) => i.provider),
      contact_phone: await contactPhoneOf(userId), email_masked: mail ? maskEmail(mail.provider_uid) : null, has_password: await hasPassword(userId),
      can_link: { email: emailLoginEnabled() && !mail, telegram: linkable() && !ver.some((i) => i.provider === 'telegram') }, level: await levelForOwner(userId), avatar_v: await avatarVersion(userId), web_listings: webListingsOn() };
  };
  app.get('/api/web/me/profile', lim(120, '1 minute'), async (req, reply) => {
    const p = await cookieUser(req);
    if (!p) return reply.code(401).send(UNAUTH);
    return profileJson(p.userId);
  });
  // До разбора тела (оно может содержать фото до 2 МБ): CSRF и сессия проверяются в onRequest, чужой запрос большое тело не вычитывает.
  const profileAuth = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!csrfOk(req)) return forbidden(reply);
    if (!(await cookieUser(req))) return reply.code(401).send(UNAUTH);
  };
  app.put('/api/web/me/profile', { ...lim(30, '1 minute'), bodyLimit: 3 * 1024 * 1024, onRequest: profileAuth }, async (req, reply) => {
    const p = await cookieUser(req);                                       // меняется только профиль пользователя из сессии
    if (!p) return reply.code(401).send(UNAUTH);
    const b = (req.body ?? {}) as Record<string, unknown>;
    try { await updateProfile(p.userId, { type: b.type, name: b.name, company_name: b.company_name, avatar: b.avatar }); }
    catch (e) {
      if (e instanceof ProfileError) return reply.code(422).send({ error: 'invalid', field: e.field, message: e.message });
      throw e;
    }
    return profileJson(p.userId);
  });
  // Фото только владельцу из сессии; байты не попадают ни в какой другой ответ (профиль и сессия отдают лишь версию). no-store: общий кэш исключён.
  app.get('/api/web/me/avatar', lim(240, '1 minute'), async (req, reply) => {
    const p = await cookieUser(req);
    if (!p) return reply.code(401).send(UNAUTH);
    const a = await getAvatar(p.userId);
    if (!a) return reply.code(404).send({ error: 'not_found' });
    return reply.header('Content-Type', a.contentType).header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff').send(a.data);
  });

  // ───── управление своими объявлениями ─────
  const PHOTO_BASE = '/api/web/me/photos';
  /** Единый ответ после действия: свежее объявление (или null) + счётчики. Чужое и несуществующее неотличимы (404). */
  const listingReply = async (reply: FastifyReply, code: number, userId: number, id: number, extra: object) => {
    const [row, counts] = await Promise.all([getOwnListing(id, userId), ownerCounts(userId)]);
    return reply.code(code).send({ ...extra, listing: row ? ownListingDto(row, PHOTO_BASE) : null, counts });
  };
  const idOf = (req: FastifyRequest) => { const n = Number.parseInt(String((req.params as any).id), 10); return Number.isSafeInteger(n) && n > 0 ? n : null; };

  app.post('/api/web/me/listings/:id/status', lim(60, '1 minute'), async (req, reply) => {
    if (!csrfOk(req)) return forbidden(reply);
    const p = await cookieUser(req);
    if (!p) return reply.code(401).send(UNAUTH);
    const id = idOf(req); const b = (req.body ?? {}) as Record<string, unknown>;
    if (id === null) return reply.code(404).send({ error: 'not_found' });
    if (b.status !== 'active' && b.status !== 'rented' && b.status !== 'paused') return reply.code(422).send({ error: 'invalid', message: 'Недопустимый статус' });
    const KNOWN = ['draft', 'pending', 'active', 'paused', 'rented', 'rejected', 'blocked', 'archived'];
    if (typeof b.from !== 'string' || !KNOWN.includes(b.from)) return reply.code(422).send({ error: 'invalid', field: 'from', message: 'Не указан статус, который вы видели. Обновите страницу.' });
    const r = await changeOwnerStatus(id, p.userId, b.status as OwnerStatus, { expectedFrom: b.from });
    if (r.result === 'notfound') return reply.code(404).send({ error: 'not_found' });
    if (r.result === 'forbidden') return listingReply(reply, 409, p.userId, id, { error: 'forbidden', message: 'Сейчас этот статус установить нельзя' });
    if (r.result === 'stale') return listingReply(reply, 409, p.userId, id, { error: 'stale', message: 'Объявление уже изменено (например, в боте). Показаны актуальные данные.' });
    return listingReply(reply, 200, p.userId, id, { ok: true, changed: r.result === 'changed' });
  });

  app.post('/api/web/me/listings/:id/price', lim(60, '1 minute'), async (req, reply) => {
    if (!csrfOk(req)) return forbidden(reply);
    const p = await cookieUser(req);
    if (!p) return reply.code(401).send(UNAUTH);
    const id = idOf(req); const b = (req.body ?? {}) as Record<string, unknown>;
    if (id === null) return reply.code(404).send({ error: 'not_found' });
    const price = typeof b.price_day === 'number' ? b.price_day : typeof b.price_day === 'string' && /^\d{1,8}$/.test(b.price_day.trim()) ? Number(b.price_day) : NaN;
    if (!Number.isInteger(price) || price < 1 || price > 10_000_000) return reply.code(422).send({ error: 'invalid', field: 'price_day', message: 'Цена за сутки — целое число от 1 до 10 000 000 ₸' });
    const cur = b.current_price_day;                                        // прежняя цена обязательна: число или явный null (недельный/месячный тариф без суточной)
    if (!('current_price_day' in b) || !(cur === null || (typeof cur === 'number' && Number.isInteger(cur) && cur >= 1 && cur <= 10_000_000)))
      return reply.code(422).send({ error: 'invalid', field: 'current_price_day', message: 'Не указана прежняя цена. Обновите страницу.' });
    const r = await changePrice(id, p.userId, price, { expectedPrice: cur as number | null, allowedStatuses: PRICE_STATUSES });
    if (!r) return reply.code(404).send({ error: 'not_found' });
    if (r.forbidden) return listingReply(reply, 409, p.userId, id, { error: 'forbidden', message: 'Для этого статуса цену изменить нельзя' });
    if (r.stale) return listingReply(reply, 409, p.userId, id, { error: 'stale', message: 'Цена уже изменена (например, в боте). Показана актуальная.' });
    return listingReply(reply, 200, p.userId, id, { ok: true, changed: r.changed });
  });

  app.post('/api/web/me/listings/:id/archive', lim(30, '1 minute'), async (req, reply) => {
    if (!csrfOk(req)) return forbidden(reply);
    const p = await cookieUser(req);
    if (!p) return reply.code(401).send(UNAUTH);
    const id = idOf(req);
    if (id === null) return reply.code(404).send({ error: 'not_found' });
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (typeof b.version !== 'string' || !/^[0-9a-f]{32}$/.test(b.version)) return reply.code(422).send({ error: 'invalid', field: 'version', message: 'Не указана версия объявления. Обновите страницу.' });
    const r = await archiveListingChecked(id, p.userId, { expectedVersion: b.version });   // владелец, версия, архив и очередь канала — одна транзакция
    if (r === 'notfound') return reply.code(404).send({ error: 'not_found' });
    if (r === 'stale') return listingReply(reply, 409, p.userId, id, { error: 'stale', message: 'Объявление изменилось (например, в боте). Проверьте данные и подтвердите архив заново.' });
    return listingReply(reply, 200, p.userId, id, { ok: true, changed: r === 'archived' });      // повтор — тоже 200 (идемпотентно)
  });

  // ───── подтверждение черновика владельцем (в т.ч. подготовленного администратором): draft → pending, дальше обычная модерация ─────
  const SUBMIT_HTTP: Record<string, number> = { notfound: 404, forbidden: 409, blocked: 403, photos_required: 422, contact_required: 422, too_many_pending: 429, terms_required: 422, stale: 409 };
  app.post('/api/web/me/listings/:id/submit', { ...lim(20, '1 minute'), bodyLimit: 1024 }, async (req, reply) => {
    if (!csrfOk(req)) return forbidden(reply);
    const p = await cookieUser(req);
    if (!p) return reply.code(401).send(UNAUTH);
    const id = idOf(req); const b = (req.body ?? {}) as Record<string, unknown>;
    if (id === null) return reply.code(404).send({ error: 'not_found' });
    try {
      const r = await submitDraft(p.userId, id, { acceptTerms: b.accept_terms === true, expectedVersion: typeof b.version === 'string' && /^[0-9a-f]{32}$/.test(b.version) ? b.version : undefined });
      if (r.changed) routeToModeration(opts.bot?.api, id).catch((e) => console.error('web.moderation', e?.name ?? 'error'));
      return listingReply(reply, 200, p.userId, id, { ok: true, changed: r.changed });
    } catch (e) {
      if (e instanceof ProspectError) return reply.code(SUBMIT_HTTP[e.code] ?? 500).send({ error: e.code, message: e.message });
      throw e;
    }
  });

  // ───── редактирование своего объявления ─────
  app.get('/api/web/me/listings/:id/edit', lim(120, '1 minute'), async (req, reply) => {
    const p = await cookieUser(req);
    if (!p) return reply.code(401).send(UNAUTH);
    const id = idOf(req); if (id === null) return reply.code(404).send({ error: 'not_found' });
    const f = await getEditForm(p.userId, id);
    if (!f || !ownerActions(f.status).includes('edit')) return reply.code(404).send({ error: 'not_found' });
    return { listing: { ...f, photos: f.photos.map((pid: number) => ({ id: pid, url: `/api/web/me/photos/${pid}` })) } };
  });
  const EDIT_HTTP: Record<string, number> = { invalid: 422, notfound: 404, forbidden: 409, blocked: 403, rate: 429, photos_required: 422, photos_gone: 409, storage: 503, unknown: 503 };
  app.patch('/api/web/me/listings/:id', { ...lim(20, '1 minute'), bodyLimit: 16 * 1024 }, async (req, reply) => {
    if (!csrfOk(req)) return forbidden(reply);
    const p = await cookieUser(req);                                        // владелец — только пользователь из сессии; owner_id из тела не принимается
    if (!p) return reply.code(401).send(UNAUTH);
    if (wrongAccount(req, p.userId)) return accountChanged(reply);
    const id = idOf(req); if (id === null) return reply.code(404).send({ error: 'not_found' });
    try {
      const r = await editWebListing(p.userId, id, req.body);
      if (r.changed && r.moderation !== 'none') routeToModeration(opts.bot?.api, id, true).catch((e) => console.error('web.moderation', e?.name ?? 'error'));
      return listingReply(reply, 200, p.userId, id, { ok: true, changed: r.changed, moderation: r.moderation });
    } catch (e) {
      if (e instanceof EditError) return reply.code(EDIT_HTTP[e.code] ?? 500).send({ error: e.code, field: e.field, message: e.message });
      throw e;
    }
  });

  app.get('/api/web/me/photos/:id', lim(120, '1 minute'), async (req, reply) => {
    const p = await cookieUser(req);
    if (!p) return reply.code(401).send(UNAUTH);
    const id = Number.parseInt(String((req.params as any).id), 10);
    if (!Number.isSafeInteger(id) || id < 1) return reply.code(404).send({ error: 'Не найдено' });
    return sendTelegramPhoto(opts.bot, await getOwnPhoto(id, p.userId), reply, false);     // private, no-store
  });

  // ───── создание объявления через сайт (этап B1) ─────
  // Загрузка — сырые байты изображения (Content-Type image/jpeg|png|webp), без multipart: размер ограничен до чтения тела.
  app.addContentTypeParser(['image/jpeg', 'image/png', 'image/webp'], { parseAs: 'buffer', bodyLimit: PHOTO_MAX_INPUT_BYTES + 1024 }, (_req, body, done) => done(null, body));
  const stagedDto = (p: StagedPhoto) => ({ id: Number(p.id), url: `/api/web/me/staged-photos/${Number(p.id)}`, width: p.width, height: p.height, bytes: p.bytes, expires_at: p.expires_at });
  // Привязка операции формы к аккаунту: страница шлёт X-Place-Key (ключ аккаунта, выданный listing-form). Если сессия за время запроса/обновления токена
  // оказалась ДРУГОЙ (вход в другой вкладке), операция не выполняется. Заголовка нет (приложения, скрипты) — проверки нет.
  const placeKeyOf = (userId: number) => createHash('sha256').update('place-draft:' + userId).digest('hex').slice(0, 16);
  const wrongAccount = (req: FastifyRequest, userId: number) => { const k = req.headers['x-place-key']; return typeof k === 'string' && k !== placeKeyOf(userId); };
  const accountChanged = (reply: FastifyReply) => reply.code(409).send({ error: 'account_changed', message: 'Аккаунт изменился. Обновите страницу' });
  const draftOf = (req: FastifyRequest) => { const d = String((req.query as any)?.draft ?? ''); return DRAFT_ID_RE.test(d) ? d : null; };
  const STAGING_HTTP: Record<string, [number, string]> = {
    disabled: [503, 'Загрузка фото через сайт сейчас недоступна'], draft_full: [409, 'Уже загружено максимальное число фотографий'],
    quota: [429, 'Слишком много неиспользованных загрузок. Удалите лишние или создайте объявление'], rate: [429, 'Слишком много загрузок. Попробуйте позже'],
    storage_full: [503, 'Хранилище временно недоступно'], storage: [503, 'Хранилище временно недоступно'], gone: [422, 'Некорректный запрос'],
    format: [415, 'Нужна фотография JPEG, PNG или WebP'], too_large: [413, 'Фото слишком большое (не более 10 МБ)'], empty: [422, 'Пустой файл'],
    pixels: [422, 'Слишком большое разрешение или размеры фото'], small: [422, 'Фото слишком маленькое'], corrupt: [422, 'Файл не удалось прочитать как фото'],
    output: [422, 'Не удалось обработать фото'], busy: [503, 'Сервер занят обработкой фото, повторите через несколько секунд'],
  };
  const stagingFail = (reply: FastifyReply, code: string) => {
    const [status, message] = STAGING_HTTP[code] ?? [500, 'Ошибка'];
    if (code === 'busy') reply.header('Retry-After', '5');
    return reply.code(status).send({ error: code, message });
  };
  // ДО чтения тела (до 10 МБ): CSRF, сессия, включённость функции и свободный слот загрузки (один на пользователя, три на сервер).
  // Отказ уходит сразу с «Connection: close» — сервер не принимает и не буферизует тело; слот освобождается по закрытию ответа/соединения.
  const uploadSlots = new WeakMap<FastifyRequest, { processing: boolean; release: () => void }>();
  const uploadAuth = async (req: FastifyRequest, reply: FastifyReply) => {
    const early = (code: number, error: string, message: string, retry?: number) => {
      reply.header('Connection', 'close'); if (retry) reply.header('Retry-After', String(retry));
      return reply.code(code).send({ error, message });
    };
    if (!csrfOk(req)) return forbidden(reply);
    const who = await cookieUser(req);
    if (!who) return reply.code(401).send(UNAUTH);
    if (wrongAccount(req, who.userId)) return early(409, 'account_changed', 'Аккаунт изменился. Обновите страницу');
    if (!config.webListingsEnabled || !photoStorage()) return early(503, 'disabled', 'Загрузка фото через сайт сейчас недоступна');
    const p = await cookieUser(req);
    const slot = p ? acquireUploadSlot(p.userId) : 'busy';
    if (typeof slot !== 'function') return early(429, slot === 'user_busy' ? 'upload_in_progress' : 'busy', 'Дождитесь окончания предыдущей загрузки', 3);
    // Слот держится до КОНЦА ОБРАБОТКИ: пока обработчик работает (sharp, запись, БД), обрыв соединения его не освобождает.
    // Пока обработчик не начался (тело ещё читается, отказ парсера/лимита) — освобождаем по закрытию соединения.
    const st = { processing: false, release: slot };
    uploadSlots.set(req, st);
    reply.raw.once('close', () => { if (!st.processing) slot(); });
  };
  app.post('/api/web/me/staged-photos', { ...lim(30, '1 minute'), bodyLimit: PHOTO_MAX_INPUT_BYTES + 1024, onRequest: uploadAuth }, async (req, reply) => {
    const st = uploadSlots.get(req);
    if (st) st.processing = true;                                          // с этого момента слот освобождает только finally ниже
    try {
      const p = await cookieUser(req);
      if (!p) return reply.code(401).send(UNAUTH);
      if (wrongAccount(req, p.userId)) return accountChanged(reply);
      const draft = draftOf(req);
      if (!draft) return reply.code(422).send({ error: 'invalid', field: 'draft', message: 'Не указан черновик' });
      if (!Buffer.isBuffer(req.body)) return stagingFail(reply, 'format');
      try {
        const r = await uploadStaged(p.userId, draft, req.body);
        const photos = await listDraftPhotos(p.userId, draft);
        return reply.code(r.duplicate ? 200 : 201).send({ photo: stagedDto(r.photo), duplicate: r.duplicate, photos: photos.map(stagedDto) });
      } catch (e) {
        if (e instanceof StagingError) return stagingFail(reply, e.code);
        if (e instanceof PhotoError) return stagingFail(reply, e.code);
        throw e;
      }
    } finally { st?.release(); }
  });
  app.get('/api/web/me/staged-photos', lim(120, '1 minute'), async (req, reply) => {
    const p = await cookieUser(req);
    if (!p) return reply.code(401).send(UNAUTH);
    if (wrongAccount(req, p.userId)) return accountChanged(reply);
    const draft = draftOf(req);
    if (!draft) return reply.code(422).send({ error: 'invalid', field: 'draft', message: 'Не указан черновик' });
    return { photos: (await listDraftPhotos(p.userId, draft)).map(stagedDto) };
  });
  app.get('/api/web/me/staged-photos/:id', lim(240, '1 minute'), async (req, reply) => {
    const p = await cookieUser(req);
    if (!p) return reply.code(401).send(UNAUTH);
    const id = idOf(req);
    const data = id === null ? null : await readStagedThumb(p.userId, id);
    if (!data) return reply.code(404).send({ error: 'not_found' });
    return reply.header('Content-Type', 'image/webp').header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff').send(data);
  });
  app.delete('/api/web/me/staged-photos/:id', lim(60, '1 minute'), async (req, reply) => {
    if (!csrfOk(req)) return forbidden(reply);
    const p = await cookieUser(req);
    if (!p) return reply.code(401).send(UNAUTH);
    if (wrongAccount(req, p.userId)) return accountChanged(reply);
    const id = idOf(req);
    const draft = draftOf(req);
    if (!draft) return reply.code(422).send({ error: 'invalid', field: 'draft', message: 'Не указан черновик' });
    try { if (id === null || !(await deleteStaged(p.userId, draft, id))) return reply.code(404).send({ error: 'not_found' }); }
    catch (e) { if (e instanceof StagingError) return stagingFail(reply, e.code); throw e; }
    return { ok: true };
  });

  // Данные для формы размещения: включена ли функция, лимиты, контактный номер аккаунта (его пользователь подтверждает перед отправкой).
  app.get('/api/web/me/listing-form', lim(120, '1 minute'), async (req, reply) => {
    const p = await cookieUser(req);
    if (!p) return reply.code(401).send(UNAUTH);
    const phone = await contactPhoneOf(p.userId);
    const botPhone = (await q<{ phone: string | null }>('SELECT phone FROM users WHERE id=$1', [p.userId]))[0]?.phone ?? null;
    return { enabled: webListingsOn(), min_photos: WEB_MIN_PHOTOS, max_photos: photoLimit({ ownerId: p.userId }), contact_phone: phone, phone_editable: !botPhone, registration_pending: await registrationPending(p.userId),
      draft_key: placeKeyOf(p.userId) };   // ключ локального черновика в браузере: у разных аккаунтов на одном устройстве черновики не смешиваются
  });
  app.put('/api/web/me/contact-phone', lim(20, '1 minute'), async (req, reply) => {
    if (!csrfOk(req)) return forbidden(reply);
    const p = await cookieUser(req);
    if (!p) return reply.code(401).send(UNAUTH);
    if (wrongAccount(req, p.userId)) return accountChanged(reply);
    try { return { ok: true, contact_phone: await setContactPhone(p.userId, (req.body as any)?.phone) }; }
    catch (e) {
      if (e instanceof ContactError) return reply.code(422).send({ error: 'invalid', field: 'phone', message: e.message });
      if (e instanceof PhoneFromBotError) return reply.code(409).send({ error: 'phone_from_telegram', message: e.message });
      if (e instanceof NotPendingError) return reply.code(409).send({ error: 'registration_pending', message: 'Сначала завершите регистрацию: укажите контактный телефон' });
      throw e;
    }
  });

  const LISTING_HTTP: Record<string, number> = {
    disabled: 503, invalid: 422, registration_pending: 409, contact_required: 409, phone_mismatch: 409, blocked: 403, rate: 429, too_many_pending: 429,
    photos_required: 422, photos_gone: 409, storage: 503, unknown: 503,
  };
  app.post('/api/web/me/listings', { ...lim(20, '1 minute'), bodyLimit: 16 * 1024 }, async (req, reply) => {
    if (!csrfOk(req)) return forbidden(reply);
    const p = await cookieUser(req);                                        // владелец — только пользователь из сессии; owner_id из тела не принимается
    if (!p) return reply.code(401).send(UNAUTH);
    if (wrongAccount(req, p.userId)) return accountChanged(reply);
    try {
      const r = await createWebListing(p.userId, req.body);
      if (r.created) routeToModeration(opts.bot?.api, r.id).catch((e) => console.error('web.moderation', e?.name ?? 'error'));
      return listingReply(reply, r.created ? 201 : 200, p.userId, r.id, { ok: true, created: r.created });
    } catch (e) {
      if (e instanceof WebListingError) return reply.code(LISTING_HTTP[e.code] ?? 500).send({ error: e.code, field: e.field, message: e.message });
      throw e;
    }
  });

  // ───── спецтехника: тот же аккаунт, фото и модерация; отдельные от такси данные ─────
  app.get('/api/web/me/special', lim(60, '1 minute'), async (req, reply) => {
    const p = await cookieUser(req);
    if (!p) return reply.code(401).send(UNAUTH);
    return { categories: SPECIAL_CATEGORIES, units: PRICE_UNITS, items: await listOwnSpecial(p.userId) };
  });
  app.get('/api/web/me/special/:id', lim(60, '1 minute'), async (req, reply) => {
    const p = await cookieUser(req);
    if (!p) return reply.code(401).send(UNAUTH);
    const id = idOf(req);
    const l = id ? await getSpecialForm(id, p.userId) : null;
    return l ? { listing: l } : reply.code(404).send({ error: 'not_found' });
  });
  const saveSpecial = async (req: any, reply: any, id: number | null) => {
    if (!csrfOk(req)) return forbidden(reply);
    const p = await cookieUser(req);
    if (!p) return reply.code(401).send(UNAUTH);
    if (wrongAccount(req, p.userId)) return accountChanged(reply);
    try {
      if (id === null) {
        const r = await createWebSpecialListing(p.userId, req.body);
        if (r.created) routeToModeration(opts.bot?.api, r.id).catch((e) => console.error('web.moderation', e?.name ?? 'error'));
        return reply.code(r.created ? 201 : 200).send({ ok: true, ...r });
      }
      if (!(await editWebSpecialListing(p.userId, id, req.body))) return reply.code(404).send({ error: 'not_found' });
      routeToModeration(opts.bot?.api, id, true).catch((e) => console.error('web.moderation', e?.name ?? 'error'));
      return { ok: true, id };
    } catch (e) {
      if (e instanceof WebListingError) return reply.code(LISTING_HTTP[e.code] ?? 500).send({ error: e.code, field: e.field, message: e.message });
      throw e;
    }
  };
  app.post('/api/web/me/special', { ...lim(20, '1 minute'), bodyLimit: 16 * 1024 }, (req, reply) => saveSpecial(req, reply, null));
  app.put('/api/web/me/special/:id', { ...lim(20, '1 minute'), bodyLimit: 16 * 1024 }, async (req, reply) => {
    const id = Number((req.params as any).id);
    return Number.isSafeInteger(id) && id > 0 ? saveSpecial(req, reply, id) : reply.code(404).send({ error: 'not_found' });
  });

  // ───── жалобы и удаление аккаунта (требования Google Play) ─────
  app.post('/api/web/reports', { ...lim(20, '1 minute'), bodyLimit: 4 * 1024 }, async (req, reply) => {
    if (!csrfOk(req)) return forbidden(reply);
    const p = await cookieUser(req);
    if (!p) return reply.code(401).send(UNAUTH);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const idv = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : undefined);
    try {
      const r = await createReport(p.userId, { listingId: idv(b.listing_id), userId: idv(b.user_id), ownerOfListing: b.owner === true, reason: b.reason, details: b.details });
      if (r.created && r.id && opts.bot) notifyReport(opts.bot.api, r.id).catch((e) => console.error('web.notifyReport', e?.name ?? 'error'));
      return reply.code(r.created ? 201 : 200).send({ ok: true, created: r.created });
    } catch (e) {
      if (e instanceof ReportError) return reply.code(e.code === 'not_found' ? 404 : e.code === 'rate' ? 429 : 422).send({ error: e.code, message: e.message });
      throw e;
    }
  });

  // ───── скрыть арендодателя ─────
  app.get('/api/web/me/blocks', lim(60, '1 minute'), async (req, reply) => {
    const p = await cookieUser(req);
    if (!p) return reply.code(401).send(UNAUTH);
    return { items: await listBlockedOwners(p.userId) };
  });
  app.post('/api/web/me/blocks', { ...lim(30, '1 minute'), bodyLimit: 1024 }, async (req, reply) => {
    if (!csrfOk(req)) return forbidden(reply);
    const p = await cookieUser(req);
    if (!p) return reply.code(401).send(UNAUTH);
    const lid = (req.body as any)?.listing_id;
    if (!(typeof lid === 'number' && Number.isSafeInteger(lid) && lid > 0)) return reply.code(422).send({ error: 'invalid', message: 'Не указано объявление' });
    try { const r = await blockOwnerOfListing(p.userId, lid); return reply.code(r.created ? 201 : 200).send({ ok: true, created: r.created }); }
    catch (e) { if (e instanceof BlockError) return reply.code(e.code === 'self' ? 422 : 404).send({ error: e.code, message: e.message }); throw e; }
  });
  app.delete('/api/web/me/blocks/:id', lim(30, '1 minute'), async (req, reply) => {
    if (!csrfOk(req)) return forbidden(reply);
    const p = await cookieUser(req);
    if (!p) return reply.code(401).send(UNAUTH);
    const id = idOf(req); if (id === null) return reply.code(404).send({ error: 'not_found' });
    return (await unblockOwner(p.userId, id)) ? { ok: true } : reply.code(404).send({ error: 'not_found' });
  });

  // окно подтверждения запрашивает одноразовую метку, привязанную к ТЕКУЩЕМУ аккаунту и сессии
  app.post('/api/web/me/delete-account/prepare', { ...lim(20, '10 minutes'), bodyLimit: 1024 }, async (req, reply) => {
    if (!csrfOk(req)) return forbidden(reply);
    const p = await cookieUser(req);
    if (!p) return reply.code(401).send(UNAUTH);
    reply.header('cache-control', 'no-store');
    return issueDeletionConfirmation(p.userId, p.sessionId);
  });
  app.post('/api/web/me/delete-account', { ...lim(5, '10 minutes'), bodyLimit: 1024 }, async (req, reply) => {
    if (!csrfOk(req)) return forbidden(reply);
    const p = await cookieUser(req);
    if (!p) return reply.code(401).send(UNAUTH);
    const b = (req.body ?? {}) as any;
    if (b.confirm !== true) return reply.code(422).send({ error: 'invalid', message: 'Подтвердите удаление аккаунта' });
    if (!checkDeletionConfirmation(b.token, p.userId, p.sessionId))   // метка чужого аккаунта/сессии или просроченная — ничего не удаляем
      return reply.code(409).send({ error: 'confirmation_expired', message: 'Подтверждение устарело или относится к другому входу. Закройте окно, обновите страницу и повторите.' });
    try {
      const r = await requestAccountDeletion(p.userId);
      clearSessionCookies(reply);
      return { ok: true, already: r.already };
    } catch (e) {
      if (e instanceof DeletionError) return reply.code(e.code === 'admin' ? 409 : 404).send({ error: e.code, message: e.message });
      throw e;
    }
  });

  // ───── те же данные для приложений (Bearer) ─────
  const bearer = { preHandler: authenticate(failures, { jwtOnly: true }) };
  app.get('/api/me/listings', { ...bearer, ...lim(120, '1 minute') }, async (req) => ownListingsPage(req.auth!.userId, req.query, '/api/me/photos'));
  app.get('/api/me/photos/:id', { ...bearer, ...lim(120, '1 minute') }, async (req, reply) => {
    const id = Number.parseInt(String((req.params as any).id), 10);
    if (!Number.isSafeInteger(id) || id < 1) return reply.code(404).send({ error: 'Не найдено' });
    return sendTelegramPhoto(opts.bot, await getOwnPhoto(id, req.auth!.userId), reply, false);
  });
}
