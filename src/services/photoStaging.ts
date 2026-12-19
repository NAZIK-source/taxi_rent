import { createHash } from 'node:crypto';
import { pool, q, withTx, type Tx } from '../db.js';
import { config } from '../config.js';
import { matchesStored } from './photoIntegrity.js';
import { photoLimit } from './photoLimit.js';
import { PhotoError, processPhoto, type PhotoErrorCode } from './photoProcess.js';
import { photoKey, photoStorage, stagingKey, StorageError, type PhotoStorage } from './photoStorage.js';
import { throttleHit } from './throttle.js';

/**
 * Временное хранение фото, загруженных через сайт, до создания объявления (этап B1).
 *  • файл обрабатывается так же, как фото из Telegram (WebP, без метаданных, миниатюра, ≤1 одновременно) и кладётся в st/…;
 *  • строка photo_staging живёт 24 часа; одна и та же фотография в одном черновике не дублируется;
 *  • при создании объявления файлы копируются в окончательные ключи ph/…, строка помечается claimed_at;
 *  • удаляют файлы и строки только сервис очистки (cleanupStaging) и явное удаление владельцем — вместе, строка после файлов.
 */
export const STAGING_TTL_HOURS = 24;
export const STAGING_USER_MAX = 9;               // всего непотраченных загрузок на пользователя (≈3 черновика по 3 фото)
export const UPLOADS_PER_HOUR = 30;              // попыток загрузки в час на пользователя (в счёт идут и отклонённые)
export const MIN_FREE_BYTES = 200 * 1024 * 1024; // на диске меньше — новые загрузки не принимаются
export const DRAFT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type StagingErrorCode = 'disabled' | 'draft_full' | 'quota' | 'rate' | 'storage_full' | 'storage' | 'gone' | PhotoErrorCode;
export class StagingError extends Error {
  constructor(public readonly code: StagingErrorCode, message?: string) { super(message ?? code); this.name = 'StagingError'; }
}

export type StagedPhoto = { id: number; draft_id: string; width: number; height: number; bytes: number; expires_at: Date; created_at: Date };
const COLS = 'id, draft_id, width, height, bytes, expires_at, created_at';
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

async function bestEffortDelete(storage: PhotoStorage, keys: string[]) {
  for (const k of keys) { try { await storage.delete(k); } catch { /* останется для очистки/ручной проверки */ } }
}

export async function listDraftPhotos(userId: number, draftId: string): Promise<StagedPhoto[]> {
  return q<StagedPhoto>(`SELECT ${COLS} FROM photo_staging WHERE user_id=$1 AND draft_id=$2 AND claimed_at IS NULL AND expires_at > now() ORDER BY created_at, id`, [userId, draftId]);
}

/** Загрузка одной фотографии (сырые байты JPEG/PNG/WebP). Повтор той же фотографии в том же черновике возвращает прежнюю запись. */
export async function uploadStaged(userId: number, draftId: string, input: Buffer): Promise<{ photo: StagedPhoto; duplicate: boolean }> {
  const storage = photoStorage();
  if (!config.webListingsEnabled || !storage) throw new StagingError('disabled');
  if (!DRAFT_ID_RE.test(draftId)) throw new StagingError('gone', 'draft');
  if (((await storage.freeBytes()) ?? Infinity) < MIN_FREE_BYTES) throw new StagingError('storage_full');
  if ((await throttleHit(`stg-up:${userId}`, 3_600_000)) > UPLOADS_PER_HOUR) throw new StagingError('rate');

  const count = async (db: { query: Tx['query'] } | typeof pool, draft?: string) =>
    Number((await db.query(`SELECT count(*)::int AS n FROM photo_staging WHERE user_id=$1 AND claimed_at IS NULL AND expires_at > now()${draft ? ' AND draft_id=$2' : ''}`,
      draft ? [userId, draft] : [userId])).rows[0].n);
  // дешёвая проверка до тяжёлой обработки; окончательная — в транзакции под блокировкой пользователя
  if (await count(pool, draftId) >= photoLimit({ ownerId: userId })) throw new StagingError('draft_full');
  if (await count(pool) >= STAGING_USER_MAX) throw new StagingError('quota');

  const p = await processPhoto(input);                                  // PhotoError: format/pixels/too_large/corrupt/busy…
  const thumbSha = sha(p.thumb.data);
  const id = Number((await q<{ id: number }>(`SELECT nextval(pg_get_serial_sequence('photo_staging','id')) AS id`))[0].id);
  const fullKey = stagingKey(userId, id, p.sha256, 'full'), thumbKey = stagingKey(userId, id, p.sha256, 'thumb');
  try { await storage.put(fullKey, p.full.data); await storage.put(thumbKey, p.thumb.data); }
  catch { await bestEffortDelete(storage, [fullKey, thumbKey]); throw new StagingError('storage'); }

  let result: { photo: StagedPhoto; duplicate: boolean; stale?: string[] } | null = null;
  let definite = true;
  try {
    result = await withTx(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(727277, $1::int)', [userId % 2147483647]);       // квоты проверяются без гонок
      if (await count(tx, draftId) >= photoLimit({ ownerId: userId })) throw new StagingError('draft_full');
      const ex = (await tx.query(
        `SELECT id, storage_key, thumb_key, expires_at > now() AS live FROM photo_staging WHERE user_id=$1 AND draft_id=$2 AND sha256=$3 AND claimed_at IS NULL FOR UPDATE`,
        [userId, draftId, p.sha256])).rows[0];
      if (ex?.live) return { photo: (await tx.query(`SELECT ${COLS} FROM photo_staging WHERE id=$1`, [ex.id])).rows[0], duplicate: true };
      if (await count(tx) >= STAGING_USER_MAX) throw new StagingError('quota');
      if (ex) {                                                          // просроченная запись с тем же хэшем: обновляем её, старые файлы удалятся после коммита
        const r = (await tx.query(
          `UPDATE photo_staging SET storage_key=$2, thumb_key=$3, thumb_sha256=$4, bytes=$5, thumb_bytes=$6, width=$7, height=$8,
                  created_at=now(), expires_at=now() + interval '${STAGING_TTL_HOURS} hours' WHERE id=$1 RETURNING ${COLS}`,
          [ex.id, fullKey, thumbKey, thumbSha, p.full.data.length, p.thumb.data.length, p.full.width, p.full.height])).rows[0];
        return { photo: r, duplicate: false, stale: [ex.storage_key, ex.thumb_key] };
      }
      const r = (await tx.query(
        `INSERT INTO photo_staging (id, user_id, draft_id, storage_key, thumb_key, sha256, thumb_sha256, bytes, thumb_bytes, width, height)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING ${COLS}`,
        [id, userId, draftId, fullKey, thumbKey, p.sha256, thumbSha, p.full.data.length, p.thumb.data.length, p.full.width, p.full.height])).rows[0];
      return { photo: r, duplicate: false };
    });
  } catch (e) {
    // StagingError/ошибка SQL до коммита — запись не создана; при обрыве соединения результат неизвестен, файлы не трогаем (очистка найдёт их по строке или они безвредны)
    definite = e instanceof StagingError || (typeof (e as any)?.code === 'string' && /^(22|23|42|P0)/.test((e as any).code));
    if (definite) await bestEffortDelete(storage, [fullKey, thumbKey]);
    throw e;
  }
  if (result.duplicate) await bestEffortDelete(storage, [fullKey, thumbKey]);
  if (result.stale) await bestEffortDelete(storage, result.stale);
  return { photo: result.photo, duplicate: result.duplicate };
}

/** Владелец удаляет свою непотраченную загрузку. false — нет такой (или чужая/уже использована). */
export async function deleteStaged(userId: number, id: number): Promise<boolean> {
  const storage = photoStorage();
  const row = (await q<{ storage_key: string; thumb_key: string }>(
    `SELECT storage_key, thumb_key FROM photo_staging WHERE id=$1 AND user_id=$2 AND claimed_at IS NULL`, [id, userId]))[0];
  if (!row) return false;
  if (storage) {
    try { await storage.delete(row.storage_key); await storage.delete(row.thumb_key); }
    catch { throw new StagingError('storage'); }                         // файлы не удалились — строку сохраняем, чтобы они не осиротели
  }
  await q(`DELETE FROM photo_staging WHERE id=$1 AND user_id=$2 AND claimed_at IS NULL`, [id, userId]);
  return true;
}

/** Миниатюра загрузки для предпросмотра (только владельцу, только непотраченная). null — нет/чужая/повреждена. */
export async function readStagedThumb(userId: number, id: number): Promise<Buffer | null> {
  const storage = photoStorage();
  if (!storage) return null;
  const r = (await q<{ thumb_key: string; thumb_sha256: string; thumb_bytes: number }>(
    `SELECT thumb_key, thumb_sha256, thumb_bytes FROM photo_staging WHERE id=$1 AND user_id=$2 AND claimed_at IS NULL AND expires_at > now()`, [id, userId]))[0];
  if (!r) return null;
  try {
    const data = await storage.read(r.thumb_key, 2 * 1024 * 1024);
    return data && matchesStored(data, r.thumb_sha256, r.thumb_bytes) ? data : null;
  } catch { return null; }
}

/**
 * Привязка загруженных фото к создаваемому объявлению — вызывается ВНУТРИ транзакции создания (после вставки объявления).
 * Строки блокируются FOR UPDATE и должны принадлежать пользователю, быть непотраченными и непросроченными; порядок = порядок ids.
 * Файлы копируются в ph/… (проверяя хэш), затем вставляются строки photos. Любая ошибка → откат всей транзакции (объявление не создаётся).
 * Возвращает записанные ключи: при откате вызывающий удаляет их через removeWritten.
 */
export async function attachStaged(tx: Tx, userId: number, listingId: number, ids: number[], written: string[]): Promise<void> {
  const storage = photoStorage();
  if (!storage) throw new StagingError('disabled');
  if (new Set(ids).size !== ids.length) throw new StagingError('gone', 'duplicate ids');
  if (ids.length > photoLimit({ ownerId: userId, listingId })) throw new StagingError('draft_full');
  const rows = (await tx.query(
    `SELECT id, storage_key, thumb_key, sha256, thumb_sha256, bytes, thumb_bytes, width, height FROM photo_staging
      WHERE id = ANY($1::bigint[]) AND user_id=$2 AND claimed_at IS NULL AND expires_at > now() ORDER BY id FOR UPDATE`, [ids, userId])).rows;
  if (rows.length !== ids.length) throw new StagingError('gone');
  const byId = new Map(rows.map((r: any) => [Number(r.id), r]));
  for (const [pos, sid] of ids.entries()) {
    const r: any = byId.get(sid);
    const full = await storage.read(r.storage_key, 2 * 1024 * 1024).catch(() => null);
    const thumb = await storage.read(r.thumb_key, 2 * 1024 * 1024).catch(() => null);
    if (!full || !thumb || !matchesStored(full, r.sha256, r.bytes) || !matchesStored(thumb, r.thumb_sha256, r.thumb_bytes)) throw new StagingError('gone', 'файл повреждён');
    const photoId = Number((await tx.query(`SELECT nextval(pg_get_serial_sequence('photos','id')) AS id`)).rows[0].id);
    const fk = photoKey(listingId, photoId, r.sha256, 'full'), tk = photoKey(listingId, photoId, r.sha256, 'thumb');
    try { written.push(fk); await storage.put(fk, full); written.push(tk); await storage.put(tk, thumb); }
    catch { throw new StagingError('storage'); }
    await tx.query(
      `INSERT INTO photos (id, listing_id, tg_file_id, storage_key, thumb_key, content_type, bytes, width, height, sha256, thumb_sha256, thumb_bytes, stored_at, position)
       VALUES ($1,$2,NULL,$3,$4,'image/webp',$5,$6,$7,$8,$9,$10,now(),$11)`,
      [photoId, listingId, fk, tk, r.bytes, r.width, r.height, r.sha256, r.thumb_sha256, r.thumb_bytes, pos]);
    await tx.query(`UPDATE photo_staging SET claimed_at=now(), claimed_listing_id=$2 WHERE id=$1`, [sid, listingId]);
  }
}

/** Удаляет файлы, записанные откатившейся транзакцией (best effort; повторный ключ безопасен — файлы с тем же именем содержат те же байты). */
export async function removeWritten(keys: string[]) {
  const storage = photoStorage();
  if (storage) await bestEffortDelete(storage, keys);
}

/**
 * Очистка: просроченные непотраченные загрузки и потраченные (claimed) старше часа. Файлы удаляются ДО строки;
 * не удалось удалить файл → строка остаётся до следующего запуска. Пачка ограничена. Без хранилища — ничего не делает.
 */
export async function cleanupStaging(limit = 200): Promise<{ removed: number; failed: number }> {
  const storage = photoStorage();
  if (!storage) return { removed: 0, failed: 0 };
  const rows = await q<{ id: number; storage_key: string; thumb_key: string }>(
    `SELECT id, storage_key, thumb_key FROM photo_staging
      WHERE (claimed_at IS NULL AND expires_at <= now()) OR (claimed_at IS NOT NULL AND claimed_at < now() - interval '1 hour')
      ORDER BY id LIMIT $1`, [limit]);
  let removed = 0, failed = 0;
  for (const r of rows) {
    try {
      // файлы потраченной загрузки (st/…) отдельны от окончательных (ph/…) — удаляются безопасно
      await storage.delete(r.storage_key); await storage.delete(r.thumb_key);
      await q('DELETE FROM photo_staging WHERE id=$1', [r.id]); removed++;
    } catch (e) { failed++; if (!(e instanceof StorageError) && !(e as any)?.code) throw e; }
  }
  return { removed, failed };
}
