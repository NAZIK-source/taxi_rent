import { q, withTx } from '../db.js';
import { photoLimit } from './photoLimit.js';

type Album = { seen: string[]; msg: number | null };
export type AlbumInfo = { first: boolean; ok: number; no: number; msg: number | null };
export type DraftPhotoResult =
  | { kind: 'nostate' }
  | { kind: 'late' }                               // предпросмотр уже сформирован — фото в объявление не попадёт
  | { kind: 'dup'; count: number }
  | { kind: 'added' | 'full'; count: number; limit: number; album: AlbumInfo | null };

const MAX_ALBUMS_KEPT = 5;

/** Чистая логика выбора фото (без БД) — проверяется на всех перестановках порядка обработки. */
export type PhotoSet = { photos: string[]; msgs: number[]; mgs: (string | null)[] };
export function placePhoto(s: PhotoSet, fileId: string, msgId: number, mg: string | null, limit: number): { added: boolean } {
  const insert = () => {
    let at = s.photos.length;
    while (at > 0 && s.msgs[at - 1] > msgId) at--;                    // порядок по message_id
    s.photos.splice(at, 0, fileId); s.msgs.splice(at, 0, msgId); s.mgs.splice(at, 0, mg);
  };
  if (!mg) {
    if (s.photos.length >= limit) return { added: false };            // одиночное фото ничего не вытесняет
    insert(); return { added: true };
  }
  insert();
  // Альбом: если мест не хватает, остаётся первые по message_id фото ЭТОГО альбома; чужие (ранее принятые) фото не вытесняются.
  if (s.photos.length > limit) {
    let worst = -1;
    for (let i = 0; i < s.photos.length; i++) if (s.mgs[i] === mg && (worst < 0 || s.msgs[i] > s.msgs[worst])) worst = i;
    const removedMsg = s.msgs[worst], removedId = s.photos[worst];
    s.photos.splice(worst, 1); s.msgs.splice(worst, 1); s.mgs.splice(worst, 1);
    return { added: !(removedMsg === msgId && removedId === fileId) };
  }
  return { added: true };
}

/**
 * Добавление фото в черновик (bot_state) одним атомарным шагом: строка состояния блокируется FOR UPDATE,
 * параллельные апдейты не могут превысить лимит или потерять фото; результат не зависит от порядка обработки альбома.
 */
export async function addDraftPhoto(tgId: number, fileId: string, msgId: number, mediaGroupId?: string): Promise<DraftPhotoResult> {
  return withTx(async (tx) => {
    const row = (await tx.query(`SELECT step, data FROM bot_state WHERE tg_id=$1 FOR UPDATE`, [tgId])).rows[0];
    if (!row) return { kind: 'nostate' } as const;
    if (row.step === 'preview') return { kind: 'late' } as const;
    if (row.step !== 'photos') return { kind: 'nostate' } as const;
    const d = row.data as Record<string, any>;
    const s: PhotoSet = { photos: d.photos ?? [], msgs: d.photoMsgs ?? (d.photos ?? []).map(() => 0), mgs: d.photoMgs ?? (d.photos ?? []).map(() => null) };
    const limit = photoLimit();
    const albums: Record<string, Album> = d.albums ?? {};
    delete d.album;                                                    // формат прежней версии
    if (s.photos.includes(fileId)) return { kind: 'dup', count: s.photos.length } as const;   // повторная доставка
    let first = false;
    let a: Album | null = null;
    if (mediaGroupId) {
      a = albums[mediaGroupId] ?? null;
      if (!a) { a = albums[mediaGroupId] = { seen: [], msg: null }; first = true; }
      if (a.seen.includes(fileId)) return { kind: 'dup', count: s.photos.length } as const;
      a.seen.push(fileId);
      const keys = Object.keys(albums);
      for (const k of keys.slice(0, Math.max(0, keys.length - MAX_ALBUMS_KEPT))) delete albums[k];
    }
    const { added } = placePhoto(s, fileId, msgId, mediaGroupId ?? null, limit);
    d.photos = s.photos; d.photoMsgs = s.msgs; d.photoMgs = s.mgs; d.albums = albums;
    await tx.query(`UPDATE bot_state SET data=$2, updated_at=now() WHERE tg_id=$1`, [tgId, d]);
    const ok = a ? s.mgs.filter((m) => m === mediaGroupId).length : 0;
    return { kind: added ? 'added' : 'full', count: s.photos.length, limit,
      album: a ? { first, ok, no: a.seen.length - ok, msg: a.msg } : null } as const;
  });
}

/** Запомнить id служебного сообщения альбома и вернуть актуальные счётчики (чтобы не потерять обновления, пришедшие раньше). */
export async function setAlbumMessage(tgId: number, mediaGroupId: string, msg: number) {
  return withTx(async (tx) => {
    const row = (await tx.query(`SELECT data FROM bot_state WHERE tg_id=$1 AND step IN ('photos','preview') FOR UPDATE`, [tgId])).rows[0];
    const d = row?.data as Record<string, any> | undefined;
    const a = d?.albums?.[mediaGroupId];
    if (!a) return null;
    a.msg = msg;
    await tx.query(`UPDATE bot_state SET data=$2 WHERE tg_id=$1`, [tgId, d]);
    return counters(d!, mediaGroupId);
  });
}

function counters(d: Record<string, any>, mg: string) {
  const a = d.albums?.[mg];
  if (!a) return null;
  const ok = (d.photoMgs ?? []).filter((m: string | null) => m === mg).length;
  return { count: (d.photos ?? []).length as number, ok, no: a.seen.length - ok, msg: a.msg as number | null };
}

export async function albumCounters(tgId: number, mediaGroupId: string) {
  const d = (await q<{ data: any }>(`SELECT data FROM bot_state WHERE tg_id=$1 AND step IN ('photos','preview')`, [tgId]))[0]?.data;
  return d ? counters(d, mediaGroupId) : null;
}

/**
 * Согласованный переход photos → preview: под блокировкой строки состояния берутся актуальные данные
 * (никакое фото не теряется), лишние (>лимита) фото старого черновика отсекаются, шаг меняется на preview.
 * Повторное «Готово» и поздний апдейт видят уже preview и ничего не делают. Сетевых вызовов внутри транзакции нет.
 */
export async function finishPhotos(tgId: number): Promise<{ data: Record<string, any>; trimmedTo: number | null } | null> {
  return withTx(async (tx) => {
    const row = (await tx.query(`SELECT step, data FROM bot_state WHERE tg_id=$1 FOR UPDATE`, [tgId])).rows[0];
    if (!row || row.step !== 'photos') return null;
    const d = row.data as Record<string, any>;
    const limit = photoLimit();
    let trimmedTo: number | null = null;
    if ((d.photos ?? []).length > limit) {
      d.photos = d.photos.slice(0, limit); d.photoMsgs = (d.photoMsgs ?? []).slice(0, limit); d.photoMgs = (d.photoMgs ?? []).slice(0, limit);
      trimmedTo = limit;
    }
    await tx.query(`UPDATE bot_state SET step='preview', data=$2, updated_at=now() WHERE tg_id=$1`, [tgId, d]);
    return { data: d, trimmedTo };
  });
}
