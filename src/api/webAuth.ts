import { createHash } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../config.js';

/**
 * Веб-сессия для браузерного сайта (BFF): токены лежат ТОЛЬКО в HttpOnly-cookie и недоступны JavaScript.
 *  tr_at  — Access JWT (Path=/api, живёт ровно столько, сколько токен);
 *  tr_rt  — refresh-токен (Path=/api/web/auth: уходит только на обновление и выход);
 *  tr_pc_<challenge_id> — секрет опроса ожидающего входа (Path=/api/web/auth), по одной cookie на каждую попытку: запоздавший ответ прежней
 *         попытки может поставить или стереть только СВОЮ cookie и не способен затронуть cookie текущей попытки. Секрет не попадает ни в JS, ни в HTML;
 *  tr_s   — НЕ секрет: подсказка «возможно, есть сессия» (значение 1), чтобы анонимный посетитель не делал лишних запросов.
 */
export const COOKIE = { access: 'tr_at', refresh: 'tr_rt', poll: 'tr_pc_', hint: 'tr_s' } as const;
const PATH = { access: '/api', refresh: '/api/web/auth', poll: '/api/web/auth', hint: '/' } as const;

export function serializeCookie(name: string, value: string, o: { path: string; maxAgeSec?: number; httpOnly?: boolean; secure: boolean }): string {
  const parts = [`${name}=${value}`, `Path=${o.path}`, 'SameSite=Strict'];          // без Domain: cookie только для этого хоста
  if (o.maxAgeSec !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(o.maxAgeSec))}`);
  if (o.httpOnly !== false) parts.push('HttpOnly');
  if (o.secure) parts.push('Secure');
  return parts.join('; ');
}
export const parseCookies = (header: string | undefined): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('='); if (i < 1) continue;
    const k = part.slice(0, i).trim(); if (!(k in out)) out[k] = part.slice(i + 1).trim();
  }
  return out;
};
export const cookiesOf = (req: FastifyRequest) => parseCookies(req.headers.cookie);

const secure = () => config.isProd;
/** Set-Cookie, накопленные в ЭТОМ ответе. Fastify сам накапливает повторные reply.header('set-cookie', …), поэтому нельзя передавать ему прежние
 *  значения заново (так появлялось 15 заголовков вместо 4 и nginx отвечал 502 «upstream sent too big header»). Список ведём сами и
 *  записываем в заголовок целиком, предварительно убрав всё, что уже стояло: итог не зависит от того, как именно Fastify накапливает значения. */
const pending = new WeakMap<FastifyReply, Map<string, string>>();
function append(reply: FastifyReply, cookie: string) {
  let m = pending.get(reply); if (!m) { m = new Map(); pending.set(reply, m); }
  const kv = cookie.slice(0, cookie.indexOf(';') < 0 ? undefined : cookie.indexOf(';')); const name = kv.slice(0, kv.indexOf('='));
  const path = /;\s*Path=([^;]*)/i.exec(cookie)?.[1] ?? '';
  m.set(`${name}|${path}`, cookie);                       // одна запись на (имя, Path): более поздняя замещает раннюю (например, установка, затем стирание)
  reply.removeHeader('set-cookie');
  reply.header('set-cookie', [...m.values()]);
}
export type WebTokens = { accessToken: string; accessExpiresIn: number; refreshToken: string; refreshExpiresAt: Date };
export function setSessionCookies(reply: FastifyReply, t: WebTokens) {
  const refreshSec = (t.refreshExpiresAt.getTime() - Date.now()) / 1000;
  append(reply, serializeCookie(COOKIE.access, t.accessToken, { path: PATH.access, maxAgeSec: t.accessExpiresIn, secure: secure() }));
  append(reply, serializeCookie(COOKIE.refresh, t.refreshToken, { path: PATH.refresh, maxAgeSec: refreshSec, secure: secure() }));
  append(reply, serializeCookie(COOKIE.hint, '1', { path: PATH.hint, maxAgeSec: refreshSec, httpOnly: false, secure: secure() }));
}
export function clearSessionCookies(reply: FastifyReply) {
  for (const k of ['access', 'refresh', 'hint'] as const)
    append(reply, serializeCookie(COOKIE[k], '', { path: PATH[k], maxAgeSec: 0, httpOnly: k !== 'hint', secure: secure() }));
}
const CHALLENGE_ID = /^[A-Za-z0-9_-]{8,64}$/;
export const isChallengeId = (s: string) => CHALLENGE_ID.test(s);
export const pollCookieName = (id: string) => COOKIE.poll + id;
export const setPollCookie = (reply: FastifyReply, id: string, secret: string, maxAgeSec: number) =>
  append(reply, serializeCookie(pollCookieName(id), secret, { path: PATH.poll, maxAgeSec, secure: secure() }));
/** Стирает cookie ТОЛЬКО этой попытки. */
export const clearPollCookie = (reply: FastifyReply, id: string) => append(reply, serializeCookie(pollCookieName(id), '', { path: PATH.poll, maxAgeSec: 0, secure: secure() }));

/** Секрет опроса именно этой попытки (cookie другой попытки не подходит). */
export function readPollCookie(req: FastifyRequest, id: string): { id: string; secret: string } | null {
  if (!isChallengeId(id)) return null;
  const v = cookiesOf(req)[pollCookieName(id)]; return v ? { id, secret: v } : null;
}
/** Все ожидающие попытки этого браузера (для замещения при новом входе). */
export function pollCookiesOf(req: FastifyRequest): { id: string; secret: string }[] {
  const out: { id: string; secret: string }[] = [];
  for (const [k, v] of Object.entries(cookiesOf(req))) if (k.startsWith(COOKIE.poll) && v && isChallengeId(k.slice(COOKIE.poll.length))) out.push({ id: k.slice(COOKIE.poll.length), secret: v });
  return out.slice(0, 8);
}

/** Доверенные Origin сайта: SITE_URL; в разработке и тестах дополнительно localhost. CORS для этих маршрутов НЕ включается. */
export function trustedOrigin(origin: string): boolean {
  try { if (origin === new URL(config.siteUrl).origin) return true; } catch { /* siteUrl проверен в config */ }
  return !config.isProd && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}
export const CSRF_HEADER = 'x-requested-with', CSRF_VALUE = 'taxirent-web';
export const CLIENT_HEADER = 'x-taxirent-client', CLIENT_VALUE = 'web';

/**
 * Защита cookie-авторизованных запросов с побочными эффектами от CSRF (поверх SameSite=Strict): обязателен доверенный Origin
 * (браузер отправляет его на каждый POST), запрещён кросс-сайтовый Sec-Fetch-Site и нужен заголовок, который чужой сайт без CORS отправить не может.
 */
export function csrfOk(req: FastifyRequest): boolean {
  const origin = req.headers.origin;
  if (typeof origin !== 'string' || !trustedOrigin(origin)) return false;
  const sf = req.headers['sec-fetch-site'];
  if (typeof sf === 'string' && sf !== 'same-origin') return false;
  // Нужен нестандартный заголовок (чужой сайт без CORS-разрешения его отправить не может). Android WebView подменяет X-Requested-With
  // именем пакета приложения, поэтому клиент шлёт ещё и X-TaxiRent-Client; достаточно любого из двух. Проверка Origin и Sec-Fetch-Site выше не ослаблена.
  return req.headers[CSRF_HEADER] === CSRF_VALUE || req.headers[CLIENT_HEADER] === CLIENT_VALUE;
}

/** Идентификатор операции обновления выводится из самого refresh-токена: вкладки с одним cookie шлют один и тот же request_id, поэтому параллельное обновление идемпотентно и не выглядит как кража токена. */
export function rotationRequestId(refreshToken: string): string {
  const h = createHash('sha256').update('trx-web-rotation:' + refreshToken).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export const initialsOf = (name: string | null | undefined): string => {
  const w = (name ?? '').trim().split(/\s+/).filter(Boolean);
  return (w.length ? (w[0][0] + (w[1]?.[0] ?? '')) : 'T').toUpperCase().slice(0, 2);
};
