import { createHash } from 'node:crypto';
import { q } from '../db.js';

/**
 * Счётчики попыток в БД (общие для всех экземпляров сервиса, переживают перезапуск). Окна фиксированные.
 * Ключ с IP хэшируется: адрес в таблице не хранится.
 */
export const ipKey = (prefix: string, ip: string) => `${prefix}:${createHash('sha256').update(ip).digest('hex').slice(0, 24)}`;

/** Увеличивает счётчик окна и возвращает новое значение (атомарно, без потерь при параллельных запросах). */
export async function throttleHit(key: string, windowMs: number): Promise<number> {
  const w = Math.max(1, Math.floor(windowMs / 1000));
  const r = await q<{ count: number }>(
    `INSERT INTO auth_throttle (key, window_start, count)
     VALUES ($1, to_timestamp(floor(extract(epoch FROM now()) / $2) * $2), 1)
     ON CONFLICT (key, window_start) DO UPDATE SET count = auth_throttle.count + 1
     RETURNING count`, [key, w]);
  return r[0].count;
}

/** Текущее значение счётчика окна без увеличения. */
export async function throttleCount(key: string, windowMs: number): Promise<number> {
  const w = Math.max(1, Math.floor(windowMs / 1000));
  const r = await q<{ count: number }>(
    `SELECT count FROM auth_throttle WHERE key=$1 AND window_start = to_timestamp(floor(extract(epoch FROM now()) / $2) * $2)`, [key, w]);
  return r[0]?.count ?? 0;
}
