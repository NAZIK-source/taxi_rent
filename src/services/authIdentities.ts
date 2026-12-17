import { pool, q, withTx, type Tx } from '../db.js';
import { writeAudit } from './audit.js';
import { hasActiveRole, type Role } from './userRoles.js';
import {
  AuthzError, IdentityConflictError, InvalidIdentityError, NotFoundError, ProviderAlreadyLinkedError, UserBlockedError, mapDbError,
} from './authErrors.js';

/**
 * AuthIdentityService. Способ входа (Telegram, телефон, email) — это идентификатор ОДНОГО аккаунта, а не отдельный аккаунт.
 * Принципы: источник истины — auth_identities; telegram_accounts обновляется вместе с ней в одной транзакции;
 * идентификатор, принадлежащий другому аккаунту, НИКОГДА не переносится и не сливается автоматически.
 */
export type Provider = 'telegram' | 'phone' | 'email';
type Db = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };
export type UserWithRoles = { id: number; name: string | null; phone: string | null; is_blocked: boolean; role: string; fleet_name: string | null; created_at: Date; roles: Role[] };
export type IdentityRow = { id: number; user_id: number; provider: Provider; provider_uid: string; verified_at: Date | null; verified_via: string | null };

export function normalizeUid(provider: Provider, raw: string | number): string {
  const s = String(raw).trim();
  if (provider === 'telegram') {
    if (!/^[1-9][0-9]{0,18}$/.test(s)) throw new InvalidIdentityError('Некорректный Telegram ID');
    return s;
  }
  if (provider === 'phone') {
    const digits = s.replace(/[\s\-().]/g, '').replace(/^\+/, '');
    if (!/^[1-9][0-9]{7,14}$/.test(digits)) throw new InvalidIdentityError('Некорректный номер телефона');
    return '+' + digits;
  }
  const e = s.toLowerCase();
  if (e.length > 320 || !/^[^@\s]+@[^@\s]+$/.test(e)) throw new InvalidIdentityError('Некорректный email');
  return e;
}

const USER_WITH_ROLES = `u.*, ARRAY(SELECT r.role FROM user_roles r WHERE r.user_id=u.id ORDER BY r.role) AS roles`;

export async function findIdentity(provider: Provider, uid: string, db: Db = pool): Promise<IdentityRow | null> {
  return (await db.query('SELECT * FROM auth_identities WHERE provider=$1 AND provider_uid=$2', [provider, uid])).rows[0] ?? null;
}

export async function listIdentities(userId: number, db: Db = pool): Promise<IdentityRow[]> {
  return (await db.query('SELECT * FROM auth_identities WHERE user_id=$1 ORDER BY provider', [userId])).rows;
}

/** Пользователь по ПОДТВЕРЖДЁННОМУ идентификатору (для входа). */
export async function findUserByIdentity(provider: Provider, rawUid: string | number, db: Db = pool): Promise<UserWithRoles | null> {
  const uid = normalizeUid(provider, rawUid);
  return (await db.query(
    `SELECT ${USER_WITH_ROLES} FROM auth_identities i JOIN users u ON u.id=i.user_id
     WHERE i.provider=$1 AND i.provider_uid=$2 AND i.verified_at IS NOT NULL`, [provider, uid])).rows[0] ?? null;
}

export async function getTelegramId(userId: number, db: Db = pool): Promise<number | null> {
  const r = (await db.query(`SELECT provider_uid FROM auth_identities WHERE user_id=$1 AND provider='telegram' AND verified_at IS NOT NULL`, [userId])).rows[0];
  return r ? Number(r.provider_uid) : null;
}

/** Telegram-ID администраторов и модераторов — получатели карточек модерации. */
export async function listModeratorTelegramIds(): Promise<number[]> {
  return (await q<{ uid: string }>(
    `SELECT DISTINCT i.provider_uid uid FROM auth_identities i JOIN user_roles r ON r.user_id=i.user_id JOIN users u ON u.id=i.user_id
     WHERE i.provider='telegram' AND i.verified_at IS NOT NULL AND r.role IN ('admin','moderator') AND NOT u.is_blocked`)).map((r) => Number(r.uid));
}

/**
 * Вход/регистрация через подписанный апдейт Telegram бота. Идемпотентна:
 *  - известный Telegram ID → его аккаунт (новых записей не создаётся, повторный Update безвреден);
 *  - новый → аккаунт с ролью user + идентификатор + telegram_accounts в ОДНОЙ транзакции;
 *  - гонка двух одинаковых регистраций: проигравшая откатывается целиком (пользователь-сирота не остаётся) и читает победителя.
 */
export async function resolveTelegramUser(tg: { id: number; username?: string | null; name?: string | null }, opts: { webRegistration?: boolean } = {}): Promise<UserWithRoles> {
  const uid = normalizeUid('telegram', tg.id);
  for (let attempt = 0; attempt < 3; attempt++) {
    const found = await findUserByIdentity('telegram', uid);
    if (found) {
      await q(`UPDATE telegram_accounts SET username=$2 WHERE tg_id=$1 AND username IS DISTINCT FROM $2`, [uid, tg.username ?? null]);
      await q(`UPDATE auth_identities SET last_used_at=now() WHERE provider='telegram' AND provider_uid=$1 AND (last_used_at IS NULL OR last_used_at < now() - interval '5 minutes')`, [uid]);
      return found;
    }
    try {
      await withTx(async (tx) => {
        // users.role — только для старого кода; арендатор. Роли в user_roles: триггер выдаёт ТОЛЬКО user.
        const u = (await tx.query(`INSERT INTO users (name, role) VALUES ($1,'renter') RETURNING id`, [tg.name || null])).rows[0];
        const i = (await tx.query(
          `INSERT INTO auth_identities (user_id, provider, provider_uid, verified_at, verified_via) VALUES ($1,'telegram',$2,now(),'telegram_bot') RETURNING id`, [u.id, uid])).rows[0];
        await tx.query('INSERT INTO telegram_accounts (user_id, tg_id, username) VALUES ($1,$2,$3)', [u.id, uid, tg.username ?? null]);
        // Новая регистрация с сайта фиксируется В ЭТОЙ ЖЕ транзакции, что и создание пользователя: без часов, счётчиков и гонок с опросом браузера.
        if (opts.webRegistration) await tx.query('INSERT INTO web_registrations (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [u.id]);
        await writeAudit(tx, u.id, 'auth.register', 'user', u.id, { provider: 'telegram' });
        await writeAudit(tx, u.id, 'identity.link', 'identity', i.id, { provider: 'telegram', via: 'telegram_bot' });
      });
    } catch (e: any) {
      if (e?.code !== '23505') throw e;   // конкурент успел раньше — повторяем чтение
    }
  }
  throw new Error('Не удалось определить пользователя Telegram (несогласованные данные идентификаторов)');
}

type LinkOpts = { verifiedVia: string; actorId?: number; replace?: boolean };

async function lockUser(tx: Tx, userId: number) {
  const u = (await tx.query('SELECT is_blocked FROM users WHERE id=$1 FOR SHARE', [userId])).rows[0];
  if (!u) throw new NotFoundError('Пользователь не найден');
  if (u.is_blocked) throw new UserBlockedError('Заблокированному пользователю нельзя менять способы входа');
}

/**
 * Привязка идентификатора к аккаунту. Подтверждение (verifiedVia) должно быть получено вызывающим кодом
 * (подписанный апдейт бота, собственный контакт Telegram, проверенный payload) — клиентским данным сервис не верит.
 *  - уже привязан к ЭТОМУ пользователю → ничего не меняется (created=false), дубликатов и повторных записей аудита нет;
 *  - принадлежит ДРУГОМУ → IdentityConflictError, никакого автослияния;
 *  - у пользователя уже есть другой идентификатор этого типа → ProviderAlreadyLinkedError (или замена при replace=true).
 */
export async function linkIdentity(userId: number, provider: Provider, rawUid: string | number, opts: LinkOpts): Promise<{ identity: IdentityRow; created: boolean }> {
  const uid = normalizeUid(provider, rawUid);
  const actor = opts.actorId ?? userId;
  if (actor !== userId && !(await hasActiveRole(actor, ['admin']))) throw new AuthzError('Привязывать идентификаторы другим пользователям может только администратор');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await withTx(async (tx) => {
        await lockUser(tx, userId);
        const existing = await findIdentity(provider, uid, tx);
        if (existing) {
          if (existing.user_id === userId) return { identity: existing, created: false };
          throw new IdentityConflictError();
        }
        const mine = (await tx.query('SELECT * FROM auth_identities WHERE user_id=$1 AND provider=$2', [userId, provider])).rows[0] as IdentityRow | undefined;
        if (mine) {
          // Параллельная привязка ТОГО ЖЕ идентификатора к тому же пользователю успела зафиксироваться между двумя запросами выше —
          // это не «другой» идентификатор, а повтор: возвращаем существующий (идемпотентность).
          if (mine.provider_uid === uid) return { identity: mine, created: false };
          if (!opts.replace) throw new ProviderAlreadyLinkedError();
          await removeIdentity(tx, mine, actor, 'replaced');
        }
        const ins = (await tx.query(
          `INSERT INTO auth_identities (user_id, provider, provider_uid, verified_at, verified_via) VALUES ($1,$2,$3,now(),$4) RETURNING *`,
          [userId, provider, uid, opts.verifiedVia])).rows[0] as IdentityRow;
        if (provider === 'telegram') {
          // legacy-таблица: PK tg_id. Строка чужого аккаунта (рассогласование) = конфликт, а не перезапись.
          await tx.query('INSERT INTO telegram_accounts (user_id, tg_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [userId, uid]);
          const own = (await tx.query('SELECT user_id FROM telegram_accounts WHERE tg_id=$1', [uid])).rows[0];
          if (!own || own.user_id !== userId) throw new IdentityConflictError();
        }
        await writeAudit(tx, actor, 'identity.link', 'identity', ins.id, { provider, user_id: userId, via: opts.verifiedVia });
        return { identity: ins, created: true };
      });
    } catch (e: any) {
      if (e?.code === '23505' && attempt === 0) continue;   // гонка с параллельной привязкой: повтор увидит победителя и вернёт либо «уже привязан», либо конфликт
      if (e?.code === '23505') throw new IdentityConflictError();
      return mapDbError(e);
    }
  }
  throw new IdentityConflictError();
}

async function removeIdentity(tx: Tx, identity: IdentityRow, actorId: number, reason: string) {
  await tx.query('DELETE FROM auth_identities WHERE id=$1', [identity.id]);   // триггер БД запрещает удалить последний подтверждённый способ
  if (identity.provider === 'telegram') await tx.query('DELETE FROM telegram_accounts WHERE tg_id=$1 AND user_id=$2', [identity.provider_uid, identity.user_id]);
  await writeAudit(tx, actorId, 'identity.unlink', 'identity', identity.id, { provider: identity.provider, user_id: identity.user_id, reason });
}

/** Отвязка. Инициатор — сам пользователь или администратор. Последний подтверждённый способ входа отвязать нельзя (проверяет и БД). */
export async function unlinkIdentity(userId: number, provider: Provider, actorId: number): Promise<boolean> {
  if (actorId !== userId && !(await hasActiveRole(actorId, ['admin']))) throw new AuthzError('Отвязывать чужие способы входа может только администратор');
  try {
    return await withTx(async (tx) => {
      const mine = (await tx.query('SELECT * FROM auth_identities WHERE user_id=$1 AND provider=$2 FOR UPDATE', [userId, provider])).rows[0] as IdentityRow | undefined;
      if (!mine) return false;
      await removeIdentity(tx, mine, actorId, 'unlink');
      return true;
    });
  } catch (e) { return mapDbError(e); }
}

/**
 * Подтверждение телефона СОБСТВЕННЫМ контактом Telegram (вызывающий обязан проверить contact.user_id === from.id).
 * Номер становится способом входа и контактом (users.phone). Номер другого аккаунта не присваивается и аккаунты не объединяются.
 * Смена номера: новый собственный контакт заменяет прежний телефонный идентификатор атомарно.
 */
export async function confirmPhoneViaTelegramContact(userId: number, rawPhone: string): Promise<{ phone: string; created: boolean }> {
  const phone = normalizeUid('phone', rawPhone);
  const r = await linkIdentity(userId, 'phone', phone, { verifiedVia: 'telegram_contact', replace: true });
  await q('UPDATE users SET phone=$2 WHERE id=$1', [userId, phone]);
  return { phone, created: r.created };
}
