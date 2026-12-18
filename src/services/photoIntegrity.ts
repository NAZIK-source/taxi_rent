import { createHash } from 'node:crypto';
import { sniffImage } from './imageSniff.js';
import type { PhotoStorage } from './photoStorage.js';

/** Метаданные перенесённого фото в БД: по ним проверяется, что файл на диске — именно тот, что записан при переносе. */
export type StoredMeta = {
  storage_key?: string | null; thumb_key?: string | null;
  sha256?: string | null; bytes?: number | null; thumb_sha256?: string | null; thumb_bytes?: number | null;
};

/** Файл цел: известен ожидаемый размер и sha256, они совпали, и это WebP. Нет метаданных (старая/откатанная запись) = не цел. */
export function matchesStored(data: Buffer, sha: string | null | undefined, bytes: number | null | undefined): boolean {
  if (!sha || !/^[0-9a-f]{64}$/.test(sha) || !Number.isInteger(bytes) || (bytes as number) < 1) return false;
  if (data.length !== bytes) return false;
  if (sniffImage(data) !== 'image/webp') return false;
  return createHash('sha256').update(data).digest('hex') === sha;
}

export type StoredState = 'ok' | 'missing' | 'corrupt';
const MAX_READ = 2 * 1024 * 1024;

/** Проверка обоих файлов (полного и миниатюры) строки. Ошибка ввода-вывода считается повреждением, но не падением. */
export async function inspectStored(storage: PhotoStorage, row: StoredMeta): Promise<{ state: StoredState; detail?: string }> {
  const one = async (key: string | null | undefined, sha: string | null | undefined, bytes: number | null | undefined, name: string) => {
    if (!key) return { state: 'corrupt' as const, detail: `${name}: нет ключа` };
    let data: Buffer | null;
    try { data = await storage.read(key, MAX_READ); } catch { return { state: 'corrupt' as const, detail: `${name}: ошибка чтения` }; }
    if (!data) return { state: 'missing' as const, detail: `${name}: файла нет` };
    if (!matchesStored(data, sha, bytes)) return { state: 'corrupt' as const, detail: `${name}: не совпал хэш/размер` };
    return { state: 'ok' as const };
  };
  const f = await one(row.storage_key, row.sha256, row.bytes, 'full');
  if (f.state !== 'ok') return f;
  return one(row.thumb_key, row.thumb_sha256, row.thumb_bytes, 'thumb');
}
