import { createHash, randomBytes } from 'node:crypto';
import { q } from '../db.js';
import { upsertTelegramUser } from './listings.js';

export const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');
const TOKEN_RE = /^trx_[A-Za-z0-9_-]{43}$/;

/** Создаёт токен для администратора. Открытый токен возвращается один раз и нигде не хранится — только его хэш. */
export async function createAdminToken(userId: number, label?: string): Promise<{ id: number; token: string }> {
  const u = (await q('SELECT role FROM users WHERE id=$1', [userId]))[0];
  if (u?.role !== 'admin') throw new Error('Токен можно выдать только пользователю с ролью admin');
  const token = 'trx_' + randomBytes(32).toString('base64url');
  const id = (await q<{ id: number }>('INSERT INTO api_tokens (user_id, token_hash, label) VALUES ($1,$2,$3) RETURNING id', [userId, hashToken(token), label ?? null]))[0].id;
  await q(`INSERT INTO audit_log (actor_id, action, entity, entity_id, details) VALUES ($1,'create_admin_token','api_token',$2,$3)`, [userId, id, { label: label ?? null }]);
  return { id, token };
}

/** Возвращает id администратора по токену или null. Роль и блокировка проверяются при каждом запросе. */
export async function verifyAdminToken(token: string): Promise<{ userId: number; tokenId: number } | null> {
  if (!TOKEN_RE.test(token)) return null;
  const r = (await q<{ id: number; user_id: number }>(
    `SELECT t.id, t.user_id FROM api_tokens t JOIN users u ON u.id = t.user_id
     WHERE t.token_hash=$1 AND t.revoked_at IS NULL AND u.role='admin' AND NOT u.is_blocked`, [hashToken(token)]))[0];
  if (!r) return null;
  q(`UPDATE api_tokens SET last_used_at=now() WHERE id=$1 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`, [r.id]).catch(() => {});
  return { userId: r.user_id, tokenId: r.id };
}

export async function revokeAdminToken(tokenId: number, actorId: number | null): Promise<boolean> {
  const r = await q('UPDATE api_tokens SET revoked_at=now() WHERE id=$1 AND revoked_at IS NULL RETURNING id', [tokenId]);
  if (r[0]) await q(`INSERT INTO audit_log (actor_id, action, entity, entity_id) VALUES ($1,'revoke_admin_token','api_token',$2)`, [actorId, tokenId]);
  return r.length > 0;
}

export async function listAdminTokens() {
  return q(`SELECT t.id, t.user_id, t.label, t.created_at, t.last_used_at, t.revoked_at FROM api_tokens t ORDER BY t.id`);
}

/** Назначение роли admin — только через CLI или ADMIN_TG_IDS при старте, никакого API для повышения прав нет. */
export async function bootstrapAdmins(tgIds: number[]): Promise<number> {
  let n = 0;
  for (const tgId of tgIds) {
    const u = await upsertTelegramUser({ id: tgId });
    if (u.role !== 'admin') {
      await q(`UPDATE users SET role='admin' WHERE id=$1`, [u.id]);
      await q(`INSERT INTO audit_log (actor_id, action, entity, entity_id, details) VALUES (NULL,'system.bootstrap_admin','user',$1,$2)`, [u.id, { source: 'ADMIN_TG_IDS' }]);
      n++;
    }
  }
  return n;
}

export async function listAdminTelegramIds(): Promise<number[]> {
  return (await q<{ tg_id: number }>(`SELECT t.tg_id FROM telegram_accounts t JOIN users u ON u.id=t.user_id WHERE u.role='admin' AND NOT u.is_blocked`)).map((r) => r.tg_id);
}
