import { InputFile } from 'grammy';
import sharp from 'sharp';
import { matchesStored } from './photoIntegrity.js';
import type { PhotoStorage } from './photoStorage.js';

/**
 * Фото, загруженные через сайт, лежат на диске как WebP. В Telegram их отправляем JPEG-ом: этот формат гарантированно принимается как «фото»
 * (WebP Telegram может принять как документ/стикер). Файл перед отправкой проверяется по записанным размеру и sha256 — повреждённое не отправляется.
 * Возвращает null, если файл недоступен или повреждён (вызывающий решает, что делать: повтор, пометка модератору).
 */
export async function storedPhotoForTelegram(
  storage: PhotoStorage | null, row: { storage_key: string | null; sha256: string | null; bytes: number | null },
): Promise<InputFile | null> {
  if (!storage || !row.storage_key) return null;
  try {
    const data = await storage.read(row.storage_key, 2 * 1024 * 1024);
    if (!data || !matchesStored(data, row.sha256, row.bytes)) return null;
    const jpeg = await sharp(data, { limitInputPixels: 40_000_000 }).flatten({ background: '#ffffff' }).jpeg({ quality: 88 }).toBuffer();
    return new InputFile(jpeg, 'photo.jpg');
  } catch { return null; }
}
