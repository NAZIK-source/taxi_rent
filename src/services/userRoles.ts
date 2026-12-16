import { pool, withTx, type Tx } from '../db.js';
import { writeAudit } from './audit.js';
import { AuthzError, InvalidRoleError, NotFoundError, UserBlockedError, mapDbError } from './authErrors.js';

/**
 * UserRoleService. user_roles — ЕДИНСТВЕННЫЙ источник истины для проверок ролей и прав.
 * Колонка users.role сохраняется только для старого кода (зеркало admin поддерживают триггеры БД).
 */
export const ROLES = ['user', 'landlord', 'moderator', 'admin'] as const;
export type Role = (typeof ROLES)[number];
type Db = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };

const asRole = (r: string): Role => {
  if (!(ROLES as readonly string[]).includes(r)) throw new InvalidRoleError(`Недопустимая роль: ${r}`);
  return r as Role;
};

export async function getRoles(userId: number, db: Db = pool): Promise<Role[]> {
  return (await db.query('SELECT role FROM user_roles WHERE user_id=$1 ORDER BY role', [userId])).rows.map((r) => r.role);
}

export async function hasRole(userId: number, role: Role, db: Db = pool): Promise<boolean> {
  return (await db.query('SELECT 1 FROM user_roles WHERE user_id=$1 AND role=$2', [userId, asRole(role)])).rows.length > 0;
}

/** Право действовать: есть одна из ролей И пользователь не заблокирован. Именно эту проверку используют разрешения. */
export async function hasActiveRole(userId: number, roles: Role[], db: Db = pool): Promise<boolean> {
  return (await db.query(
    `SELECT 1 FROM user_roles r JOIN users u ON u.id=r.user_id WHERE r.user_id=$1 AND r.role = ANY($2) AND NOT u.is_blocked`,
    [userId, roles.map(asRole)])).rows.length > 0;
}

/**
 * Административный путь: действующий администратор (не заблокирован) подтверждается в той же транзакции.
 * FOR SHARE удерживает строку роли актора до конца транзакции — параллельное снятие у него роли дождётся.
 */
async function requireAdminActor(tx: Tx, actorId: number) {
  if (!Number.isInteger(actorId) || actorId <= 0) throw new AuthzError('Не указан инициатор действия');
  const r = await tx.query(
    `SELECT 1 FROM user_roles r JOIN users u ON u.id=r.user_id WHERE r.user_id=$1 AND r.role='admin' AND NOT u.is_blocked FOR SHARE OF r`, [actorId]);
  if (!r.rows[0]) throw new AuthzError('Роли выдаёт и снимает только администратор');
}

/** Выдача роли. Только администратор; заблокированному права не выдаются; повторная выдача идемпотентна. Возвращает true, если роль выдана сейчас. */
export async function grantRole(targetId: number, role: Role, actorId: number): Promise<boolean> {
  asRole(role);
  try {
    return await withTx(async (tx) => {
      await requireAdminActor(tx, actorId);
      const t = (await tx.query('SELECT is_blocked FROM users WHERE id=$1 FOR SHARE', [targetId])).rows[0];
      if (!t) throw new NotFoundError('Пользователь не найден');
      if (t.is_blocked && role !== 'user') throw new UserBlockedError('Заблокированному пользователю нельзя выдавать права');
      const ins = await tx.query(
        `INSERT INTO user_roles (user_id, role, granted_by, granted_via) VALUES ($1,$2,$3,'admin') ON CONFLICT DO NOTHING RETURNING user_id`,
        [targetId, role, actorId]);
      if (!ins.rows[0]) return false;
      await writeAudit(tx, actorId, 'role.grant', 'user', targetId, { role });
      return true;
    });
  } catch (e) { return mapDbError(e); }
}

/** Снятие роли. Только администратор. Базовую роль user снять нельзя. Последнего администратора защищает БД (XT001). Возвращает true, если роль была снята. */
export async function revokeRole(targetId: number, role: Role, actorId: number): Promise<boolean> {
  asRole(role);
  if (role === 'user') throw new InvalidRoleError('Базовую роль user снять нельзя');
  try {
    return await withTx(async (tx) => {
      // тот же ключ, что в триггере защиты последнего админа: два админа, снимающие роли друг у друга, не уходят в взаимную блокировку
      if (role === 'admin') await tx.query('SELECT pg_advisory_xact_lock(727276)');
      await requireAdminActor(tx, actorId);
      const del = await tx.query('DELETE FROM user_roles WHERE user_id=$1 AND role=$2 RETURNING user_id', [targetId, role]);
      if (!del.rows[0]) return false;
      await writeAudit(tx, actorId, 'role.revoke', 'user', targetId, { role });
      return true;
    });
  } catch (e) { return mapDbError(e); }
}

/**
 * Системное назначение первого администратора: ТОЛЬКО для CLI и ADMIN_TG_IDS при старте (нет ни API, ни бота, которые его вызывают).
 * В audit_log пишется с actor_id = NULL и источником. Заблокированному не выдаётся.
 */
export async function bootstrapAdmin(userId: number, source: string): Promise<boolean> {
  try {
    return await withTx(async (tx) => {
      const t = (await tx.query('SELECT is_blocked FROM users WHERE id=$1 FOR SHARE', [userId])).rows[0];
      if (!t) throw new NotFoundError('Пользователь не найден');
      if (t.is_blocked) throw new UserBlockedError();
      const ins = await tx.query(`INSERT INTO user_roles (user_id, role, granted_via) VALUES ($1,'admin','bootstrap') ON CONFLICT DO NOTHING RETURNING user_id`, [userId]);
      if (!ins.rows[0]) return false;
      await writeAudit(tx, null, 'system.bootstrap_admin', 'user', userId, { source });
      return true;
    });
  } catch (e) { return mapDbError(e); }
}

/**
 * Вызывается в транзакции создания объявления. Роль landlord уже выдана триггером БД одновременно со вставкой объявления
 * (granted_via = 'listing_trigger', тот же момент транзакции); здесь она помечается как «first_listing» и пишется в аудит.
 * Откат транзакции убирает и объявление, и роль — выдача атомарна. Возвращает true, если роль выдана именно этим объявлением.
 */
export async function recordFirstListingLandlord(tx: Tx, ownerId: number): Promise<boolean> {
  const r = await tx.query(
    `UPDATE user_roles SET granted_via='first_listing'
     WHERE user_id=$1 AND role='landlord' AND granted_via='listing_trigger' AND granted_at = transaction_timestamp() RETURNING user_id`, [ownerId]);
  if (!r.rows[0]) return false;
  await writeAudit(tx, ownerId, 'role.grant', 'user', ownerId, { role: 'landlord', via: 'first_listing' });
  return true;
}
