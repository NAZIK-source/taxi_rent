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
import { brandDisplay, getOwnPhoto, listOwnerPage, PUBLIC_STATUSES } from '../services/listings.js';
import { ipKey, throttleCount, throttleHit } from '../services/throttle.js';
import { sendTelegramPhoto } from './server.js';

const lim = (max: number, timeWindow: string) => ({ config: { rateLimit: { max, timeWindow } } });
const UNAUTH = { error: 'unauthorized' };
const FAIL_LIMIT = 20, FAIL_WINDOW = 15 * 60_000;

export const STATUS_LABEL: Record<string, string> = {
  active: 'Свободна', rented: 'Занята', paused: 'На паузе', pending: 'На модерации', rejected: 'Отклонено', blocked: 'Заблокировано', draft: 'Черновик',
};

/** Явный DTO собственного объявления: без owner_id, контактов, Telegram-идентификаторов, причин модерации и прочих внутренних полей. */
export function ownListingDto(l: any, photoBase: string) {
  const publicStatus = PUBLIC_STATUSES.includes(l.status);
  const photoId = Array.isArray(l.photo_ids) && l.photo_ids.length ? Number(l.photo_ids[0]) : null;
  return {
    id: Number(l.id),
    title: brandDisplay(l.title ?? `${l.make} ${l.model} ${l.year}`),
    make: brandDisplay(String(l.make)), model: String(l.model), year: Number(l.year), city: String(l.city),
    price_day: l.price_day ?? null, price_week: l.price_week ?? null, price_month: l.price_month ?? null,
    status: String(l.status), status_label: STATUS_LABEL[l.status] ?? 'На модерации',
    public_url: publicStatus ? `/car/?id=${Number(l.id)}` : null,
    // опубликованное фото — публичным адресом (как на сайте); неопубликованное — только через защищённую выдачу владельцу
    photo_url: photoId === null ? null : publicStatus ? `/api/photos/${photoId}` : `${photoBase}/${photoId}`,
    updated_at: l.updated_at,
  };
}
export async function ownListingsPage(userId: number, query: any, photoBase: string) {
  const limit = Math.min(50, Math.max(1, Number.parseInt(String(query?.limit ?? '20'), 10) || 20));
  const offset = Math.max(0, Number.parseInt(String(query?.offset ?? '0'), 10) || 0);
  const r = await listOwnerPage(userId, limit, offset);
  const next = offset + r.items.length;
  return { total: r.total, items: r.items.map((l: any) => ownListingDto(l, photoBase)), next_offset: next < r.total ? next : null };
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
    return { authenticated: true, user: { name: (p.name ?? '').trim().slice(0, 80) || null, initials: initialsOf(p.name) } };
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
    const u = (await q<{ name: string | null; phone: string | null }>('SELECT name, phone FROM users WHERE id=$1', [p.userId]))[0];
    const ids = await listIdentities(p.userId);
    return {
      name: (u?.name ?? '').trim().slice(0, 80) || null, initials: initialsOf(u?.name), phone: u?.phone ?? null,
      providers: ids.filter((i) => i.verified_at).map((i) => i.provider),      // только тип способа входа, без внешних идентификаторов
    };
  });
  app.get('/api/web/me/listings', lim(120, '1 minute'), async (req, reply) => {
    const p = await cookieUser(req);                                        // владелец определяется сервером из сессии; owner_id от клиента не принимается
    if (!p) return reply.code(401).send(UNAUTH);
    return ownListingsPage(p.userId, req.query, '/api/web/me/photos');
  });
  app.get('/api/web/me/photos/:id', lim(120, '1 minute'), async (req, reply) => {
    const p = await cookieUser(req);
    if (!p) return reply.code(401).send(UNAUTH);
    const id = Number.parseInt(String((req.params as any).id), 10);
    if (!Number.isSafeInteger(id) || id < 1) return reply.code(404).send({ error: 'Не найдено' });
    return sendTelegramPhoto(opts.bot, await getOwnPhoto(id, p.userId), reply, false);     // private, no-store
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
