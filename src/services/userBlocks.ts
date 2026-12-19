import { q } from '../db.js';

/** Пользователь скрывает арендодателя (по любому его объявлению): объявления не показываются ему в каталоге, карточке и контактах. Другим пользователям и модерации это не видно. */
export class BlockError extends Error {
  constructor(public readonly code: 'not_found' | 'self', message: string) { super(message); this.name = 'BlockError'; }
}

export async function blockOwnerOfListing(blockerId: number, listingId: number): Promise<{ id: number; created: boolean }> {
  const l = (await q<{ owner_id: number }>('SELECT owner_id FROM listings WHERE id=$1', [listingId]))[0];
  if (!l) throw new BlockError('not_found', 'Объявление не найдено');
  if (Number(l.owner_id) === blockerId) throw new BlockError('self', 'Нельзя скрыть самого себя');
  const ins = (await q<{ id: number }>('INSERT INTO user_blocks (blocker_id, blocked_id) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING id', [blockerId, l.owner_id]))[0];
  if (ins) return { id: Number(ins.id), created: true };
  return { id: Number((await q<{ id: number }>('SELECT id FROM user_blocks WHERE blocker_id=$1 AND blocked_id=$2', [blockerId, l.owner_id]))[0].id), created: false };
}

/** Снять блокировку по номеру записи; чужую запись снять нельзя. */
export async function unblockOwner(blockerId: number, blockId: number): Promise<boolean> {
  return (await q('DELETE FROM user_blocks WHERE id=$1 AND blocker_id=$2 RETURNING 1', [blockId, blockerId])).length > 0;
}

/** Список скрытых: имя — публичное (название автопарка или имя), идентификатор пользователя наружу не отдаётся. */
export async function listBlockedOwners(blockerId: number) {
  return q<{ id: number; name: string | null; created_at: string }>(
    `SELECT b.id, COALESCE(u.fleet_name, NULLIF(split_part(u.name, ' ', 1), '')) AS name, b.created_at
     FROM user_blocks b JOIN users u ON u.id=b.blocked_id WHERE b.blocker_id=$1 ORDER BY b.created_at DESC, b.id DESC`, [blockerId]);
}

export async function isOwnerHidden(viewerId: number | null | undefined, ownerId: number): Promise<boolean> {
  if (!viewerId) return false;
  return (await q('SELECT 1 FROM user_blocks WHERE blocker_id=$1 AND blocked_id=$2', [viewerId, ownerId])).length > 0;
}
