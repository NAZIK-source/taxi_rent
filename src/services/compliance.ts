import { q, withTx, type Tx } from '../db.js';
import { enqueueChannelSync } from './channelQueue.js';
import { listAdminTelegramIds } from './adminAuth.js';
import { photoStorage, KEY_RE, STAGE_KEY_RE } from './photoStorage.js';
import type { Api } from 'grammy';

/** Требования Google Play: согласие с правилами, жалобы на объявления/пользователей, запрос удаления аккаунта. Модерация — существующая (reports, blockListing, blockUser). */
export const TERMS_VERSION = '2026-12-19';

export const hasAcceptedTerms = async (userId: number) => (await q('SELECT 1 FROM user_consents WHERE user_id=$1 AND doc=$2 AND version=$3', [userId, 'terms', TERMS_VERSION])).length > 0;
export const recordTermsConsent = (tx: Tx, userId: number) =>
  tx.query(`INSERT INTO user_consents (user_id, doc, version) VALUES ($1,'terms',$2) ON CONFLICT DO NOTHING`, [userId, TERMS_VERSION]);

// ───── жалобы ─────
export const REPORT_REASONS = ['fraud', 'wrong_info', 'illegal', 'spam', 'other'] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];
export const REPORTS_PER_HOUR = 10;

export class ReportError extends Error {
  constructor(public readonly code: 'invalid' | 'not_found' | 'self' | 'rate', message: string) { super(message); this.name = 'ReportError'; }
}

/** Жалоба на объявление (listingId) или на пользователя (userId). Повтор открытой жалобы того же автора на ту же цель не создаёт дубль. */
export async function createReport(reporterId: number, a: { listingId?: number; userId?: number; ownerOfListing?: boolean; reason: unknown; details?: unknown }): Promise<{ id: number | null; created: boolean }> {
  const reason = REPORT_REASONS.find((r) => r === a.reason);
  if (!reason) throw new ReportError('invalid', 'Выберите причину жалобы');
  let details = typeof a.details === 'string' ? a.details.trim().slice(0, 500) : '';
  if (reason === 'other' && details.length < 3) throw new ReportError('invalid', 'Опишите проблему');
  if ((a.listingId === undefined) === (a.userId === undefined)) throw new ReportError('invalid', 'Укажите объявление или пользователя');
  return withTx(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(727279, $1::int)', [reporterId % 2147483647]);
    if (Number((await tx.query(`SELECT count(*)::int n FROM reports WHERE reporter_id=$1 AND created_at > now() - interval '1 hour'`, [reporterId])).rows[0].n) >= REPORTS_PER_HOUR)
      throw new ReportError('rate', 'Слишком много жалоб за час. Попробуйте позже');
    let listingId: number | null = null, userId: number | null = null;
    if (a.listingId !== undefined) {
      const l = (await tx.query('SELECT id, owner_id FROM listings WHERE id=$1', [a.listingId])).rows[0];
      if (!l) throw new ReportError('not_found', 'Объявление не найдено');
      if (l.owner_id === reporterId) throw new ReportError('self', 'Нельзя пожаловаться на своё объявление');
      if (a.ownerOfListing === true) { userId = Number(l.owner_id); details = `Объявление #${l.id}. ${details}`.trim(); }   // жалоба на арендодателя по его объявлению
      else listingId = l.id;
    } else {
      const u = (await tx.query('SELECT id FROM users WHERE id=$1', [a.userId])).rows[0];
      if (!u) throw new ReportError('not_found', 'Пользователь не найден');
      if (u.id === reporterId) throw new ReportError('self', 'Нельзя пожаловаться на себя');
      userId = u.id;
    }
    const r = (await tx.query(
      `INSERT INTO reports (listing_id, target_user_id, reporter_id, reason, details) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING id`,
      [listingId, userId, reporterId, reason, details || null])).rows[0];
    return r ? { id: Number(r.id), created: true } : { id: null, created: false };
  });
}

export async function notifyReport(api: Api, reportId: number): Promise<void> {
  const r = (await q<any>(`SELECT id, listing_id, target_user_id, reason FROM reports WHERE id=$1`, [reportId]))[0];
  if (!r) return;
  const what = r.listing_id ? `объявление #${r.listing_id}` : `пользователя #${r.target_user_id}`;
  for (const tg of await listAdminTelegramIds()) await api.sendMessage(tg, `🚩 Жалоба #${r.id} на ${what}: ${r.reason}`).catch((e) => console.error('notifyReport', e?.name ?? 'error'));
}

export async function listReports(status: 'open' | 'resolved' | 'rejected' = 'open', limit = 100) {
  return q(
    `SELECT r.id, r.listing_id, r.target_user_id, r.reporter_id, r.reason, r.details, r.status, r.created_at, r.resolved_at
     FROM reports r WHERE r.status=$1::report_status ORDER BY r.created_at LIMIT $2`, [status, limit]);
}

/** Закрыть жалобу. Сами меры (блокировка объявления/пользователя) — существующие действия модерации. */
export async function closeReport(id: number, actorId: number, status: 'resolved' | 'rejected'): Promise<boolean> {
  return withTx(async (tx) => {
    const r = (await tx.query(`UPDATE reports SET status=$2::report_status, resolved_by=$3, resolved_at=now() WHERE id=$1 AND status='open' RETURNING id`, [id, status, actorId])).rows[0];
    if (!r) return false;
    await tx.query('INSERT INTO audit_log (actor_id, action, entity, entity_id, details) VALUES ($1,$2,$3,$4,$5)', [actorId, 'report_' + status, 'report', id, {}]);
    return true;
  });
}

// ───── удаление аккаунта ─────
export class DeletionError extends Error {
  constructor(public readonly code: 'admin' | 'not_found' | 'not_requested', message: string) { super(message); this.name = 'DeletionError'; }
}

/** Запрос удаления из кабинета: вход закрывается сразу, объявления уходят в архив и снимаются из канала; персональные данные стирает eraseUser. */
export async function requestAccountDeletion(userId: number): Promise<{ already: boolean }> {
  return withTx(async (tx) => {
    const u = (await tx.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [userId])).rows[0];
    if (!u) throw new DeletionError('not_found', 'Пользователь не найден');
    if ((await tx.query(`SELECT 1 FROM user_roles WHERE user_id=$1 AND role='admin'`, [userId])).rowCount)
      throw new DeletionError('admin', 'Аккаунт администратора удаляется через поддержку');
    const ins = await tx.query('INSERT INTO account_deletion_requests (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [userId]);
    if (!ins.rowCount) return { already: true };
    await tx.query('UPDATE users SET is_blocked=true WHERE id=$1', [userId]);                 // сессии перестают действовать сразу (проверка is_blocked на каждом запросе)
    const ls = (await tx.query(`UPDATE listings SET status='archived', updated_at=now() WHERE owner_id=$1 AND status<>'archived' RETURNING id`, [userId])).rows;
    for (const l of ls) {
      await tx.query('DELETE FROM listing_edit_review WHERE listing_id=$1', [l.id]);
      await enqueueChannelSync(l.id, tx);
    }
    await tx.query('INSERT INTO audit_log (actor_id, action, entity, entity_id, details) VALUES ($1,$2,$3,$4,$5)', [userId, 'account_deletion_request', 'user', userId, { listings: ls.length }]);
    return { already: false };
  });
}

/**
 * Стирание по запросу об удалении (исполняется автоматически через processDeletionRequests; администратор может вызвать вручную).
 * Удаляется: профиль, способы входа, пароль, контакты, аватар, сессии, токены, избранное, фильтры, уведомления, черновики фото, блокировки,
 * фото объявлений (строки и файлы), тексты и контакты в объявлениях. Остаётся только необходимое:
 *  — users (id, роль, дата, признак закрытия) без имени/телефона — на него ссылаются журнал и жалобы;
 *  — объявления в архиве без текста и контактов (марка, модель, год, цены — обезличенная статистика рынка);
 *  — user_consents (доказательство принятия правил), audit_log и жалобы (безопасность, разбор нарушений), без reporter_id у жалоб автора.
 * Файлы удаляются только по ключам, чей путь содержит id этого пользователя/его объявлений, и только если их не использует чужая запись.
 * Пока пост в канале не снят (очередь), стирание откладывается — иначе в канале останется телефон; через FORCE_AFTER_DAYS стирается принудительно.
 */
export const ERASE_GRACE_MINUTES = 60;
export const FORCE_AFTER_DAYS = 14;
export type EraseResult = 'erased' | 'already' | 'deferred';

export async function eraseUser(userId: number, actorId: number | null, o: { force?: boolean } = {}): Promise<EraseResult> {
  const storage = photoStorage();
  return withTx(async (tx) => {
    const r = (await tx.query('SELECT erased_at FROM account_deletion_requests WHERE user_id=$1 FOR UPDATE', [userId])).rows[0];
    if (!r) throw new DeletionError('not_requested', 'Запрос на удаление не найден');
    if (r.erased_at) return 'already';
    const ids = (await tx.query('SELECT id FROM listings WHERE owner_id=$1', [userId])).rows.map((x) => Number(x.id));
    if (!o.force) {
      const busy = ids.length && (await tx.query(
        `SELECT 1 FROM channel_posts WHERE listing_id = ANY($1) UNION ALL SELECT 1 FROM channel_jobs WHERE listing_id = ANY($1) AND status IN ('pending','processing')
         UNION ALL SELECT 1 FROM channel_send_guard WHERE listing_id = ANY($1) LIMIT 1`, [ids])).rowCount;
      if (busy) return 'deferred';
    }
    // 1) файлы: только свои (ключ содержит id пользователя/его объявлений) и не используемые чужими записями
    const keys = new Set<string>();
    const own = new Set(ids);
    const addKey = (k: unknown) => { if (typeof k === 'string') keys.add(k); };
    for (const x of (await tx.query('SELECT storage_key, thumb_key FROM photos WHERE listing_id = ANY($1)', [ids])).rows) { addKey(x.storage_key); addKey(x.thumb_key); }
    for (const x of (await tx.query('SELECT storage_key, thumb_key FROM photo_staging WHERE user_id=$1', [userId])).rows) { addKey(x.storage_key); addKey(x.thumb_key); }
    for (const x of (await tx.query(`SELECT details FROM audit_log WHERE action='photo_remove' AND entity='listing' AND entity_id = ANY($1)`, [ids])).rows)
      for (const k of (x.details?.keys ?? [])) addKey(k);                                  // файлы, убранные при правках: раньше хранились для восстановления
    let removed = 0, kept = 0, failed = 0;
    for (const k of keys) {
      const m = KEY_RE.exec(k), st = STAGE_KEY_RE.exec(k);
      const mine = (m && own.has(Number(m[1]))) || (st && Number(st[1]) === userId);
      const shared = mine && (await tx.query(
        `SELECT 1 FROM photos WHERE (storage_key=$1 OR thumb_key=$1) AND listing_id <> ALL($2) UNION ALL
         SELECT 1 FROM photo_staging WHERE (storage_key=$1 OR thumb_key=$1) AND user_id <> $3 LIMIT 1`, [k, ids, userId])).rowCount;
      if (!mine || shared || !storage) { kept++; continue; }
      try { await storage.delete(k); removed++; } catch { failed++; }
    }
    // 2) строки БД
    await tx.query('DELETE FROM photos WHERE listing_id = ANY($1)', [ids]);
    await tx.query('DELETE FROM channel_posts WHERE listing_id = ANY($1)', [ids]);
    for (const t of ['auth_identities', 'auth_sessions', 'auth_passwords', 'user_contacts', 'web_registrations', 'user_avatars', 'telegram_accounts', 'favorites', 'saved_filters', 'notifications', 'push_tokens', 'api_tokens', 'photo_staging'])
      await tx.query(`DELETE FROM ${t} WHERE user_id=$1`, [userId]);
    await tx.query('DELETE FROM user_blocks WHERE blocker_id=$1 OR blocked_id=$1', [userId]);
    await tx.query('UPDATE users SET name=NULL, phone=NULL, fleet_name=NULL WHERE id=$1', [userId]);
    await tx.query(`UPDATE listings SET contact_phone=NULL, contact_whatsapp=NULL, contact_telegram=NULL, description=NULL, fleet_terms=NULL, reject_reason=NULL WHERE owner_id=$1`, [userId]);
    await tx.query('UPDATE reports SET reporter_id=NULL WHERE reporter_id=$1', [userId]);
    await tx.query('UPDATE visits SET user_id=NULL WHERE user_id=$1', [userId]);
    await tx.query('UPDATE contact_events SET user_id=NULL WHERE user_id=$1', [userId]);
    await tx.query('UPDATE car_catalog_requests SET user_id=NULL WHERE user_id=$1', [userId]);
    await tx.query('UPDATE account_deletion_requests SET erased_at=now(), erased_by=$2 WHERE user_id=$1', [userId, actorId]);
    await tx.query('INSERT INTO audit_log (actor_id, action, entity, entity_id, details) VALUES ($1,$2,$3,$4,$5)',
      [actorId, 'erase_user', 'user', userId, { files_removed: removed, files_kept: kept, files_failed: failed, forced: !!o.force }]);
    return 'erased';
  });
}

/** Автоисполнение запросов (вызывается из обслуживания каждые 10 минут). Отложенные из-за поста в канале повторяются; старше FORCE_AFTER_DAYS — принудительно. */
export async function processDeletionRequests(limit = 20): Promise<{ erased: number; deferred: number; failed: number }> {
  const rows = await q<{ user_id: number; old: boolean }>(
    `SELECT user_id, requested_at < now() - make_interval(days => $2) AS old FROM account_deletion_requests
     WHERE erased_at IS NULL AND requested_at < now() - make_interval(mins => $3) ORDER BY requested_at LIMIT $1`, [limit, FORCE_AFTER_DAYS, ERASE_GRACE_MINUTES]);
  const out = { erased: 0, deferred: 0, failed: 0 };
  for (const r of rows) {
    try {
      const res = await eraseUser(Number(r.user_id), null, { force: r.old });
      if (res === 'erased') out.erased++; else if (res === 'deferred') out.deferred++;
    } catch (e: any) { out.failed++; console.error('deletion.erase', e?.name ?? 'error'); }
  }
  return out;
}
