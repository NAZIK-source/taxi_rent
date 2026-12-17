import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { q } from '../db.js';
import type { Tx } from '../db.js';
import { sniffImage } from './imageSniff.js';

/** Аватар владельца: одна квадратная WebP-миниатюра на аккаунт, без метаданных; исходное изображение нигде не сохраняется. */
export const AVATAR_PX = 256;
export const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;           // размер входного файла (после base64), проверяется ДО декодирования
export const MAX_INPUT_PIXELS = 24_000_000;                 // ширина × высота входа, проверяется по заголовку ДО декодирования
export const MAX_SIDE = 9000;
export const MIN_SIDE = 32;
export const MAX_STORED_BYTES = 65_536;                     // совпадает с CHECK в миграции 011

sharp.cache(false);                                         // не копим декодированные изображения в памяти процесса
sharp.concurrency(1);

export class AvatarError extends Error { constructor(message: string) { super(message); } }

export type Avatar = { data: Buffer; version: string };
const versionOf = (b: Buffer) => createHash('sha256').update(b).digest('hex').slice(0, 16);

/** Проверяет настоящее содержимое (сигнатура, а не тип из запроса) и перекодирует в миниатюру: поворот по EXIF, обрезка до квадрата, sRGB, без метаданных. */
export async function makeAvatar(input: Buffer): Promise<Avatar> {
  if (input.length === 0) throw new AvatarError('Фото: файл пустой');
  if (input.length > MAX_UPLOAD_BYTES) throw new AvatarError('Фото: файл слишком большой (до 2 МБ)');
  if (!sniffImage(input)) throw new AvatarError('Фото: поддерживаются только JPEG, PNG и WebP');
  try {
    const meta = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' }).metadata();     // читает только заголовок
    const w = meta.width ?? 0, hgt = meta.height ?? 0;
    if (!w || !hgt) throw new AvatarError('Фото: не удалось прочитать изображение');
    if (w > MAX_SIDE || hgt > MAX_SIDE || w * hgt > MAX_INPUT_PIXELS) throw new AvatarError('Фото: слишком большое разрешение');
    if (w < MIN_SIDE || hgt < MIN_SIDE) throw new AvatarError('Фото: слишком маленькое (от 32×32)');
    let q = 82, out: Buffer;
    do {
      out = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error', animated: false })
        .rotate()                                                                       // ориентация по EXIF, затем метаданные отбрасываются (withMetadata не вызывается)
        .flatten({ background: '#ffffff' })                                              // прозрачность не просвечивает сквозь круг
        .resize(AVATAR_PX, AVATAR_PX, { fit: 'cover', position: 'centre' })
        .toColourspace('srgb')
        .webp({ quality: q, effort: 3 })
        .toBuffer();
      q -= 15;
    } while (out.length > MAX_STORED_BYTES && q > 20);
    if (out.length > MAX_STORED_BYTES) throw new AvatarError('Фото: не удалось сделать компактную миниатюру');
    return { data: out, version: versionOf(out) };
  } catch (e) {
    if (e instanceof AvatarError) throw e;
    throw new AvatarError('Фото: не удалось прочитать изображение. Выберите JPEG, PNG или WebP');
  }
}

/** Разбор поля avatar из JSON профиля: undefined/null — без изменений; {remove:true} — удалить; {data:"<base64>"} — заменить. */
export type AvatarChange = { kind: 'keep' } | { kind: 'remove' } | { kind: 'set'; avatar: Avatar };
export async function parseAvatarChange(raw: unknown): Promise<AvatarChange> {
  if (raw === undefined || raw === null) return { kind: 'keep' };
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new AvatarError('Фото: некорректный запрос');
  const o = raw as Record<string, unknown>;
  if (o.remove === true && o.data === undefined) return { kind: 'remove' };
  if (typeof o.data !== 'string' || o.remove !== undefined) throw new AvatarError('Фото: некорректный запрос');
  if (o.data.length > Math.ceil(MAX_UPLOAD_BYTES * 4 / 3) + 8) throw new AvatarError('Фото: файл слишком большой (до 2 МБ)');   // до декодирования base64
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(o.data)) throw new AvatarError('Фото: не удалось прочитать изображение');
  return { kind: 'set', avatar: await makeAvatar(Buffer.from(o.data, 'base64')) };
}

export async function getAvatar(userId: number): Promise<(Avatar & { contentType: string }) | null> {
  const r = (await q<{ data: Buffer; version: string; content_type: string }>('SELECT data, version, content_type FROM user_avatars WHERE user_id=$1', [userId]))[0];
  return r ? { data: r.data, version: r.version, contentType: r.content_type } : null;
}
export async function avatarVersion(userId: number): Promise<string | null> {
  return (await q<{ version: string }>('SELECT version FROM user_avatars WHERE user_id=$1', [userId]))[0]?.version ?? null;
}
export async function currentVersionTx(tx: Tx, userId: number): Promise<string | null> {
  return (await tx.query('SELECT version FROM user_avatars WHERE user_id=$1', [userId])).rows[0]?.version ?? null;
}
/** Применяет изменение в транзакции профиля; возвращает true, если что-то изменилось. */
export async function applyAvatarChange(tx: Tx, userId: number, ch: AvatarChange): Promise<boolean> {
  if (ch.kind === 'keep') return false;
  if (ch.kind === 'remove') return (await tx.query('DELETE FROM user_avatars WHERE user_id=$1', [userId])).rowCount === 1;
  if ((await currentVersionTx(tx, userId)) === ch.avatar.version) return false;
  await tx.query(
    `INSERT INTO user_avatars (user_id, data, version) VALUES ($1,$2,$3)
     ON CONFLICT (user_id) DO UPDATE SET data=EXCLUDED.data, version=EXCLUDED.version, updated_at=now()`, [userId, ch.avatar.data, ch.avatar.version]);
  return true;
}
