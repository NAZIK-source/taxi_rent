import { config } from '../config.js';
import type { Api } from 'grammy';
import { q, withTx, type Tx } from '../db.js';
import { getTelegramIdOfUser } from './listings.js';
import { enqueueChannelSync, queueStats } from './channelQueue.js';
import { inspectStored } from './photoIntegrity.js';
import { photoStorage } from './photoStorage.js';

/**
 * Все действия модерации принимают actorId: number — идентификатор администратора обязателен
 * и записывается в audit_log в той же транзакции, что и само изменение.
 */
const audit = (tx: Tx, actorId: number, action: string, entity: string, entityId: number, details: object = {}) =>
  tx.query('INSERT INTO audit_log (actor_id, action, entity, entity_id, details) VALUES ($1,$2,$3,$4,$5)', [actorId, action, entity, entityId, details]);

export async function listPending(limit = 50) {
  return q(
    `SELECT l.id, l.title, l.section, (SELECT name FROM categories k WHERE k.id=l.category_id) AS category, l.price_day, l.price_week, l.price_hour, l.price_shift, l.price_trip, l.deposit, l.contact_phone, l.created_at,
            (SELECT count(*)::int FROM photos p WHERE p.listing_id=l.id) AS photos,
            COALESCE((SELECT json_agg(p.id ORDER BY p.position, p.id) FROM photos p WHERE p.listing_id=l.id), '[]') AS photo_ids
     FROM listings l WHERE l.status='pending' ORDER BY l.created_at LIMIT $1`, [limit]);
}

async function notifyUser(api: Api | undefined, userId: number, text: string) {
  if (!api) return;
  const tg = await getTelegramIdOfUser(userId);
  if (tg) await api.sendMessage(tg, text).catch((e) => console.error('notifyUser', e));
}

/** Одобрение: pending → active, задача публикации в канал ставится в очередь в той же транзакции. */
export class PhotosUnavailableError extends Error {
  constructor(public readonly bad: number) { super(`Недоступно фото: ${bad}`); this.name = 'PhotosUnavailableError'; }
}
/** Фото, загруженные через сайт (только на диске), перед одобрением должны читаться и совпадать с хэшем: объявление нельзя одобрить, если модератор (или посетитель) не увидит все фото. */
async function assertPhotosViewable(listingId: number) {
  const rows = await q<any>('SELECT storage_key, thumb_key, sha256, bytes, thumb_sha256, thumb_bytes FROM photos WHERE listing_id=$1 AND tg_file_id IS NULL', [listingId]);
  if (!rows.length) return;
  const storage = photoStorage();
  let bad = 0;
  for (const r of rows) if (!storage || (await inspectStored(storage, r)).state !== 'ok') bad++;
  if (bad) throw new PhotosUnavailableError(bad);
}

export async function approveListing(id: number, actorId: number, api?: Api): Promise<boolean> {
  await assertPhotosViewable(id);
  const approved = await withTx(async (tx) => {
    const r = (await tx.query(
      `UPDATE listings SET status=COALESCE((SELECT er.prev_status FROM listing_edit_review er WHERE er.listing_id=listings.id), 'active'::listing_status), moderated_by=$2, moderated_at=now(),
              published_at=now(), updated_at=now(), reject_reason=NULL
       WHERE id=$1 AND status='pending' RETURNING owner_id, section`, [id, actorId])).rows[0];
    if (!r) return null;
    await tx.query('DELETE FROM listing_edit_review WHERE listing_id=$1', [id]);
    await audit(tx, actorId, 'approve', 'listing', id);
    await enqueueChannelSync(id, tx);
    return { id: r.owner_id as number, special: r.section === 'special' };
  });
  if (approved === null) return false;
  const owner = approved.id;
  // Владелец, одобряющий своё объявление (он же админ), уже видит подтверждение в интерфейсе модерации — второе такое же сообщение не шлём.
  // Остальные получатели (владелец-не-модератор) уведомляются как раньше.
  if (owner !== actorId) await notifyUser(api, owner, approved.special && !config.specialPublic ? `✅ Объявление #${id} одобрено. Оно появится на сайте после открытия раздела спецтехники.` : `✅ Объявление #${id} одобрено и опубликовано.`);
  return true;
}

export async function rejectListing(id: number, actorId: number, reason: string, api?: Api): Promise<boolean> {
  let special = false;
  const owner = await withTx(async (tx) => {
    const r = (await tx.query(
      `UPDATE listings SET status='rejected', moderated_by=$2, moderated_at=now(), reject_reason=$3, updated_at=now()
       WHERE id=$1 AND status='pending' RETURNING owner_id, section`, [id, actorId, reason.slice(0, 500)])).rows[0];
    if (!r) return null;
    await tx.query('DELETE FROM listing_edit_review WHERE listing_id=$1', [id]);
    await audit(tx, actorId, 'reject', 'listing', id, { reason });
    special = r.section === 'special';
    return r.owner_id as number;
  });
  if (owner === null) return false;
  if (owner !== actorId) await notifyUser(api, owner, `❌ Объявление #${id} отклонено.\nПричина: ${reason}\n${special ? 'Исправьте объявление и отправьте снова.' : 'Исправьте и добавьте заново: /add'}`);
  return true;
}

/** Блокировка объявления (мошенничество, жалоба). Пост из канала снимается через очередь. */
export async function blockListing(id: number, actorId: number, reason: string): Promise<boolean> {
  return withTx(async (tx) => {
    const r = (await tx.query(
      `UPDATE listings SET status='blocked', moderated_by=$2, moderated_at=now(), reject_reason=$3, updated_at=now()
       WHERE id=$1 AND status NOT IN ('blocked','archived') RETURNING id`, [id, actorId, reason.slice(0, 500)])).rows[0];
    if (!r) return false;
    await tx.query('DELETE FROM listing_edit_review WHERE listing_id=$1', [id]);
    await audit(tx, actorId, 'block', 'listing', id, { reason });
    await enqueueChannelSync(id, tx);
    return true;
  });
}

const USER_BLOCK_MARK = 'user_blocked:';

/** Блокировка пользователя: он не может пользоваться ботом/API, все его объявления снимаются. */
export async function blockUser(userId: number, actorId: number, reason: string): Promise<boolean> {
  return withTx(async (tx) => {
    const u = (await tx.query(`UPDATE users SET is_blocked=true WHERE id=$1 AND NOT is_blocked AND NOT EXISTS (SELECT 1 FROM user_roles r WHERE r.user_id=users.id AND r.role='admin') RETURNING id`, [userId])).rows[0];
    if (!u) return false;
    const ls = (await tx.query(
      `UPDATE listings SET status='blocked', moderated_by=$2, moderated_at=now(), reject_reason=$3, updated_at=now()
       WHERE owner_id=$1 AND status NOT IN ('blocked','archived') RETURNING id`, [userId, actorId, USER_BLOCK_MARK + reason.slice(0, 480)])).rows;
    for (const l of ls) await enqueueChannelSync(l.id, tx);
    await audit(tx, actorId, 'block_user', 'user', userId, { reason, listings: ls.length });
    return true;
  });
}

/** Разблокировка: объявления, снятые вместе с пользователем, возвращаются НА ПОВТОРНУЮ модерацию, а не сразу в канал. */
export async function unblockUser(userId: number, actorId: number): Promise<boolean> {
  return withTx(async (tx) => {
    const u = (await tx.query(`UPDATE users SET is_blocked=false WHERE id=$1 AND is_blocked AND NOT EXISTS (SELECT 1 FROM account_deletion_requests d WHERE d.user_id=users.id) RETURNING id`, [userId])).rows[0];
    if (!u) return false;
    const ls = (await tx.query(
      `UPDATE listings SET status='pending', reject_reason=NULL, updated_at=now() WHERE owner_id=$1 AND status='blocked' AND reject_reason LIKE $2 RETURNING id`,
      [userId, USER_BLOCK_MARK + '%'])).rows;
    await audit(tx, actorId, 'unblock_user', 'user', userId, { restoredToModeration: ls.length });
    return true;
  });
}

export async function retryChannelJob(listingId: number, actorId: number): Promise<boolean> {
  return withTx(async (tx) => {
    const r = (await tx.query(
      `UPDATE channel_jobs SET status='pending', attempts=0, next_attempt_at=now(), last_error=NULL, version=version+1, updated_at=now()
       WHERE listing_id=$1 AND status='failed' AND NOT EXISTS (SELECT 1 FROM channel_send_guard g WHERE g.listing_id=$1) RETURNING listing_id`, [listingId])).rows[0];
    if (!r) return false;
    await audit(tx, actorId, 'retry_channel_job', 'listing', listingId);
    return true;
  });
}

export class ReconcileError extends Error { constructor(public readonly code: 'no_guard' | 'bad_message' | 'busy', m: string) { super(m); } }

/**
 * Ручная сверка после неопределённой отправки в канал (администратор смотрит канал):
 *  posted     — пост в канале есть: фиксируем его (message_id) и снимаем защиту; дальше синхронизация только РЕДАКТИРУЕТ этот пост;
 *  not_posted — поста нет: снимаем защиту и ставим задачу заново, будет ровно одна новая публикация.
 */
export async function reconcileChannelPost(listingId: number, actorId: number, a: { action: 'posted'; messageId?: number; chatId?: number } | { action: 'not_posted' }): Promise<void> {
  await withTx(async (tx) => {
    // Та же блокировка, что держит syncChannel на время отправки (727275): пока отправка идёт, снимать защиту нельзя — иначе пост появится, а защита/запись разойдутся.
    // Блокировка свободна — значит активной отправки нет (в том числе процесс мог упасть: тогда сверка законна). Ждать не будем: сразу «занято».
    if (!(await tx.query('SELECT pg_try_advisory_xact_lock($1, $2) AS ok', [727275, listingId])).rows[0].ok) throw new ReconcileError('busy', 'Сейчас идёт отправка в канал. Подождите её окончания и повторите сверку');
    const g = (await tx.query('SELECT * FROM channel_send_guard WHERE listing_id=$1 FOR UPDATE', [listingId])).rows[0];
    if (!g) throw new ReconcileError('no_guard', 'Нет неопределённой отправки для этого объявления');
    if (a.action === 'posted') {
      const mid = a.messageId ?? (g.message_id ? Number(g.message_id) : 0), cid = a.chatId ?? (g.chat_id ? Number(g.chat_id) : 0);
      if (!Number.isInteger(mid) || mid <= 0 || !Number.isInteger(cid) || cid === 0) throw new ReconcileError('bad_message', 'Укажите message_id (и chat_id) найденного поста');
      const hasPhoto = Number((await tx.query('SELECT count(*)::int n FROM photos WHERE listing_id=$1', [listingId])).rows[0].n) > 0;
      await tx.query(
        `INSERT INTO channel_posts (listing_id, chat_id, message_id, has_photo) VALUES ($1,$2,$3,$4)
         ON CONFLICT (listing_id) DO UPDATE SET chat_id=$2, message_id=$3, has_photo=$4, posted_at=now()`, [listingId, cid, mid, hasPhoto]);
    }
    await tx.query('DELETE FROM channel_send_guard WHERE listing_id=$1', [listingId]);
    await tx.query(
      `INSERT INTO channel_jobs (listing_id) VALUES ($1)
       ON CONFLICT (listing_id) DO UPDATE SET version = channel_jobs.version + 1, status='pending', attempts=0, next_attempt_at=now(), last_error=NULL, updated_at=now()`, [listingId]);
    await audit(tx, actorId, 'reconcile_channel_post', 'listing', listingId, { action: a.action, ...(a.action === 'posted' ? { messageId: a.messageId ?? g.message_id ?? null } : {}) });
  });
}

export async function listAudit(limit = 100, entity?: string) {
  return q(
    `SELECT a.id, a.actor_id, u.name AS actor_name, a.action, a.entity, a.entity_id, a.details, a.created_at
     FROM audit_log a LEFT JOIN users u ON u.id=a.actor_id
     WHERE ($2::text IS NULL OR a.entity=$2) ORDER BY a.id DESC LIMIT $1`, [limit, entity ?? null]);
}

export async function getStats() {
  const one = async (sql: string) => (await q<{ n: number }>(sql))[0].n;
  const [users, owners, active, pending, views, contacts, visits, convertedVisits, byApp, topMakes, avgPrices, queue] = await Promise.all([
    one(`SELECT count(*)::int n FROM users WHERE NOT is_test`),
    one(`SELECT count(DISTINCT owner_id)::int n FROM listings WHERE NOT is_test`),
    one(`SELECT count(*)::int n FROM listings WHERE status='active' AND NOT is_test`),
    one(`SELECT count(*)::int n FROM listings WHERE status='pending' AND NOT is_test`),
    one(`SELECT COALESCE(sum(views),0)::int n FROM listings WHERE NOT is_test`),
    one(`SELECT count(*)::int n FROM contact_events c0 WHERE NOT EXISTS (SELECT 1 FROM listings l0 WHERE l0.id=c0.listing_id AND l0.is_test)`),
    one(`SELECT count(*)::int n FROM visits`),
    one(`SELECT count(DISTINCT visit_id)::int n FROM contact_events WHERE visit_id IS NOT NULL`),
    q(`SELECT COALESCE(v.utm_source,'(direct)') AS source, count(DISTINCT v.id)::int AS visits, count(c.id)::int AS contacts
       FROM visits v LEFT JOIN contact_events c ON c.visit_id=v.id GROUP BY 1 ORDER BY visits DESC LIMIT 20`),
    q(`SELECT a.make, count(*)::int n FROM car_attrs a JOIN listings l ON l.id=a.listing_id WHERE l.status='active' AND NOT l.is_test GROUP BY 1 ORDER BY n DESC LIMIT 10`),
    q(`SELECT a.make, round(avg(l.price_day))::int AS avg_day, round(avg(l.price_week))::int AS avg_week
       FROM car_attrs a JOIN listings l ON l.id=a.listing_id WHERE l.status='active' AND NOT l.is_test GROUP BY 1 ORDER BY count(*) DESC LIMIT 10`),
    queueStats(),
  ]);
  return {
    users, owners, activeListings: active, pendingListings: pending, views, contacts, visits,
    visitToContactRate: visits ? Math.round((convertedVisits / visits) * 1000) / 10 : null,
    bySource: byApp, topMakes, avgPrices, channelQueue: queue,
  };
}
