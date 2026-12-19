import type { FastifyRequest } from 'fastify';
import { verifyAccessToken } from '../services/jwt.js';
import { loadSessionPrincipal } from '../services/sessions.js';
import { COOKIE, cookiesOf } from './webAuth.js';

/** Необязательный зритель публичных страниц: пользователь из cookie-сессии либо null. Нужен только чтобы скрыть арендодателей, которых он заблокировал. */
export async function viewerOf(req: FastifyRequest): Promise<number | null> {
  try {
    const at = cookiesOf(req)[COOKIE.access];
    if (!at) return null;
    const v = await verifyAccessToken(at);
    if (!v.ok) return null;
    const p = await loadSessionPrincipal(v.claims.userId, v.claims.sessionId);
    return p ? p.userId : null;
  } catch { return null; }
}
