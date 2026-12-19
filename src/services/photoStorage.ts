import { constants as FS, promises as fsp } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve, sep } from 'node:path';
import { config } from '../config.js';

/** Ключ файла строит ТОЛЬКО сервер из чисел и хэша: пользовательских имён и путей нет. Любой другой ключ отвергается. */
export const KEY_RE = /^ph\/([0-9]{1,12})\/([0-9]{1,12})-([0-9a-f]{8})-(full|thumb)\.webp$/;
/** Временные файлы загрузки через сайт (photo_staging): st/<userId>/<stagingId>-<sha8>-full|thumb.webp. При создании объявления копируются в ph/… */
export const STAGE_KEY_RE = /^st\/([0-9]{1,12})\/([0-9]{1,12})-([0-9a-f]{8})-(full|thumb)\.webp$/;
export type Variant = 'full' | 'thumb';

export function stagingKey(userId: number, stagingId: number, sha256: string, variant: Variant): string {
  if (!Number.isSafeInteger(userId) || userId < 0 || !Number.isSafeInteger(stagingId) || stagingId < 0 || !/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error('stagingKey: некорректные параметры');
  }
  return `st/${userId}/${stagingId}-${sha256.slice(0, 8)}-${variant}.webp`;
}

export function photoKey(listingId: number, photoId: number, sha256: string, variant: Variant): string {
  if (!Number.isSafeInteger(listingId) || listingId < 0 || !Number.isSafeInteger(photoId) || photoId < 0 || !/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error('photoKey: некорректные параметры');
  }
  return `ph/${listingId}/${photoId}-${sha256.slice(0, 8)}-${variant}.webp`;
}

export class StorageError extends Error {
  constructor(public readonly code: 'key' | 'root' | 'too_large' | 'io', message?: string) { super(message ?? code); this.name = 'StorageError'; }
}

/** Интерфейс драйвера: позже появится S3/R2-драйвер с теми же методами. */
export interface PhotoStorage {
  put(key: string, data: Buffer): Promise<void>;
  /** null — файла нет (или это не обычный файл). Ошибка ввода-вывода — исключение. */
  read(key: string, maxBytes: number): Promise<Buffer | null>;
  delete(key: string): Promise<boolean>;
  exists(key: string): Promise<boolean>;
  /** Свободное место на томе, байт (null — драйвер не знает). */
  freeBytes(): Promise<number | null>;
  /** true, пока идёт резервное копирование (метка .backup-in-progress в корне, не старше 3 часов): окончательные файлы в это время не удаляются. */
  backupInProgress(): Promise<boolean>;
}

export class LocalPhotoStorage implements PhotoStorage {
  readonly root: string;
  constructor(root: string) {
    if (!root.startsWith('/') || root.includes('\0')) throw new StorageError('root', 'корень хранилища должен быть абсолютным путём');
    this.root = resolve(root);
  }

  private path(key: string): string {
    if (!KEY_RE.test(key) && !STAGE_KEY_RE.test(key)) throw new StorageError('key');
    const p = resolve(join(this.root, ...key.split('/')));
    if (!p.startsWith(this.root + sep)) throw new StorageError('key');   // второй рубеж: путь не выходит за корень
    return p;
  }

  /** Запись атомарна: временный файл → fsync → rename. Читатель видит либо прежний файл, либо целый новый, но не обрезок. */
  async put(key: string, data: Buffer): Promise<void> {
    const file = this.path(key);
    try {
      if (!(await fsp.stat(this.root)).isDirectory()) throw new StorageError('root');
    } catch (e) { throw e instanceof StorageError ? e : new StorageError('root', 'каталог хранилища недоступен'); }
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      await fsp.mkdir(dirname(file), { recursive: true, mode: 0o750 });
      const fh = await fsp.open(tmp, 'wx', 0o640);
      try { await fh.writeFile(data); await fh.sync(); } finally { await fh.close(); }
      await fsp.rename(tmp, file);
    } catch (e) {
      await fsp.unlink(tmp).catch(() => undefined);
      throw e instanceof StorageError ? e : new StorageError('io', `запись: ${(e as NodeJS.ErrnoException).code ?? 'ошибка'}`);
    }
  }

  async read(key: string, maxBytes: number): Promise<Buffer | null> {
    const file = this.path(key);
    let fh;
    try {
      fh = await fsp.open(file, FS.O_RDONLY | FS.O_NOFOLLOW);       // символическую ссылку вместо файла не открываем
    } catch (e) {
      const c = (e as NodeJS.ErrnoException).code;
      if (c === 'ENOENT' || c === 'ELOOP' || c === 'ENOTDIR') return null;
      throw new StorageError('io', `чтение: ${c ?? 'ошибка'}`);
    }
    try {
      const st = await fh.stat();
      if (!st.isFile()) return null;
      if (st.size > maxBytes) throw new StorageError('too_large');
      return await fh.readFile();
    } finally { await fh.close(); }
  }

  async backupInProgress(): Promise<boolean> {
    try { const st = await fsp.stat(resolve(this.root, '.backup-in-progress')); return Date.now() - st.mtimeMs < 3 * 3600_000; } catch { return false; }   // метка устаревшая (оборванный бэкап) — не блокирует удаление вечно
  }

  async delete(key: string): Promise<boolean> {
    try { await fsp.unlink(this.path(key)); return true; }
    catch (e) {
      if (e instanceof StorageError) throw e;
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw new StorageError('io', `удаление: ${(e as NodeJS.ErrnoException).code ?? 'ошибка'}`);
    }
  }

  async exists(key: string): Promise<boolean> {
    try { return (await fsp.lstat(this.path(key))).isFile(); }
    catch (e) { if (e instanceof StorageError) throw e; return false; }
  }

  async freeBytes(): Promise<number | null> {
    try { const s = await fsp.statfs(this.root); return Number(s.bavail) * Number(s.bsize); } catch { return null; }
  }
}

let cached: { dir: string; storage: PhotoStorage } | null = null;
/** Хранилище из PHOTO_STORAGE_DIR; null — выключено (поведение как до этапа A). */
export function photoStorage(): PhotoStorage | null {
  const dir = config.photoStorageDir;
  if (!dir) return null;
  if (!cached || cached.dir !== dir) {
    try { cached = { dir, storage: new LocalPhotoStorage(dir) }; } catch { return null; }
  }
  return cached.storage;
}
