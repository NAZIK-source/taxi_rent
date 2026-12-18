import { pool, q } from '../db.js';
import { createHash } from 'node:crypto';
import { readLimited, TooLargeError } from './imageSniff.js';
import { inspectStored } from './photoIntegrity.js';
import { PhotoError, processPhoto, PHOTO_MAX_INPUT_BYTES } from './photoProcess.js';
import { photoKey, photoStorage, type PhotoStorage } from './photoStorage.js';

/** Перенос фото, лежащих только в Telegram, на локальный диск. Идемпотентно: обрабатываются лишь строки без storage_key;
 *  файлы пишутся ДО обновления строки, имя файла зависит от содержимого, поэтому повтор после сбоя безопасен.
 *  Исходная запись (tg_file_id) не меняется и не удаляется: при любой неудаче фото продолжает отдаваться из Telegram. */
export type Fetcher = (fileId: string) => Promise<Buffer>;

export class FetchError extends Error { constructor(public readonly reason: string) { super(reason); this.name = 'FetchError'; } }

/** Скачивание файла из Telegram напрямую по токену. Ошибки несут только короткую причину: ни токена, ни адреса, ни file_id. */
export function telegramFetcher(token: string, opts: { timeoutMs?: number } = {}): Fetcher {
  const timeout = opts.timeoutMs ?? 10_000;
  return async (fileId) => {
    if (!token) throw new FetchError('нет токена');
    let path: string;
    try {
      const r = await fetch(`https://api.telegram.org/bot${token}/getFile`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ file_id: fileId }), signal: AbortSignal.timeout(timeout),
      });
      if (!r.ok) throw new FetchError(`getFile http=${r.status}`);
      const j = (await r.json()) as { ok?: boolean; result?: { file_path?: string } };
      path = String(j?.result?.file_path ?? '');
    } catch (e) { throw e instanceof FetchError ? e : new FetchError('getFile сеть'); }
    if (!/^[A-Za-z0-9_\-./]+$/.test(path) || path.split('/').includes('..')) throw new FetchError('getFile путь');
    try {
      const res = await fetch(`https://api.telegram.org/file/bot${token}/${path}`, { signal: AbortSignal.timeout(timeout) });
      if (!res.ok) throw new FetchError(`download http=${res.status}`);
      return await readLimited(res, PHOTO_MAX_INPUT_BYTES);
    } catch (e) {
      if (e instanceof FetchError) throw e;
      throw new FetchError(e instanceof TooLargeError ? 'download слишком большой' : 'download сеть');
    }
  };
}

export const MIRROR_LOCK_KEY = 727_276;            // advisory-блокировка: одновременно работает один перенос (рядом: 727274 миграции, 727275 канал)

export type PhotoRow = {
  id: number; listing_id: number; tg_file_id: string;
  storage_key?: string | null; thumb_key?: string | null;     // заданы у уже перенесённого (повторный перенос повреждённого)
};
export type MirrorResult = 'stored' | 'failed' | 'skipped';
export type Db = (text: string, params?: unknown[]) => Promise<any[]>;

async function recordFailure(id: number, reason: string) {
  await q(`UPDATE photos SET mirror_attempts = LEAST(mirror_attempts + 1, 100), mirror_failed_at = now(), mirror_fail_reason = $2
           WHERE id = $1`, [id, reason.slice(0, 60)]).catch(() => undefined);
}

/** Ошибка БД ТОЧНО означает «запись не применена»: нарушение ограничения/данных (классы 22, 23), RAISE из триггера (P0), ошибки запроса (42).
 *  Всё остальное (обрыв соединения, таймаут, остановка сервера, неизвестная ошибка) — результат НЕОПРЕДЕЛЁН: запись могла успеть зафиксироваться. */
export function isDefiniteDbFailure(e: unknown): boolean {
  const c = (e as { code?: unknown })?.code;
  return typeof c === 'string' && /^(22|23|P0|42)[0-9A-Z]{3}$/.test(c);
}

/** Удаляет только те файлы, на которые НЕ ссылается актуальная запись (в т.ч. записанная параллельным запуском с тем же содержимым).
 *  Не удалось выяснить состояние строки — ничего не удаляется (лишний файл безвреден, потерянный — нет). */
async function removeIfUnreferenced(storage: PhotoStorage, id: number, keys: string[]) {
  let cur: { storage_key: string | null; thumb_key: string | null } | undefined;
  try { cur = (await q<{ storage_key: string | null; thumb_key: string | null }>('SELECT storage_key, thumb_key FROM photos WHERE id=$1', [id]))[0]; }
  catch { return; }
  for (const k of keys) {
    if (cur && (cur.storage_key === k || cur.thumb_key === k)) continue;
    await storage.delete(k).catch(() => undefined);
  }
}

export async function mirrorPhoto(row: PhotoRow, fetchFile: Fetcher, storage: PhotoStorage, db: Db = q): Promise<{ result: MirrorResult; reason?: string }> {
  const fail = async (reason: string) => { await recordFailure(row.id, reason); return { result: 'failed' as const, reason }; };
  let src: Buffer;
  try { src = await fetchFile(row.tg_file_id); } catch (e) { return fail(e instanceof FetchError ? e.reason : 'fetch'); }
  let p;
  try { p = await processPhoto(src); } catch (e) { return fail(e instanceof PhotoError ? `обработка:${e.code}` : 'обработка'); }
  const fullKey = photoKey(row.listing_id, row.id, p.sha256, 'full');
  const thumbKey = photoKey(row.listing_id, row.id, p.sha256, 'thumb');
  const thumbSha = createHash('sha256').update(p.thumb.data).digest('hex');
  try {
    await storage.put(fullKey, p.full.data);
    await storage.put(thumbKey, p.thumb.data);
  } catch {
    await removeIfUnreferenced(storage, row.id, [fullKey, thumbKey]);
    return fail('диск');
  }
  let upd: any[];
  try {
    upd = await db(
      `UPDATE photos SET storage_key=$3, thumb_key=$4, content_type='image/webp', bytes=$5, width=$6, height=$7, sha256=$8,
              thumb_sha256=$9, thumb_bytes=$10, stored_at=now(), mirror_attempts=0, mirror_failed_at=NULL, mirror_fail_reason=NULL
        WHERE id=$1 AND storage_key IS NOT DISTINCT FROM $2 RETURNING id`,
      [row.id, row.storage_key ?? null, fullKey, thumbKey, p.full.data.length, p.full.width, p.full.height, p.sha256, thumbSha, p.thumb.data.length]);
  } catch (e) {
    if (!isDefiniteDbFailure(e)) return { result: 'failed', reason: 'бд:результат неизвестен' };   // запись могла примениться — файлы НЕ удаляем
    await removeIfUnreferenced(storage, row.id, [fullKey, thumbKey]);
    return fail('бд');
  }
  if (!upd.length) {                                       // строку уже изменил другой запуск: наши файлы нужны, только если на них ссылаются
    await removeIfUnreferenced(storage, row.id, [fullKey, thumbKey]);
    return { result: 'skipped' };
  }
  if (row.storage_key && row.storage_key !== fullKey) await storage.delete(row.storage_key).catch(() => undefined);   // прежние (повреждённые) файлы
  if (row.thumb_key && row.thumb_key !== thumbKey) await storage.delete(row.thumb_key).catch(() => undefined);
  return { result: 'stored' };
}

async function acquireLock(): Promise<null | { release: () => Promise<void> }> {
  const c = await pool.connect();
  try {
    const ok = (await c.query('SELECT pg_try_advisory_lock($1) AS ok', [MIRROR_LOCK_KEY])).rows[0]?.ok === true;
    if (!ok) { c.release(); return null; }
  } catch (e) { c.release(true); throw e; }
  return {
    release: async () => {
      try { await c.query('SELECT pg_advisory_unlock($1)', [MIRROR_LOCK_KEY]); c.release(); }
      catch { c.release(true); }                          // соединение уничтожается — блокировка снимается вместе с сессией
    },
  };
}

export type MirrorOptions = {
  apply: boolean; verify?: boolean; limit?: number; listingId?: number; maxAttempts?: number; delayMs?: number; minFreeBytes?: number;
  fetchFile?: Fetcher; storage?: PhotoStorage | null; log?: (line: string) => void;
};
export type MirrorSummary = {
  mode: 'dry-run' | 'apply';
  totals: { photos: number; stored: number; telegramOnly: number; retryable: number; exhausted: number };
  wouldProcess: number;
  processed: number; stored: number; failed: number; skipped: number; reasons: Record<string, number>;
  verify: null | { checked: number; damaged: number; repaired: number; unrepairable: number; exhausted: number };
  stopped: null | 'limit' | 'disk' | 'no-storage' | 'locked';
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type StoredRow = PhotoRow & { sha256: string | null; bytes: number | null; thumb_sha256: string | null; thumb_bytes: number | null; mirror_attempts: number; tg_file_id: string | null };

export async function mirrorPending(o: MirrorOptions): Promise<MirrorSummary> {
  const maxAttempts = o.maxAttempts ?? 3;
  const listing = o.listingId ?? null;
  const log = o.log ?? (() => undefined);
  const limited = o.limit !== undefined;                       // limit: 0 означает «ничего не обрабатывать», а не «без ограничения»
  const t = (await q<{ photos: number; stored: number; tg_only: number; retryable: number; exhausted: number }>(
    `SELECT count(*)::int AS photos,
            count(*) FILTER (WHERE storage_key IS NOT NULL)::int AS stored,
            count(*) FILTER (WHERE storage_key IS NULL AND tg_file_id IS NOT NULL)::int AS tg_only,
            count(*) FILTER (WHERE storage_key IS NULL AND tg_file_id IS NOT NULL AND mirror_attempts < $1)::int AS retryable,
            count(*) FILTER (WHERE storage_key IS NULL AND tg_file_id IS NOT NULL AND mirror_attempts >= $1)::int AS exhausted
       FROM photos WHERE ($2::bigint IS NULL OR listing_id = $2)`, [maxAttempts, listing]))[0];
  const summary: MirrorSummary = {
    mode: o.apply ? 'apply' : 'dry-run',
    totals: { photos: t.photos, stored: t.stored, telegramOnly: t.tg_only, retryable: t.retryable, exhausted: t.exhausted },
    wouldProcess: limited ? Math.min(o.limit!, t.retryable) : t.retryable,
    processed: 0, stored: 0, failed: 0, skipped: 0, reasons: {}, verify: o.verify ? { checked: 0, damaged: 0, repaired: 0, unrepairable: 0, exhausted: 0 } : null, stopped: null,
  };
  const storage = o.storage === undefined ? photoStorage() : o.storage;
  if (!o.apply && !o.verify) return summary;                   // чистый dry-run: ничего не пишет, ни диск, ни Telegram не трогает
  if ((o.apply || o.verify) && !storage) { summary.stopped = 'no-storage'; return summary; }
  if (o.apply && !o.fetchFile) throw new Error('mirrorPending: не задан источник файлов');
  const st = storage!;

  const lock = o.apply ? await acquireLock() : null;          // два переноса одновременно не работают; dry-run/проверка ничего не пишут и блокировка им не нужна
  if (o.apply && !lock) { summary.stopped = 'locked'; return summary; }
  try {
    if (limited && o.limit === 0) { summary.stopped = 'limit'; if (!o.verify) return summary; }
    const minFree = o.minFreeBytes ?? 200 * 1024 * 1024;
    const budgetLeft = () => !limited || summary.processed < o.limit!;
    const account = (r: { result: MirrorResult; reason?: string }, id: number, repair: boolean) => {
      summary.processed++;
      if (r.result === 'stored') { summary.stored++; if (repair && summary.verify) summary.verify.repaired++; }
      else if (r.result === 'skipped') summary.skipped++;
      else { summary.failed++; const k = r.reason ?? 'ошибка'; summary.reasons[k] = (summary.reasons[k] ?? 0) + 1; }
      log(`photo ${id}: ${r.result}${r.reason ? ' (' + r.reason + ')' : ''}${repair ? ' [повторный перенос]' : ''}`);
    };
    const diskOk = async () => { const free = await st.freeBytes(); return !(free !== null && free < minFree); };

    // 1) фото, которые есть только в Telegram
    if (o.apply && !(limited && o.limit === 0)) {
      let after = 0;
      scan: for (;;) {
        const batch = await q<PhotoRow>(
          `SELECT id, listing_id, tg_file_id FROM photos
            WHERE storage_key IS NULL AND tg_file_id IS NOT NULL AND mirror_attempts < $1 AND id > $2 AND ($3::bigint IS NULL OR listing_id = $3)
            ORDER BY id LIMIT 50`, [maxAttempts, after, listing]);
        if (!batch.length) break;
        for (const row of batch) {
          after = row.id;
          if (!budgetLeft()) { summary.stopped = 'limit'; break scan; }
          if (!(await diskOk())) { summary.stopped = 'disk'; break scan; }
          account(await mirrorPhoto(row, o.fetchFile!, st), row.id, false);
          if (o.delayMs) await sleep(o.delayMs);
        }
      }
    }

    // 2) проверка целостности уже перенесённых и (с --apply) повторный перенос повреждённых
    if (o.verify && summary.stopped !== 'limit' && summary.stopped !== 'disk') {
      const v = summary.verify!;
      let after = 0;
      scan: for (;;) {
        const batch = await q<StoredRow>(
          `SELECT id, listing_id, tg_file_id, storage_key, thumb_key, sha256, bytes, thumb_sha256, thumb_bytes, mirror_attempts FROM photos
            WHERE storage_key IS NOT NULL AND id > $1 AND ($2::bigint IS NULL OR listing_id = $2) ORDER BY id LIMIT 50`, [after, listing]);
        if (!batch.length) break;
        for (const row of batch) {
          after = row.id;
          const chk = await inspectStored(st, row);
          v.checked++;
          if (chk.state === 'ok') continue;
          v.damaged++;
          log(`photo ${row.id}: повреждён (${chk.detail})`);
          if (!row.tg_file_id) { v.unrepairable++; continue; }
          if (row.mirror_attempts >= maxAttempts) { v.exhausted++; continue; }
          if (!o.apply) continue;
          if (!budgetLeft()) { summary.stopped = 'limit'; break scan; }
          if (!(await diskOk())) { summary.stopped = 'disk'; break scan; }
          account(await mirrorPhoto(row as PhotoRow & { tg_file_id: string }, o.fetchFile!, st), row.id, true);
          if (o.delayMs) await sleep(o.delayMs);
        }
      }
    }
    return summary;
  } finally { await lock?.release(); }
}
