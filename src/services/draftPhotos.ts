import { q, withTx } from '../db.js';
import { photoLimit } from './photoLimit.js';

type Album = { seen: string[]; msg: number | null; rev?: number; sending?: number | null; fb?: number; shown?: number };
export type AlbumInfo = { first: boolean; ok: number; no: number; msg: number | null };
export type DraftPhotoResult =
  | { kind: 'nostate' }
  | { kind: 'late' }                               // предпросмотр уже сформирован — фото в объявление не попадёт
  | { kind: 'dup'; count: number }
  | { kind: 'added' | 'full'; count: number; limit: number; album: AlbumInfo | null; draftId: string | null; firstPhoto: boolean; promptMsg: number | null };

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
      a.rev = (a.rev ?? 0) + 1;                                       // версия счётчиков: по ней проверяется актуальность отображения
      const keys = Object.keys(albums);
      for (const k of keys.slice(0, Math.max(0, keys.length - MAX_ALBUMS_KEPT))) delete albums[k];
    }
    const wasEmpty = s.photos.length === 0;
    const { added } = placePhoto(s, fileId, msgId, mediaGroupId ?? null, limit);
    d.photos = s.photos; d.photoMsgs = s.msgs; d.photoMgs = s.mgs; d.albums = albums;
    await tx.query(`UPDATE bot_state SET data=$2, updated_at=now() WHERE tg_id=$1`, [tgId, d]);
    const ok = a ? s.mgs.filter((m) => m === mediaGroupId).length : 0;
    return { kind: added ? 'added' : 'full', count: s.photos.length, limit,
      album: a ? { first, ok, no: a.seen.length - ok, msg: a.msg } : null,
      draftId: (d.draftId as string) ?? null, firstPhoto: wasEmpty && s.photos.length > 0, promptMsg: (d.photoPrompt as number) ?? null } as const;
  });
}

const SEND_LEASE_MS = 15_000;

/** Право отправить (одно) служебное сообщение альбома: только пока черновик на шаге «фото» и сообщения ещё нет. */
export async function claimAlbumSend(tgId: number, mediaGroupId: string, draftId: string | null): Promise<boolean> {
  return withTx(async (tx) => {
    const row = (await tx.query(`SELECT step, data FROM bot_state WHERE tg_id=$1 FOR UPDATE`, [tgId])).rows[0];
    const d = row?.data as Record<string, any> | undefined;
    const a = d?.albums?.[mediaGroupId] as Album | undefined;
    if (!row || row.step !== 'photos' || !a || (d!.draftId ?? null) !== draftId || a.msg) return false;
    if (a.sending && Date.now() - a.sending < SEND_LEASE_MS) return false;
    a.sending = Date.now();
    await tx.query(`UPDATE bot_state SET data=$2 WHERE tg_id=$1`, [tgId, d]);
    return true;
  });
}

export async function releaseAlbumSend(tgId: number, mediaGroupId: string) {
  await q(`UPDATE bot_state SET data=jsonb_set(data, ARRAY['albums',$2::text,'sending'], 'null'::jsonb) WHERE tg_id=$1 AND data->'albums'->$2::text IS NOT NULL`, [tgId, mediaGroupId]);
}

/** Запомнить id служебного сообщения альбома. */
export async function setAlbumMessage(tgId: number, mediaGroupId: string, msg: number, shownRev = 0) {
  return withTx(async (tx) => {
    const row = (await tx.query(`SELECT data FROM bot_state WHERE tg_id=$1 AND step IN ('photos','preview') FOR UPDATE`, [tgId])).rows[0];
    const d = row?.data as Record<string, any> | undefined;
    const a = d?.albums?.[mediaGroupId] as Album | undefined;
    if (!a) return null;
    a.msg = msg; a.sending = null; a.shown = Math.max(a.shown ?? 0, shownRev);
    await tx.query(`UPDATE bot_state SET data=$2 WHERE tg_id=$1`, [tgId, d]);
    return counters(d!, mediaGroupId);
  });
}

/** Запомнить, какая версия счётчиков уже показана пользователю (не откатывается назад). */
export async function markAlbumShown(tgId: number, mediaGroupId: string, rev: number) {
  await q(`UPDATE bot_state SET data=jsonb_set(data, ARRAY['albums',$2::text,'shown'], to_jsonb(GREATEST(COALESCE((data->'albums'->$2::text->>'shown')::int,0), $3::int)))
           WHERE tg_id=$1 AND data->'albums'->$2::text IS NOT NULL`, [tgId, mediaGroupId, rev]);
}

const MAX_FALLBACKS = 3;
/** Запасная отправка итога альбома, если сообщение нельзя изменить: только для ещё не показанной версии и не более MAX_FALLBACKS раз (без спама). */
export async function claimAlbumFallback(tgId: number, mediaGroupId: string, rev: number): Promise<boolean> {
  return withTx(async (tx) => {
    const row = (await tx.query(`SELECT step, data FROM bot_state WHERE tg_id=$1 FOR UPDATE`, [tgId])).rows[0];
    const a = row?.data?.albums?.[mediaGroupId] as Album | undefined;
    if (!row || row.step !== 'photos' || !a || (a.fb ?? 0) >= MAX_FALLBACKS || (a.shown ?? 0) >= rev) return false;
    a.fb = (a.fb ?? 0) + 1; a.shown = rev;
    await tx.query(`UPDATE bot_state SET data=$2 WHERE tg_id=$1`, [tgId, row.data]);
    return true;
  });
}

function counters(d: Record<string, any>, mg: string, step?: string) {
  const a = d.albums?.[mg] as Album | undefined;
  if (!a) return null;
  const ok = (d.photoMgs ?? []).filter((m: string | null) => m === mg).length;
  return { count: (d.photos ?? []).length as number, ok, no: a.seen.length - ok, msg: a.msg as number | null, rev: a.rev ?? 0, shown: a.shown ?? 0, draftId: (d.draftId ?? null) as string | null, step: step ?? '' };
}

/** Актуальные счётчики альбома ИЗ БД (источник истины для текста сообщения). */
export async function albumCounters(tgId: number, mediaGroupId: string) {
  const r = (await q<{ step: string; data: any }>(`SELECT step, data FROM bot_state WHERE tg_id=$1 AND step IN ('photos','preview')`, [tgId]))[0];
  return r ? counters(r.data, mediaGroupId, r.step) : null;
}

/**
 * Согласованный переход photos → preview: под блокировкой строки состояния берутся актуальные данные
 * (никакое фото не теряется), лишние (>лимита) фото старого черновика отсекаются, шаг меняется на preview.
 * Повторное «Готово» и поздний апдейт видят уже preview и ничего не делают. Сетевых вызовов внутри транзакции нет.
 */
export async function finishPhotos(tgId: number, draftId?: string): Promise<{ data: Record<string, any>; trimmedTo: number | null } | null> {
  return withTx(async (tx) => {
    const row = (await tx.query(`SELECT step, data FROM bot_state WHERE tg_id=$1 FOR UPDATE`, [tgId])).rows[0];
    if (!row || row.step !== 'photos') return null;
    if (draftId !== undefined && row.data.draftId !== draftId) return null;     // кнопка от другого черновика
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
