import { q } from '../db.js';
import { readLimited, TooLargeError } from './imageSniff.js';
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

export type PhotoRow = { id: number; listing_id: number; tg_file_id: string };
export type MirrorResult = 'stored' | 'failed';

async function recordFailure(id: number, reason: string) {
  await q(`UPDATE photos SET mirror_attempts = LEAST(mirror_attempts + 1, 100), mirror_failed_at = now(), mirror_fail_reason = $2
           WHERE id = $1 AND storage_key IS NULL`, [id, reason.slice(0, 60)]).catch(() => undefined);
}

export async function mirrorPhoto(row: PhotoRow, fetchFile: Fetcher, storage: PhotoStorage): Promise<{ result: MirrorResult; reason?: string }> {
  const fail = async (reason: string) => { await recordFailure(row.id, reason); return { result: 'failed' as const, reason }; };
  let src: Buffer;
  try { src = await fetchFile(row.tg_file_id); } catch (e) { return fail(e instanceof FetchError ? e.reason : 'fetch'); }
  let p;
  try { p = await processPhoto(src); } catch (e) { return fail(e instanceof PhotoError ? `обработка:${e.code}` : 'обработка'); }
  const fullKey = photoKey(row.listing_id, row.id, p.sha256, 'full');
  const thumbKey = photoKey(row.listing_id, row.id, p.sha256, 'thumb');
  try {
    await storage.put(fullKey, p.full.data);
    await storage.put(thumbKey, p.thumb.data);
  } catch {
    await storage.delete(fullKey).catch(() => undefined);
    await storage.delete(thumbKey).catch(() => undefined);
    return fail('диск');
  }
  try {
    const r = await q(
      `UPDATE photos SET storage_key=$2, thumb_key=$3, content_type='image/webp', bytes=$4, width=$5, height=$6, sha256=$7, stored_at=now(),
              mirror_failed_at=NULL, mirror_fail_reason=NULL
        WHERE id=$1 AND storage_key IS NULL RETURNING id`,
      [row.id, fullKey, thumbKey, p.full.data.length, p.full.width, p.full.height, p.sha256]);
    if (!r.length) return { result: 'stored' };           // параллельный запуск уже перенёс это фото; файлы с тем же именем и содержимым оставляем
  } catch {
    await storage.delete(fullKey).catch(() => undefined);
    await storage.delete(thumbKey).catch(() => undefined);
    return { result: 'failed', reason: 'бд' };
  }
  return { result: 'stored' };
}

export type MirrorOptions = {
  apply: boolean; limit?: number; listingId?: number; maxAttempts?: number; delayMs?: number; minFreeBytes?: number;
  fetchFile?: Fetcher; storage?: PhotoStorage | null; log?: (line: string) => void;
};
export type MirrorSummary = {
  mode: 'dry-run' | 'apply';
  totals: { photos: number; stored: number; telegramOnly: number; retryable: number; exhausted: number };
  wouldProcess: number;
  processed: number; stored: number; failed: number; reasons: Record<string, number>;
  stopped: null | 'limit' | 'disk' | 'no-storage';
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function mirrorPending(o: MirrorOptions): Promise<MirrorSummary> {
  const maxAttempts = o.maxAttempts ?? 3;
  const listing = o.listingId ?? null;
  const log = o.log ?? (() => undefined);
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
    wouldProcess: o.limit ? Math.min(o.limit, t.retryable) : t.retryable,
    processed: 0, stored: 0, failed: 0, reasons: {}, stopped: null,
  };
  if (!o.apply) return summary;                               // dry-run: ничего не пишет, в Telegram и на диск не обращается

  const storage = o.storage === undefined ? photoStorage() : o.storage;
  if (!storage) { summary.stopped = 'no-storage'; return summary; }
  if (!o.fetchFile) throw new Error('mirrorPending: не задан источник файлов');
  const minFree = o.minFreeBytes ?? 200 * 1024 * 1024;
  let after = 0;
  for (;;) {
    const batch = await q<PhotoRow>(
      `SELECT id, listing_id, tg_file_id FROM photos
        WHERE storage_key IS NULL AND tg_file_id IS NOT NULL AND mirror_attempts < $1 AND id > $2 AND ($3::bigint IS NULL OR listing_id = $3)
        ORDER BY id LIMIT 50`, [maxAttempts, after, listing]);
    if (!batch.length) break;
    for (const row of batch) {
      after = row.id;
      if (o.limit && summary.processed >= o.limit) { summary.stopped = 'limit'; return summary; }
      const free = await storage.freeBytes();
      if (free !== null && free < minFree) { summary.stopped = 'disk'; return summary; }
      const r = await mirrorPhoto(row, o.fetchFile, storage);
      summary.processed++;
      if (r.result === 'stored') summary.stored++;
      else { summary.failed++; const k = r.reason ?? 'ошибка'; summary.reasons[k] = (summary.reasons[k] ?? 0) + 1; }
      log(`photo ${row.id}: ${r.result}${r.reason ? ' (' + r.reason + ')' : ''}`);
      if (o.delayMs) await sleep(o.delayMs);
    }
  }
  return summary;
}
