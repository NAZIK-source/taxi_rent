import type { FastifyReply, FastifyRequest } from 'fastify';
import { verifyAdminToken } from '../services/adminAuth.js';
import { verifyAccessToken } from '../services/jwt.js';
import { loadSessionPrincipal } from '../services/sessions.js';
import { q } from '../db.js';

/**
 * Единый middleware авторизации.
 *  - Bearer <JWT Access Token>: подпись и claims → затем при КАЖДОМ запросе сессия и пользователь читаются из БД
 *    (сессия не отозвана и не истекла, sub/sid согласованы, пользователь не заблокирован, роли — из user_roles, а не из JWT).
 *  - Bearer trx_…: прежний токен администратора (сохранён на период миграции); роли тоже из user_roles.
 * Любая неудача одинакова для клиента: 401 «Нет доступа» — причина (истёк, отозван, заблокирован, подделан) не раскрывается.
 */
export type Principal = { userId: number; roles: string[]; via: 'jwt' | 'trx'; sessionId: string | null };
declare module 'fastify' { interface FastifyRequest { auth?: Principal } }

export const FAIL_LIMIT = 10;                 // неудачных проверок токена с одного IP…
export const FAIL_WINDOW_MS = 15 * 60_000;    // …за 15 минут, после чего IP получает 429 до конца окна

/** Счётчик неудачных попыток по IP (защита от перебора токенов). Один на группу маршрутов. */
export class FailureLimiter {
  private m = new Map<string, { n: number; reset: number }>();
  blocked(ip: string, now = Date.now()) { const f = this.m.get(ip); return !!f && f.reset > now && f.n >= FAIL_LIMIT; }
  fail(ip: string, now = Date.now()) {
    const f = this.m.get(ip);
    const cur = f && f.reset > now ? f : { n: 0, reset: now + FAIL_WINDOW_MS };
    cur.n++; this.m.set(ip, cur);
    if (this.m.size > 10_000) for (const [k, v] of this.m) if (v.reset <= now) this.m.delete(k);   // не растёт бесконечно
  }
  ok(ip: string) { this.m.delete(ip); }
}

async function resolvePrincipal(header: string | undefined): Promise<Principal | null> {
  const m = /^Bearer\s+(\S+)$/i.exec(header ?? '');
  if (!m) return null;
  const token = m[1];
  if (token.startsWith('trx_')) {
    const who = await verifyAdminToken(token);
    if (!who) return null;
    const roles = (await q<{ role: string }>('SELECT role FROM user_roles WHERE user_id=$1 ORDER BY role', [who.userId])).map((r) => r.role);
    return { userId: who.userId, roles, via: 'trx', sessionId: null };
  }
  const v = await verifyAccessToken(token);
  if (!v.ok) return null;
  const p = await loadSessionPrincipal(v.claims.userId, v.claims.sessionId);
  return p ? { userId: p.userId, roles: p.roles, via: 'jwt', sessionId: p.sessionId } : null;
}

export function authenticate(limiter: FailureLimiter, opts: { jwtOnly?: boolean } = {}) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (limiter.blocked(req.ip)) return reply.code(429).send({ error: 'Слишком много неудачных попыток' });
    const p = await resolvePrincipal(req.headers.authorization);
    if (!p || (opts.jwtOnly && p.via !== 'jwt')) {
      limiter.fail(req.ip);
      return reply.code(401).send({ error: 'Нет доступа' });
    }
    limiter.ok(req.ip);
    req.auth = p;
  };
}

/** Проверка ролей по данным БД, загруженным на этом запросе. Недостаточно прав → 403. */
export function requireRoles(...allowed: string[]) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.auth) return reply.code(401).send({ error: 'Нет доступа' });
    if (!req.auth.roles.some((r) => allowed.includes(r))) return reply.code(403).send({ error: 'Недостаточно прав' });
  };
}
