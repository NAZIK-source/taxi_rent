import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { sniffImage } from './imageSniff.js';

/** Обработка фото объявления: настоящий формат по сигнатуре → перекод в WebP без метаданных (EXIF/GPS/ICC) → «полный» вариант и миниатюра.
 *  Исходное изображение не сохраняется. Одновременно обрабатывается ровно одно фото (контейнер app ограничен 320 МБ). */
export const PHOTO_MAX_INPUT_BYTES = 10 * 1024 * 1024;     // как лимит скачивания из Telegram
export const PHOTO_MAX_PIXELS = 24_000_000;                 // ширина × высота, проверяется по заголовку ДО декодирования
export const PHOTO_MAX_SIDE = 12_000;
export const PHOTO_MIN_SIDE = 32;
export const FULL_PX = 1600;
export const THUMB_PX = 480;
export const MAX_FULL_BYTES = 1_000_000;
export const MAX_THUMB_BYTES = 150_000;
export const MAX_CONCURRENT = 1;
export const MAX_QUEUE = 8;

sharp.cache(false);                                         // не копим декодированные изображения в памяти
sharp.concurrency(1);

export type PhotoErrorCode = 'empty' | 'too_large' | 'format' | 'pixels' | 'small' | 'corrupt' | 'output' | 'busy';
export class PhotoError extends Error {
  constructor(public readonly code: PhotoErrorCode, message?: string) { super(message ?? code); this.name = 'PhotoError'; }
}

// ---- Очередь: не более MAX_CONCURRENT обработок одновременно, остальные ждут (до MAX_QUEUE), дальше — отказ ----
let active = 0;
const waiters: Array<() => void> = [];
export function photoQueueState() { return { active, waiting: waiters.length }; }
export async function withPhotoSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (active >= MAX_CONCURRENT) {
    if (waiters.length >= MAX_QUEUE) throw new PhotoError('busy', 'очередь обработки переполнена');
    await new Promise<void>((res) => waiters.push(res));       // слот передаётся напрямую: active не уменьшается и не гоняется
  } else active++;
  try { return await fn(); }
  finally {
    const next = waiters.shift();
    if (next) next(); else active--;
  }
}

export type Rendition = { data: Buffer; width: number; height: number };
export type ProcessedPhoto = { full: Rendition; thumb: Rendition; sha256: string; contentType: 'image/webp' };

async function encode(input: Buffer, px: number, quality: number, limitPixels: boolean): Promise<Rendition> {
  const { data, info } = await sharp(input, { limitInputPixels: limitPixels ? PHOTO_MAX_PIXELS : false, failOn: 'error', animated: false })
    .rotate()                                               // ориентация по EXIF; сами метаданные в вывод не попадают (withMetadata не вызывается)
    .flatten({ background: '#ffffff' })                      // прозрачность → белый фон
    .resize(px, px, { fit: 'inside', withoutEnlargement: true })
    .toColourspace('srgb')
    .webp({ quality, effort: 4 })
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

export function processPhoto(input: Buffer): Promise<ProcessedPhoto> {
  return withPhotoSlot(async () => {
    if (input.length === 0) throw new PhotoError('empty');
    if (input.length > PHOTO_MAX_INPUT_BYTES) throw new PhotoError('too_large');
    if (!sniffImage(input)) throw new PhotoError('format');
    let w = 0, h = 0;
    try {
      const meta = await sharp(input, { limitInputPixels: PHOTO_MAX_PIXELS, failOn: 'error' }).metadata();   // только заголовок
      w = meta.width ?? 0; h = meta.height ?? 0;
    } catch (e) { throw new PhotoError(/pixel limit/i.test(String((e as Error)?.message)) ? 'pixels' : 'corrupt'); }
    if (!w || !h) throw new PhotoError('corrupt');
    if (w > PHOTO_MAX_SIDE || h > PHOTO_MAX_SIDE || w * h > PHOTO_MAX_PIXELS) throw new PhotoError('pixels');
    if (w < PHOTO_MIN_SIDE || h < PHOTO_MIN_SIDE) throw new PhotoError('small');
    try {
      let full: Rendition | null = null;
      for (const quality of [80, 65, 50]) {
        full = await encode(input, FULL_PX, quality, true);
        if (full.data.length <= MAX_FULL_BYTES) break;
      }
      if (!full || full.data.length > MAX_FULL_BYTES) throw new PhotoError('output', 'не удалось уложиться в размер');
      let thumb = await encode(full.data, THUMB_PX, 70, false);       // миниатюра из уже уменьшенной копии: второй полный декод не нужен
      if (thumb.data.length > MAX_THUMB_BYTES) thumb = await encode(full.data, THUMB_PX, 50, false);
      if (thumb.data.length > MAX_THUMB_BYTES) throw new PhotoError('output', 'миниатюра слишком большая');
      if (sniffImage(full.data) !== 'image/webp' || sniffImage(thumb.data) !== 'image/webp') throw new PhotoError('output');
      return { full, thumb, sha256: createHash('sha256').update(full.data).digest('hex'), contentType: 'image/webp' as const };
    } catch (e) {
      if (e instanceof PhotoError) throw e;
      throw new PhotoError('corrupt');
    }
  });
}
