import { q, withTx, type Tx } from '../db.js';
import { enqueueChannelSync } from './channelQueue.js';
import { listAdminTelegramIds } from './adminAuth.js';
import type { Api } from 'grammy';

/** Требования Google Play: согласие с правилами, жалобы на объявления/пользователей, запрос удаления аккаунта. Модерация — существующая (reports, blockListing, blockUser). */
export const TERMS_VERSION = '2026-12-19';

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

/** Стирание персональных данных по запросу (администратор): профиль, способы входа, контакты, избранное, токены; в объявлениях — контакты. Запись users остаётся обезличенной (связи и журнал). */
export async function eraseUser(userId: number, actorId: number): Promise<boolean> {
  return withTx(async (tx) => {
    const r = (await tx.query('SELECT erased_at FROM account_deletion_requests WHERE user_id=$1 FOR UPDATE', [userId])).rows[0];
    if (!r) throw new DeletionError('not_requested', 'Запрос на удаление не найден');
    if (r.erased_at) return false;
    for (const t of ['auth_identities', 'auth_sessions', 'auth_passwords', 'user_contacts', 'web_registrations', 'user_avatars', 'telegram_accounts', 'favorites', 'saved_filters', 'notifications', 'push_tokens', 'api_tokens', 'photo_staging'])
      await tx.query(`DELETE FROM ${t} WHERE user_id=$1`, [userId]);
    await tx.query('UPDATE users SET name=NULL, phone=NULL, fleet_name=NULL WHERE id=$1', [userId]);
    await tx.query('UPDATE listings SET contact_phone=NULL, contact_whatsapp=NULL, contact_telegram=NULL WHERE owner_id=$1', [userId]);
    await tx.query('UPDATE account_deletion_requests SET erased_at=now(), erased_by=$2 WHERE user_id=$1', [userId, actorId]);
    await tx.query('INSERT INTO audit_log (actor_id, action, entity, entity_id, details) VALUES ($1,$2,$3,$4,$5)', [actorId, 'erase_user', 'user', userId, {}]);
    return true;
  });
}
