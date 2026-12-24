import { createHash } from 'node:crypto';
import { q, withTx } from '../db.js';
import { config } from '../config.js';

export type EventType = 'impression' | 'click' | 'view' | 'contact';
export type Source = 'site' | 'android' | 'telegram';
export type Visitor = { ip?: string; userAgent?: string; userId?: number | null; source?: Source };

// Без голого «telegram»: встроенный браузер Telegram — это живой человек. TelegramBot — превью ссылок.
export const BOT_UA = /bot|crawl|spider|slurp|preview|facebookexternalhit|^whatsapp|curl|wget|python|headless/i;
/** Окна технических дублей, секунды: двойной запрос, перерисовка каталога, обновление страницы. */
const DUP_SEC: Record<EventType, number> = { impression: 1800, click: 10, view: 10, contact: 2 };
/** Потолок от накрутки: событий одного типа от одного посетителя на объявление за сутки. */
const DAY_CAP = 50;
export const UNIQUE_CONTACT_MIN = 30;

export function sourceOf(userAgent: string): Source {
  return /TaxiRent(App|-Android)\//.test(userAgent) ? 'android' : 'site';
}

function visitorOf(v: Visitor): { hash: string; source: Source } | null {
  let raw: string; let source: Source;
  if (v.source === 'telegram' && !v.userAgent) {       // бот: посетитель — пользователь, IP и User-Agent нет
    if (!v.userId) return null;
    raw = `tg|${v.userId}`; source = 'telegram';
  } else {
    if (!v.userAgent || BOT_UA.test(v.userAgent)) return null;
    raw = `${v.ip}|${v.userAgent}`; source = v.source ?? sourceOf(v.userAgent);            // метка ?src=tg — переход из Telegram-канала
  }
  return { hash: createHash('sha256').update(`${raw}|${config.viewSalt}`).digest('hex').slice(0, 32), source };
}

/**
 * Записывает событие по опубликованным объявлениям. Не считаются: боты, свои объявления, администраторы и модераторы,
 * технические дубли. Для контактов is_unique = не было такого же канала от этого посетителя за 30 минут.
 * Возвращает число записанных событий.
 */
export async function recordEvents(type: EventType, listingIds: number[], visitor: Visitor, channel: 'whatsapp' | 'call' | 'telegram' | null = null): Promise<number> {
  const v = visitorOf(visitor);
  const ids = [...new Set(listingIds)].filter((id) => !config.seoExcludeListingIds.includes(id)).sort((a, b) => a - b);
  if (!v || !ids.length) return 0;
  const userId = visitor.userId ?? null;
  if (userId && (await q(`SELECT 1 FROM user_roles WHERE user_id=$1 AND role IN ('admin','moderator')`, [userId])).length) return 0;
  if (userId && (await q('SELECT 1 FROM users WHERE id=$1 AND is_test', [userId])).length) return 0;        // тестовый аккаунт (проверка Google Play) в статистику не пишется
  return withTx(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`ev:${v.hash}`]);   // параллельные запросы одного посетителя — по очереди
    const r = await tx.query(
      `INSERT INTO listing_events (listing_id, owner_id, section, type, channel, source, visitor_hash, is_unique)
       SELECT l.id, l.owner_id, CASE WHEN c.slug = 'cars' THEN 'taxi' ELSE 'special' END, $2::text, $3::text, $4, $5,
              CASE WHEN $2::text = 'contact' THEN NOT EXISTS (SELECT 1 FROM listing_events e WHERE e.visitor_hash=$5 AND e.listing_id=l.id
                     AND e.type='contact' AND e.channel=$3::text AND e.created_at > now() - make_interval(mins => $9)) END
         FROM listings l JOIN categories c ON c.id = l.category_id
        WHERE l.id = ANY($1::bigint[]) AND NOT l.is_test AND l.status IN ('active','rented','paused') AND (l.section = 'taxi' OR $10::boolean)
          AND ($6::bigint IS NULL OR l.owner_id IS DISTINCT FROM $6)
          AND NOT EXISTS (SELECT 1 FROM listing_events e WHERE e.visitor_hash=$5 AND e.listing_id=l.id AND e.type=$2::text
                AND e.channel IS NOT DISTINCT FROM $3::text AND e.created_at > now() - make_interval(secs => $7))
          AND (SELECT count(*) FROM listing_events e WHERE e.visitor_hash=$5 AND e.listing_id=l.id AND e.type=$2::text
                AND e.created_at > now() - interval '1 day') < $8`,
      [ids, type, channel, v.source, v.hash, userId, DUP_SEC[type], DAY_CAP, UNIQUE_CONTACT_MIN, config.specialPublic]);
    return r.rowCount ?? 0;
  });
}

/** Статистика не должна ломать просмотр и выдачу контакта. */
export async function recordEventsSafe(...args: Parameters<typeof recordEvents>): Promise<void> {
  try { await recordEvents(...args); } catch (e) { console.error('listing_events:', (e as Error).message); }
}

/** Идентификаторы посетителей хранятся 12 месяцев; сами события остаются бессрочно, поэтому накопленные показатели не меняются. */
export async function forgetOldVisitors(): Promise<number> {
  return (await q(`UPDATE listing_events SET visitor_hash = NULL
    WHERE visitor_hash IS NOT NULL AND day < ((now() AT TIME ZONE 'Asia/Almaty')::date - interval '12 months')::date RETURNING 1`)).length;
}
