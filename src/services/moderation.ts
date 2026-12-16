import type { Api } from 'grammy';
import { q } from '../db.js';
import { config } from '../config.js';
import { getListing, getTelegramIdOfUser } from './listings.js';
import { syncChannel } from './channel.js';

export async function listPending(limit = 50) {
  return q(
    `SELECT l.id, l.title, l.city_id, l.price_day, l.price_week, l.deposit, l.contact_phone, l.created_at,
            (SELECT count(*)::int FROM photos p WHERE p.listing_id=l.id) AS photos
     FROM listings l WHERE l.status='pending' ORDER BY l.created_at LIMIT $1`, [limit]);
}

async function notifyOwner(api: Api | undefined, ownerId: number, text: string) {
  if (!api) return;
  const tg = await getTelegramIdOfUser(ownerId);
  if (tg) await api.sendMessage(tg, text).catch((e) => console.error('notifyOwner', e));
}

/** Одобрение: pending → active, пост в канал, уведомление владельцу. actorId = null для админ-токена. */
export async function approveListing(id: number, actorId: number | null, api?: Api): Promise<boolean> {
  const r = await q(
    `UPDATE listings SET status='active', moderated_by=$2, moderated_at=now(), published_at=now(), updated_at=now(), reject_reason=NULL
     WHERE id=$1 AND status='pending' RETURNING owner_id`, [id, actorId]);
  if (!r[0]) return false;
  await q(`INSERT INTO audit_log (actor_id, action, entity, entity_id) VALUES ($1,'approve','listing',$2)`, [actorId, id]);
  if (api) await syncChannel(api, id);
  await notifyOwner(api, r[0].owner_id, `✅ Объявление #${id} одобрено и опубликовано.\n${config.siteUrl}`);
  return true;
}

export async function rejectListing(id: number, actorId: number | null, reason: string, api?: Api): Promise<boolean> {
  const r = await q(
    `UPDATE listings SET status='rejected', moderated_by=$2, moderated_at=now(), reject_reason=$3, updated_at=now()
     WHERE id=$1 AND status='pending' RETURNING owner_id`, [id, actorId, reason.slice(0, 500)]);
  if (!r[0]) return false;
  await q(`INSERT INTO audit_log (actor_id, action, entity, entity_id, details) VALUES ($1,'reject','listing',$2,$3)`,
    [actorId, id, { reason }]);
  await notifyOwner(api, r[0].owner_id, `❌ Объявление #${id} отклонено.\nПричина: ${reason}\nИсправьте и добавьте заново: /add`);
  return true;
}

/** Блокировка опубликованного объявления (мошенничество, жалоба). Пост из канала удаляется. */
export async function blockListing(id: number, actorId: number | null, reason: string, api?: Api): Promise<boolean> {
  const r = await q(
    `UPDATE listings SET status='blocked', moderated_by=$2, moderated_at=now(), reject_reason=$3, updated_at=now()
     WHERE id=$1 AND status<>'blocked' RETURNING owner_id`, [id, actorId, reason.slice(0, 500)]);
  if (!r[0]) return false;
  await q(`INSERT INTO audit_log (actor_id, action, entity, entity_id, details) VALUES ($1,'block','listing',$2,$3)`, [actorId, id, { reason }]);
  if (api) await syncChannel(api, id);
  return true;
}

export async function getStats() {
  const one = async (sql: string) => (await q<{ n: number }>(sql))[0].n;
  const [users, owners, active, pending, views, contacts, visits, convertedVisits, byApp, topMakes, avgPrices] = await Promise.all([
    one(`SELECT count(*)::int n FROM users`),
    one(`SELECT count(DISTINCT owner_id)::int n FROM listings`),
    one(`SELECT count(*)::int n FROM listings WHERE status='active'`),
    one(`SELECT count(*)::int n FROM listings WHERE status='pending'`),
    one(`SELECT COALESCE(sum(views),0)::int n FROM listings`),
    one(`SELECT count(*)::int n FROM contact_events`),
    one(`SELECT count(*)::int n FROM visits`),
    one(`SELECT count(DISTINCT visit_id)::int n FROM contact_events WHERE visit_id IS NOT NULL`),
    q(`SELECT COALESCE(v.utm_source,'(direct)') AS source, count(DISTINCT v.id)::int AS visits, count(c.id)::int AS contacts
       FROM visits v LEFT JOIN contact_events c ON c.visit_id=v.id GROUP BY 1 ORDER BY visits DESC LIMIT 20`),
    q(`SELECT a.make, count(*)::int n FROM car_attrs a JOIN listings l ON l.id=a.listing_id WHERE l.status='active' GROUP BY 1 ORDER BY n DESC LIMIT 10`),
    q(`SELECT a.make, round(avg(l.price_day))::int AS avg_day, round(avg(l.price_week))::int AS avg_week
       FROM car_attrs a JOIN listings l ON l.id=a.listing_id WHERE l.status='active' GROUP BY 1 ORDER BY count(*) DESC LIMIT 10`),
  ]);
  return {
    users, owners, activeListings: active, pendingListings: pending, views, contacts, visits,
    visitToContactRate: visits ? Math.round((convertedVisits / visits) * 1000) / 10 : null, // % визитов, закончившихся обращением
    bySource: byApp, topMakes, avgPrices,
  };
}
