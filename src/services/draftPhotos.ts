import { withTx } from '../db.js';
import { photoLimit } from './photoLimit.js';

export type DraftPhotoResult =
  | { kind: 'nostate' }
  | { kind: 'dup'; count: number }
  | { kind: 'added' | 'full'; count: number; limit: number; album: null | { first: boolean; ok: number; no: number; msg: number | null } };

/**
 * Добавление фото в черновик (bot_state) одним атомарным шагом: строка состояния блокируется FOR UPDATE,
 * поэтому параллельные запросы (webhook обрабатывает апдейты одновременно) не могут превысить лимит или потерять фото.
 * Порядок — по message_id (альбом приходит отдельными сообщениями). Уже принятые фото никогда не удаляются.
 */
export async function addDraftPhoto(tgId: number, fileId: string, msgId: number, mediaGroupId?: string): Promise<DraftPhotoResult> {
  return withTx(async (tx) => {
    const row = (await tx.query(`SELECT step, data FROM bot_state WHERE tg_id=$1 FOR UPDATE`, [tgId])).rows[0];
    if (!row || row.step !== 'photos') return { kind: 'nostate' } as const;
    const d = row.data as Record<string, any>;
    const photos: string[] = d.photos ?? [];
    const msgs: number[] = d.photoMsgs ?? photos.map(() => 0);
    const limit = photoLimit();
    if (photos.includes(fileId)) return { kind: 'dup', count: photos.length } as const;
    let album: { mg: string; ok: number; no: number; msg: number | null } | null = d.album ?? null;
    let first = false;
    if (mediaGroupId) {
      if (!album || album.mg !== mediaGroupId) { album = { mg: mediaGroupId, ok: 0, no: 0, msg: null }; first = true; }
    } else album = null;
    let kind: 'added' | 'full';
    if (photos.length >= limit) { kind = 'full'; if (album) album.no++; }
    else {
      let at = msgs.length;
      while (at > 0 && msgs[at - 1] > msgId) at--;      // порядок по message_id
      photos.splice(at, 0, fileId); msgs.splice(at, 0, msgId);
      kind = 'added'; if (album) album.ok++;
    }
    d.photos = photos; d.photoMsgs = msgs; d.album = album ?? undefined;
    await tx.query(`UPDATE bot_state SET data=$2, updated_at=now() WHERE tg_id=$1`, [tgId, d]);
    return { kind, count: photos.length, limit, album: album ? { first, ok: album.ok, no: album.no, msg: album.msg } : null } as const;
  });
}

/** Запомнить id служебного сообщения альбома и вернуть актуальные счётчики (чтобы не потерять обновления, пришедшие раньше). */
export async function setAlbumMessage(tgId: number, mediaGroupId: string, msg: number) {
  return withTx(async (tx) => {
    const row = (await tx.query(`SELECT data FROM bot_state WHERE tg_id=$1 AND step='photos' FOR UPDATE`, [tgId])).rows[0];
    const d = row?.data as Record<string, any> | undefined;
    if (!d?.album || d.album.mg !== mediaGroupId) return null;
    d.album.msg = msg;
    await tx.query(`UPDATE bot_state SET data=$2 WHERE tg_id=$1`, [tgId, d]);
    return { count: (d.photos ?? []).length as number, ok: d.album.ok as number, no: d.album.no as number };
  });
}

export async function albumCounters(tgId: number, mediaGroupId: string) {
  const { q } = await import('../db.js');
  const d = (await q<{ data: any }>(`SELECT data FROM bot_state WHERE tg_id=$1 AND step='photos'`, [tgId]))[0]?.data;
  if (!d?.album || d.album.mg !== mediaGroupId) return null;
  return { count: (d.photos ?? []).length as number, ok: d.album.ok as number, no: d.album.no as number, msg: d.album.msg as number | null };
}
