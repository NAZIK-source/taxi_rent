import './env.js';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { pool, q } from '../src/db.js';
import { buildServer } from '../src/api/server.js';
import { createCarListing, upsertTelegramUser } from '../src/services/listings.js';
import { approveListing } from '../src/services/moderation.js';
import { LocalPhotoStorage, KEY_RE, photoKey, photoStorage, StorageError, type PhotoStorage } from '../src/services/photoStorage.js';
import { MAX_QUEUE, MAX_FULL_BYTES, PhotoError, photoQueueState, processPhoto, withPhotoSlot, PHOTO_MAX_PIXELS } from '../src/services/photoProcess.js';
import { FetchError, MIRROR_LOCK_KEY, isDefiniteDbFailure, mirrorPending, mirrorPhoto, telegramFetcher, type Fetcher } from '../src/services/photoMirror.js';
import { parseMigrateArgs, UsageError } from '../src/services/photoMigrateArgs.js';
import { migrate } from '../src/migrate.js';
import { car, makeAdmin, resetDb } from './helpers.js';

const root = mkdtempSync(join(tmpdir(), 'photo-storage-'));
process.env.PHOTO_STORAGE_DIR = root;
const SHA = 'a'.repeat(64);
const files = (dir = root): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
const clean = () => { for (const e of readdirSync(root)) rmSync(join(root, e), { recursive: true, force: true }); };
const solid = (w: number, h: number) => sharp({ create: { width: w, height: h, channels: 3, background: { r: 200, g: 40, b: 40 } } });
const jpeg = (w = 300, h = 200) => solid(w, h).jpeg().toBuffer();

const realFetch = globalThis.fetch;
let botCalls = 0;
const fakeBot: any = { api: { getFile: async () => { botCalls++; return { file_path: 'photos/p.jpg' }; } } };
let app: ReturnType<typeof buildServer>, admin: any, activeId: number, pendingId: number;

const stubFetch: any = async () => new Response(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), { headers: { 'content-length': '4' } });
before(async () => {
  globalThis.fetch = stubFetch;
  await resetDb();
  app = buildServer(fakeBot);
  admin = await makeAdmin();
  const owner = await upsertTelegramUser({ id: 940001, username: 'ph' });
  activeId = await createCarListing(owner.id, car({ contactPhone: '+77010000002' }));
  await approveListing(activeId, admin.user.id);
  pendingId = await createCarListing(owner.id, car({ model: 'pend' }));
});
after(async () => { globalThis.fetch = realFetch; await app.close(); await pool.end(); rmSync(root, { recursive: true, force: true }); });

const addPhoto = async (listing: number, tg: string | null, pos = 0) =>
  (await q<{ id: number }>('INSERT INTO photos (listing_id, tg_file_id, position) VALUES ($1,$2,$3) RETURNING id', [listing, tg, pos]))[0].id;
const fetcherOf = (m: Record<string, Buffer | Error>, calls: string[] = []): Fetcher => async (id) => {
  calls.push(id); const v = m[id];
  if (!v) throw new FetchError('нет файла'); if (v instanceof Error) throw v; return v;
};

// ───────────── драйвер ─────────────
test('драйвер: put/read/exists/delete, права, без временных файлов', async () => {
  clean();
  const st = new LocalPhotoStorage(root);
  const key = photoKey(5, 7, SHA, 'full');
  assert.equal(key, 'ph/5/7-aaaaaaaa-full.webp');
  assert.ok(KEY_RE.test(key));
  assert.equal(await st.read(key, 1000), null, 'нет файла → null');
  await st.put(key, Buffer.from('abc'));
  assert.equal((await st.read(key, 1000))!.toString(), 'abc');
  assert.equal(await st.exists(key), true);
  assert.deepEqual(files().filter((f) => f.endsWith('.tmp')), [], 'временные файлы не остаются');
  assert.equal(statSync(files()[0]).mode & 0o777, 0o640);
  await st.put(key, Buffer.from('xyz'));                                        // перезапись атомарна
  assert.equal((await st.read(key, 1000))!.toString(), 'xyz');
  await assert.rejects(st.read(key, 2), (e: any) => e instanceof StorageError && e.code === 'too_large');
  assert.equal(await st.delete(key), true);
  assert.equal(await st.delete(key), false);
  assert.ok((await st.freeBytes())! > 0);
});

test('драйвер: небезопасные ключи и корень отвергаются, ссылка вместо файла не читается', async () => {
  clean();
  const st = new LocalPhotoStorage(root);
  for (const bad of ['../x.webp', 'ph/1/../../etc/passwd', '/etc/passwd', 'ph/1/2-aaaaaaaa-full.png', 'ph/1/2-AAAAAAAA-full.webp', 'ph/1/2-aaaaaaaa-full.webp/../x', 'ph/1/2-aaaaaaaa-orig.webp', 'ph/a/2-aaaaaaaa-full.webp', '', 'ph/1/2-aaaaaaaa-full.webp\0']) {
    await assert.rejects(st.put(bad, Buffer.from('x')), (e: any) => e instanceof StorageError && e.code === 'key', `put ${JSON.stringify(bad)}`);
    await assert.rejects(st.read(bad, 10), (e: any) => e instanceof StorageError, `read ${JSON.stringify(bad)}`);
  }
  assert.deepEqual(files(), [], 'ничего не записано');
  assert.throws(() => new LocalPhotoStorage('relative/dir'), StorageError);
  await assert.rejects(new LocalPhotoStorage(join(root, 'нет-такого')).put(photoKey(1, 1, SHA, 'full'), Buffer.from('x')), (e: any) => e.code === 'root', 'каталог тома не создаётся молча');
  // symlink на секретный файл подставлен вместо файла фото — не читается
  const secret = join(root, 'secret.txt'); writeFileSync(secret, 'SECRET');
  mkdirSync(join(root, 'ph/1'), { recursive: true });
  symlinkSync(secret, join(root, 'ph/1/2-aaaaaaaa-full.webp'));
  assert.equal(await st.read('ph/1/2-aaaaaaaa-full.webp', 1000), null);
  assert.equal(await st.exists('ph/1/2-aaaaaaaa-full.webp'), false);
});

test('photoStorage(): без PHOTO_STORAGE_DIR хранилище выключено', () => {
  assert.ok(photoStorage());
  process.env.PHOTO_STORAGE_DIR = '';
  assert.equal(photoStorage(), null);
  process.env.PHOTO_STORAGE_DIR = 'относительный/путь';
  assert.equal(photoStorage(), null, 'относительный путь не принимается');
  process.env.PHOTO_STORAGE_DIR = root;
});

// ───────────── обработка ─────────────
test('обработка: WebP, без EXIF/GPS/ICC, ориентация применена, размеры и хэш', async () => {
  const src = await sharp(await jpeg(3000, 2000))
    .withExif({ IFD0: { Copyright: 'SECRET-MARKER-XYZ' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '43/1 15/1 0/1', GPSLongitudeRef: 'E', GPSLongitude: '76/1 57/1 0/1' } })
    .withMetadata({ orientation: 6 }).jpeg().toBuffer();
  assert.ok(src.includes(Buffer.from('SECRET-MARKER-XYZ')), 'исходник действительно содержит метки');
  assert.ok((await sharp(src).metadata()).exif, 'в исходнике есть EXIF');
  const p = await processPhoto(src);
  for (const r of [p.full, p.thumb]) {
    assert.equal(r.data.subarray(0, 4).toString(), 'RIFF'); assert.equal(r.data.subarray(8, 12).toString(), 'WEBP');
    const m = await sharp(r.data).metadata();
    assert.equal(m.format, 'webp'); assert.equal(m.exif, undefined, 'EXIF/GPS удалены'); assert.equal(m.icc, undefined); assert.equal(m.xmp, undefined);
    assert.ok(!r.data.includes(Buffer.from('SECRET-MARKER-XYZ')));
  }
  assert.equal(p.full.height, 1600, 'ориентация 6: 3000×2000 стал портретным, длинная сторона 1600');
  assert.equal(p.full.width, Math.round(1600 * 2000 / 3000));
  assert.ok(p.thumb.height === 480 && p.thumb.width < 480);
  assert.ok(p.full.data.length <= MAX_FULL_BYTES);
  assert.match(p.sha256, /^[0-9a-f]{64}$/);
  assert.equal(p.contentType, 'image/webp');
});

test('обработка: PNG с прозрачностью, маленькое не увеличивается, повтор даёт тот же хэш', async () => {
  const png = await sharp({ create: { width: 200, height: 100, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer();
  const a = await processPhoto(png), b = await processPhoto(png);
  assert.equal(a.full.width, 200); assert.equal(a.full.height, 100, 'не увеличивается');
  assert.equal(a.sha256, b.sha256, 'детерминированно');
  const px = await sharp(a.full.data).raw().toBuffer({ resolveWithObject: true });
  assert.ok(px.data[0] > 240 && px.data[1] > 240, 'прозрачность → белый фон');
});

test('обработка: отказы — пусто, не картинка, SVG/HTML/GIF, подмена, битый файл, много пикселей, слишком большой, слишком мелкий', async () => {
  const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => (e instanceof PhotoError ? e.code : 'other:' + e));
  assert.equal(await code(processPhoto(Buffer.alloc(0))), 'empty');
  assert.equal(await code(processPhoto(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'))), 'format');
  assert.equal(await code(processPhoto(Buffer.from('<html><script>alert(1)</script></html>'))), 'format');
  assert.equal(await code(processPhoto(Buffer.from('GIF89a' + 'x'.repeat(50)))), 'format');
  assert.equal(await code(processPhoto(Buffer.from('MZ' + 'x'.repeat(100)))), 'format');
  assert.equal(await code(processPhoto(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('мусор вместо jpeg'.repeat(5))]))), 'corrupt');
  const whole = await jpeg(800, 600);
  assert.equal(await code(processPhoto(whole.subarray(0, Math.floor(whole.length / 2)))), 'corrupt', 'обрезанный JPEG');
  const side = Math.ceil(Math.sqrt(PHOTO_MAX_PIXELS)) + 10;
  assert.equal(await code(processPhoto(await solid(side, side).png({ compressionLevel: 9 }).toBuffer())), 'pixels', 'проверка по заголовку до декодирования');
  assert.equal(await code(processPhoto(await jpeg(16, 16))), 'small');
  assert.equal(await code(processPhoto(Buffer.concat([await jpeg(), Buffer.alloc(10 * 1024 * 1024)]))), 'too_large');
});

test('обработка: полиглот (JPEG + скрипт/HTML в хвосте) обезвреживается перекодированием', async () => {
  const evil = Buffer.concat([await jpeg(400, 300), Buffer.from('<script>alert(document.cookie)</script><?php system($_GET[0]); ?>')]);
  assert.ok(evil.includes(Buffer.from('<script>')));
  const p = await processPhoto(evil);
  for (const r of [p.full, p.thumb]) { assert.ok(!r.data.includes(Buffer.from('<script')) && !r.data.includes(Buffer.from('<?php'))); }
});

// ───────────── ограничение одновременной обработки ─────────────
test('очередь: одновременно не более 1 обработки, остальные ждут по порядку', async () => {
  let running = 0, peak = 0; const order: number[] = [];
  await Promise.all([1, 2, 3, 4, 5].map((n) => withPhotoSlot(async () => {
    running++; peak = Math.max(peak, running); order.push(n);
    await new Promise((r) => setTimeout(r, 15)); running--;
  })));
  assert.equal(peak, 1); assert.deepEqual(order, [1, 2, 3, 4, 5]);
  assert.deepEqual(photoQueueState(), { active: 0, waiting: 0 }, 'слот освобождён');
});

test('очередь: processPhoto из нескольких параллельных вызовов не нарушает лимит; сбой не блокирует очередь', async () => {
  const img = await jpeg(1200, 900);
  let peak = 0;
  const timer = setInterval(() => { peak = Math.max(peak, photoQueueState().active); }, 1);
  const res = await Promise.allSettled([processPhoto(img), processPhoto(Buffer.from('не картинка')), processPhoto(img), processPhoto(img)]);
  clearInterval(timer);
  assert.deepEqual(res.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled', 'fulfilled'], 'ошибка одной не ломает остальные');
  assert.ok(peak <= 1);
  assert.deepEqual(photoQueueState(), { active: 0, waiting: 0 });
});

test('очередь: переполнение — понятный отказ busy, после освобождения работает снова', async () => {
  let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
  const first = withPhotoSlot(() => gate);
  const waiting = Array.from({ length: MAX_QUEUE }, () => withPhotoSlot(async () => 1));
  await assert.rejects(withPhotoSlot(async () => 1), (e: any) => e instanceof PhotoError && e.code === 'busy');
  release(); await first; await Promise.all(waiting);
  assert.equal(await withPhotoSlot(async () => 'ok'), 'ok');
  assert.deepEqual(photoQueueState(), { active: 0, waiting: 0 });
});

// ───────────── Telegram-загрузчик ─────────────
test('telegramFetcher: токен и file_id не попадают в ошибки; путь и размер проверяются', async () => {
  const TOKEN = '123456:SECRET-TOKEN-VALUE';
  const seen: string[] = [];
  const mk = (handler: (url: string) => Response | Promise<Response>) => { globalThis.fetch = (async (u: any) => { seen.push(String(u)); return handler(String(u)); }) as any; };
  const ok = (path: string) => new Response(JSON.stringify({ ok: true, result: { file_path: path } }));
  try {
    mk((u) => (u.includes('/getFile') ? ok('photos/a.jpg') : new Response(Buffer.from([0xff, 0xd8, 0xff, 1]))));
    assert.equal((await telegramFetcher(TOKEN)('FILEID-1')).length, 4);
    assert.ok(seen.every((u) => u.startsWith('https://api.telegram.org/')));
    const reason = async (f: Promise<unknown>) => f.then(() => 'ok', (e) => { assert.ok(e instanceof FetchError); assert.ok(!e.message.includes('SECRET-TOKEN') && !e.message.includes('FILEID')); return e.reason; });
    mk(() => new Response('{}', { status: 400 }));
    assert.match(await reason(telegramFetcher(TOKEN)('FILEID-2')), /^getFile http=400/);
    mk(() => ok('../../etc/passwd'));
    assert.equal(await reason(telegramFetcher(TOKEN)('FILEID-3')), 'getFile путь');
    mk((u) => (u.includes('/getFile') ? ok('photos/a.jpg') : new Response('x', { headers: { 'content-length': String(50 * 1024 * 1024) } })));
    assert.equal(await reason(telegramFetcher(TOKEN)('FILEID-4')), 'download слишком большой');
    mk(() => { throw new Error(`connect ECONNREFUSED https://api.telegram.org/bot${TOKEN}/getFile`); });
    assert.equal(await reason(telegramFetcher(TOKEN)('FILEID-5')), 'getFile сеть');
    assert.equal(await reason(telegramFetcher('')('FILEID-6')), 'нет токена');
  } finally { globalThis.fetch = stubFetch; }
});

// ───────────── перенос (мигратор) ─────────────
test('перенос: dry-run ничего не пишет, не ходит в Telegram и не меняет БД', async () => {
  clean(); await q('DELETE FROM photos');
  const a = await addPhoto(activeId, 'TG-A', 0), b = await addPhoto(activeId, 'TG-B', 1);
  await q(`UPDATE photos SET storage_key='ph/1/${b}-aaaaaaaa-full.webp' WHERE id=$1`, [b]);          // уже перенесено
  const before = await q('SELECT * FROM photos ORDER BY id');
  const calls: string[] = [];
  const s = await mirrorPending({ apply: false, fetchFile: fetcherOf({}, calls) });
  assert.equal(s.mode, 'dry-run');
  assert.deepEqual(s.totals, { photos: 2, stored: 1, telegramOnly: 1, retryable: 1, exhausted: 0 });
  assert.equal(s.wouldProcess, 1); assert.equal(s.processed, 0);
  assert.deepEqual(calls, []); assert.deepEqual(files(), []);
  assert.deepEqual(await q('SELECT * FROM photos ORDER BY id'), before);
  assert.ok(a > 0);
});

test('перенос: apply кладёт файлы и метаданные; повторный запуск идемпотентен (без повторных загрузок)', async () => {
  clean(); await q('DELETE FROM photos');
  const a = await addPhoto(activeId, 'TG-A', 0), b = await addPhoto(activeId, 'TG-B', 1);
  await q(`INSERT INTO photos (listing_id, storage_key, position) VALUES ($1,'ph/1/1-aaaaaaaa-full.webp',2)`, [activeId]);   // только диск, без tg_file_id — не трогаем
  const calls: string[] = [];
  const f = fetcherOf({ 'TG-A': await jpeg(2000, 1500), 'TG-B': await sharp(await jpeg(500, 500)).png().toBuffer() }, calls);
  const s = await mirrorPending({ apply: true, fetchFile: f });
  assert.equal(s.stored, 2); assert.equal(s.failed, 0); assert.equal(s.stopped, null);
  const rows = await q('SELECT * FROM photos WHERE id = ANY($1) ORDER BY id', [[a, b]]);
  for (const r of rows) {
    assert.match(r.storage_key, new RegExp(`^ph/${activeId}/${r.id}-[0-9a-f]{8}-full\\.webp$`)); assert.match(r.thumb_key, /-thumb\.webp$/);
    assert.equal(r.content_type, 'image/webp'); assert.ok(r.bytes > 0 && r.width > 0 && r.height > 0 && r.stored_at); assert.match(r.sha256, /^[0-9a-f]{64}$/);
    assert.ok(r.tg_file_id, 'tg_file_id сохранён');
    assert.equal(r.mirror_attempts, 0);
  }
  assert.equal(files().length, 4);
  assert.equal((await q(`SELECT count(*)::int n FROM photos WHERE tg_file_id IS NULL AND storage_key = 'ph/1/1-aaaaaaaa-full.webp'`))[0].n, 1, 'строка только с диском не тронута');
  const calls1 = calls.length;
  const again = await mirrorPending({ apply: true, fetchFile: f });
  assert.equal(again.processed, 0); assert.equal(calls.length, calls1, 'повторно ничего не качается'); assert.equal(files().length, 4);
  assert.deepEqual(await q('SELECT id, storage_key, sha256 FROM photos WHERE id = ANY($1) ORDER BY id', [[a, b]]), rows.map((r: any) => ({ id: r.id, storage_key: r.storage_key, sha256: r.sha256 })));
});

test('перенос: отказ одного фото не останавливает остальные; учёт попыток, лимит попыток, успех очищает отказ', async () => {
  clean(); await q('DELETE FROM photos');
  const ok1 = await addPhoto(activeId, 'OK1', 0), bad = await addPhoto(activeId, 'BAD', 1), junk = await addPhoto(activeId, 'JUNK', 2), ok2 = await addPhoto(activeId, 'OK2', 3);
  const m: Record<string, Buffer | Error> = { OK1: await jpeg(), BAD: new FetchError('getFile http=400'), JUNK: Buffer.from('<html>не фото</html>'), OK2: await jpeg(640, 480) };
  const s = await mirrorPending({ apply: true, fetchFile: fetcherOf(m) });
  assert.equal(s.stored, 2); assert.equal(s.failed, 2);
  assert.deepEqual(s.reasons, { 'getFile http=400': 1, 'обработка:format': 1 });
  const st = async (id: number) => (await q('SELECT storage_key, mirror_attempts, mirror_fail_reason, tg_file_id FROM photos WHERE id=$1', [id]))[0];
  assert.ok((await st(ok1)).storage_key && (await st(ok2)).storage_key);
  assert.equal((await st(bad)).storage_key, null); assert.equal((await st(bad)).mirror_attempts, 1); assert.equal((await st(bad)).tg_file_id, 'BAD', 'Telegram-источник остаётся');
  assert.equal((await st(junk)).mirror_fail_reason, 'обработка:format');
  await mirrorPending({ apply: true, fetchFile: fetcherOf(m), maxAttempts: 3 }); await mirrorPending({ apply: true, fetchFile: fetcherOf(m), maxAttempts: 3 });
  assert.equal((await st(bad)).mirror_attempts, 3);
  const calls: string[] = [];
  const dry = await mirrorPending({ apply: false });
  assert.equal(dry.totals.exhausted, 2);
  await mirrorPending({ apply: true, fetchFile: fetcherOf(m, calls), maxAttempts: 3 });
  assert.deepEqual(calls, [], 'исчерпавшие попытки пропускаются');
  m.BAD = await jpeg(700, 500);
  const retry = await mirrorPending({ apply: true, fetchFile: fetcherOf(m), maxAttempts: 4 });
  assert.equal(retry.stored, 1);
  const fixed = await st(bad);
  assert.ok(fixed.storage_key); assert.equal(fixed.mirror_fail_reason, null);
});

test('перенос: --limit, --listing, повтор после «упавшего посередине» запуска (файл уже лежит)', async () => {
  clean(); await q('DELETE FROM photos');
  const other = (await createCarListing((await upsertTelegramUser({ id: 940002, username: 'ph2' })).id, car({ model: 'x2' })));
  const a = await addPhoto(activeId, 'A', 0), b = await addPhoto(activeId, 'B', 1), c = await addPhoto(other, 'C', 0);
  const img = await jpeg(600, 400);
  const f = fetcherOf({ A: img, B: img, C: img });
  const lim = await mirrorPending({ apply: true, fetchFile: f, limit: 1, listingId: activeId });
  assert.equal(lim.processed, 1); assert.equal(lim.stopped, 'limit');
  assert.equal((await q('SELECT count(*)::int n FROM photos WHERE storage_key IS NOT NULL'))[0].n, 1);
  assert.equal((await q('SELECT storage_key FROM photos WHERE id=$1', [c]))[0].storage_key, null, 'чужое объявление не тронуто');
  // «сбой» после записи файла, до обновления строки: файл B уже лежит на диске
  const p = await processPhoto(img);
  await new LocalPhotoStorage(root).put(photoKey(activeId, b, p.sha256, 'full'), p.full.data);
  const rest = await mirrorPending({ apply: true, fetchFile: f, listingId: activeId });
  assert.equal(rest.failed, 0);
  assert.equal((await q('SELECT count(*)::int n FROM photos WHERE listing_id=$1 AND storage_key IS NOT NULL', [activeId]))[0].n, 2);
  assert.equal(files().filter((x) => x.includes(`/${activeId}/${b}-`)).length, 2, 'без дублей файлов');
  assert.ok(a && c);
});

test('перенос: сбой записи на диск и сбой БД не оставляют полузаписанных файлов; фото остаётся в Telegram', async () => {
  clean(); await q('DELETE FROM photos');
  const id = await addPhoto(activeId, 'D', 0);
  const real = new LocalPhotoStorage(root);
  const failThumb: PhotoStorage = { ...real, backupInProgress: async () => false, put: async (k, d) => { if (k.endsWith('-thumb.webp')) throw new StorageError('io'); return real.put(k, d); },
    read: (k, m) => real.read(k, m), delete: (k) => real.delete(k), exists: (k) => real.exists(k), freeBytes: () => real.freeBytes() };
  const img = await jpeg(500, 400);
  const s1 = await mirrorPending({ apply: true, fetchFile: fetcherOf({ D: img }), storage: failThumb });
  assert.deepEqual(s1.reasons, { 'диск': 1 }); assert.deepEqual(files(), [], 'full-файл убран');
  assert.equal((await q('SELECT storage_key FROM photos WHERE id=$1', [id]))[0].storage_key, null);
  await q(`CREATE OR REPLACE FUNCTION photos_test_fail() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'тестовый сбой'; END $$ LANGUAGE plpgsql`);
  await q(`CREATE TRIGGER photos_test_fail BEFORE UPDATE OF storage_key ON photos FOR EACH ROW EXECUTE FUNCTION photos_test_fail()`);
  try {
    const s2 = await mirrorPending({ apply: true, fetchFile: fetcherOf({ D: img }), maxAttempts: 9 });
    assert.deepEqual(s2.reasons, { 'бд': 1 }); assert.deepEqual(files(), [], 'при сбое БД файлы убраны');
  } finally { await q('DROP TRIGGER photos_test_fail ON photos'); await q('DROP FUNCTION photos_test_fail()'); }
  const s3 = await mirrorPending({ apply: true, fetchFile: fetcherOf({ D: img }), maxAttempts: 9 });
  assert.equal(s3.stored, 1, 'после устранения причины перенос проходит');
});

test('перенос: нет хранилища / мало места — остановка без записи', async () => {
  clean(); await q('DELETE FROM photos'); await addPhoto(activeId, 'E', 0);
  const calls: string[] = [];
  const none = await mirrorPending({ apply: true, fetchFile: fetcherOf({}, calls), storage: null });
  assert.equal(none.stopped, 'no-storage'); assert.deepEqual(calls, []);
  const low = await mirrorPending({ apply: true, fetchFile: fetcherOf({ E: await jpeg() }, calls), minFreeBytes: Number.MAX_SAFE_INTEGER });
  assert.equal(low.stopped, 'disk'); assert.deepEqual(calls, []); assert.deepEqual(files(), []);
});

// ───────────── чтение: диск + fallback на Telegram ─────────────
async function stored(listing: number, tg: string | null, src?: Buffer) {
  await q('DELETE FROM photos'); clean();
  const id = await addPhoto(listing, tg, 0);
  await mirrorPending({ apply: true, fetchFile: fetcherOf({ [tg ?? 'x']: src ?? await jpeg(1000, 700) }) });
  const row = (await q('SELECT * FROM photos WHERE id=$1', [id]))[0];
  assert.ok(row.storage_key, 'подготовка: фото на диске');
  return row;
}

test('чтение: фото с диска — без обращения к Telegram, WebP, прежние заголовки кэша', async () => {
  const row = await stored(activeId, 'TGX');
  botCalls = 0;
  const r = await app.inject({ url: `/api/photos/${row.id}` });
  assert.equal(r.statusCode, 200); assert.equal(r.headers['content-type'], 'image/webp'); assert.equal(r.headers['cache-control'], 'public, max-age=300');
  assert.equal(botCalls, 0, 'Telegram не использовался');
  assert.equal(r.rawPayload.subarray(8, 12).toString(), 'WEBP');
  const t = await app.inject({ url: `/api/photos/${row.id}/thumb` });
  assert.equal(t.statusCode, 200); assert.equal(t.headers['content-type'], 'image/webp');
  assert.ok(t.rawPayload.length < r.rawPayload.length, 'миниатюра меньше'); assert.equal(botCalls, 0);
  const adm = await app.inject({ url: `/api/admin/photos/${row.id}`, headers: admin.headers });
  assert.equal(adm.statusCode, 200); assert.equal(adm.headers['cache-control'], 'private, no-store');
});

test('чтение: файла нет / не WebP / слишком большой → Telegram (fallback), запись не меняется', async () => {
  const row = await stored(activeId, 'TGX');
  const st = new LocalPhotoStorage(root);
  await st.delete(row.storage_key);
  botCalls = 0;
  let r = await app.inject({ url: `/api/photos/${row.id}` });
  assert.equal(r.statusCode, 200); assert.equal(botCalls, 1, 'взято из Telegram'); assert.match(String(r.headers['content-type']), /^image\/jpeg/);
  await st.put(row.storage_key, Buffer.from('<html>не картинка</html>'));
  r = await app.inject({ url: `/api/photos/${row.id}` });
  assert.equal(r.statusCode, 200); assert.equal(botCalls, 2); assert.match(String(r.headers['content-type']), /^image\/jpeg/, 'повреждённый файл не отдаётся');
  await st.put(row.storage_key, Buffer.alloc(3 * 1024 * 1024, 1));
  r = await app.inject({ url: `/api/photos/${row.id}` });
  assert.equal(r.statusCode, 200); assert.equal(botCalls, 3, 'слишком большой файл — fallback');
  assert.equal((await q('SELECT storage_key FROM photos WHERE id=$1', [row.id]))[0].storage_key, row.storage_key);
});

test('целостность (замечание 2): подмена байта, обрезка, чужой валидный WebP, нет хэша — фото НЕ отдаётся с диска, fallback на Telegram', async () => {
  const row = await stored(activeId, 'TGX');
  const st = new LocalPhotoStorage(root);
  const good = (await st.read(row.storage_key, 1e7))!;
  const flipped = Buffer.from(good); flipped[flipped.length - 5] ^= 0xff;                         // тот же размер, та же сигнатура WebP, другой байт
  const other = (await processPhoto(await jpeg(640, 480))).full.data;                              // совершенно целый, но чужой WebP
  const cases: Record<string, Buffer> = { 'подмена байта': flipped, 'обрезан': good.subarray(0, good.length - 10), 'чужой WebP': other };
  for (const [name, bad] of Object.entries(cases)) {
    await st.put(row.storage_key, bad); botCalls = 0;
    const r = await app.inject({ url: `/api/photos/${row.id}` });
    assert.equal(r.statusCode, 200, name); assert.equal(botCalls, 1, `${name}: взято из Telegram`); assert.match(String(r.headers['content-type']), /^image\/jpeg/, name);
  }
  await st.put(row.storage_key, good); botCalls = 0;
  let r = await app.inject({ url: `/api/photos/${row.id}` });
  assert.equal(botCalls, 0, 'целый файл снова отдаётся с диска'); assert.deepEqual(r.rawPayload, good);
  await q('UPDATE photos SET sha256=NULL WHERE id=$1', [row.id]);                                  // запись без хэша (например, после отката 015) — проверить нечем
  r = await app.inject({ url: `/api/photos/${row.id}` });
  assert.equal(botCalls, 1, 'без хэша диск не используется');
});

test('целостность (замечание 2): повреждённая миниатюра → полное фото с диска; повреждены оба файла → Telegram', async () => {
  const row = await stored(activeId, 'TGX');
  const st = new LocalPhotoStorage(root);
  const full = (await st.read(row.storage_key, 1e7))!, thumb = (await st.read(row.thumb_key, 1e7))!;
  const bad = Buffer.from(thumb); bad[bad.length - 3] ^= 0x55;
  await st.put(row.thumb_key, bad); botCalls = 0;
  let r = await app.inject({ url: `/api/photos/${row.id}/thumb` });
  assert.equal(r.statusCode, 200); assert.equal(botCalls, 0); assert.deepEqual(r.rawPayload, full, 'вместо битой миниатюры — целое полное фото с диска');
  await st.delete(row.thumb_key);
  r = await app.inject({ url: `/api/photos/${row.id}/thumb` });
  assert.deepEqual(r.rawPayload, full); assert.equal(botCalls, 0);
  await st.put(row.storage_key, Buffer.from(full.subarray(0, 100)));
  r = await app.inject({ url: `/api/photos/${row.id}/thumb` });
  assert.equal(r.statusCode, 200); assert.equal(botCalls, 1, 'оба файла негодны → Telegram'); assert.match(String(r.headers['content-type']), /^image\/jpeg/);
  assert.deepEqual(thumb.length < full.length, true);
});

test('чтение: нет файла и нет Telegram → 502 (не 200 и не пустое тело); без storage_key и tg_file_id → 404', async () => {
  const row = await stored(activeId, 'TGX');
  await new LocalPhotoStorage(root).delete(row.storage_key);
  await q('UPDATE photos SET tg_file_id=NULL WHERE id=$1', [row.id]);
  assert.equal((await app.inject({ url: `/api/photos/${row.id}` })).statusCode, 502);
  const bare = await app.inject({ url: '/api/photos/99999999' });
  assert.equal(bare.statusCode, 404);
  const apiOnly = buildServer(undefined);                                                           // API без бота: диск работает, Telegram недоступен
  try {
    const row2 = await stored(activeId, 'TGY');
    const r = await apiOnly.inject({ url: `/api/photos/${row2.id}` });
    assert.equal(r.statusCode, 200); assert.equal(r.headers['content-type'], 'image/webp');
  } finally { await apiOnly.close(); }
});

test('чтение: PHOTO_STORAGE_DIR не задан — поведение как раньше (только Telegram), старые фото без storage_key работают', async () => {
  const row = await stored(activeId, 'TGX');
  const old = await addPhoto(activeId, 'OLD', 5);
  process.env.PHOTO_STORAGE_DIR = '';
  try {
    botCalls = 0;
    const a = await app.inject({ url: `/api/photos/${row.id}` });
    assert.equal(a.statusCode, 200); assert.equal(botCalls, 1); assert.match(String(a.headers['content-type']), /^image\/jpeg/);
    assert.equal((await app.inject({ url: `/api/photos/${old}` })).statusCode, 200);
  } finally { process.env.PHOTO_STORAGE_DIR = root; }
  assert.equal((await app.inject({ url: `/api/photos/${old}` })).statusCode, 200, 'и при включённом хранилище старое фото берётся из Telegram');
});

test('чтение: доступ как прежде — неопубликованное объявление недоступно публично даже с файлом на диске', async () => {
  const row = await stored(pendingId, 'TGP');
  const r = await app.inject({ url: `/api/photos/${row.id}` });
  assert.equal(r.statusCode, 404); assert.ok(!String(r.headers['cache-control'] ?? '').includes('public'));
  assert.equal((await app.inject({ url: `/api/photos/${row.id}/thumb` })).statusCode, 404);
  assert.equal((await app.inject({ url: `/api/admin/photos/${row.id}` })).statusCode, 401);
  const a = await app.inject({ url: `/api/admin/photos/${row.id}`, headers: admin.headers });
  assert.equal(a.statusCode, 200); assert.equal(a.headers['cache-control'], 'private, no-store');
  assert.ok([400, 404].includes((await app.inject({ url: '/api/photos/abc/thumb' })).statusCode), 'некорректный id отвергается');
});

test('миграция 015: ограничения на формат ключей действуют для новых записей', async () => {
  const id = await addPhoto(activeId, 'CK', 9);
  await assert.rejects(q(`UPDATE photos SET storage_key='../../etc/passwd' WHERE id=$1`, [id]), /photos_storage_key_fmt/);
  await assert.rejects(q(`UPDATE photos SET thumb_key='ph/1/2-aaaaaaaa-full.webp' WHERE id=$1`, [id]), /photos_thumb_key_fmt/);
  await assert.rejects(q(`UPDATE photos SET content_type='image/svg+xml' WHERE id=$1`, [id]), /photos_content_type_ck/);
  await assert.rejects(q(`UPDATE photos SET sha256='xyz' WHERE id=$1`, [id]), /photos_sha256_fmt/);
  await q(`UPDATE photos SET storage_key='ph/1/2-aaaaaaaa-full.webp' WHERE id=$1`, [id]);
});

// ───────────── замечание 1: параллельные запуски и неопределённый результат записи в БД ─────────────
test('параллельность (замечание 1): пока идёт один перенос, второй сразу получает «locked» и ничего не делает', async () => {
  clean(); await q('DELETE FROM photos');
  const id = await addPhoto(activeId, 'L1', 0);
  let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
  const calls: string[] = [];
  const slow: Fetcher = async (f) => { calls.push(f); await gate; return jpeg(); };
  const first = mirrorPending({ apply: true, fetchFile: slow });
  while (!calls.length) await new Promise((r) => setTimeout(r, 5));                              // первый уже держит блокировку и качает
  const second = await mirrorPending({ apply: true, fetchFile: fetcherOf({ L1: await jpeg() }, calls) });
  assert.equal(second.stopped, 'locked'); assert.equal(second.processed, 0); assert.deepEqual(calls, ['L1'], 'второй запуск ничего не скачивал');
  const dry = await mirrorPending({ apply: false });                                             // подсчёт блокировке не мешает
  assert.equal(dry.stopped, null);
  release();
  const r1 = await first;
  assert.equal(r1.stored, 1); assert.equal(r1.stopped, null);
  assert.ok((await q('SELECT storage_key FROM photos WHERE id=$1', [id]))[0].storage_key);
  const third = await mirrorPending({ apply: true, fetchFile: fetcherOf({}) });                  // блокировка снята
  assert.equal(third.stopped, null);
});

test('параллельность (замечание 1): блокировка, занятая посторонней сессией, не даёт запуститься; после освобождения — работает', async () => {
  clean(); await q('DELETE FROM photos'); await addPhoto(activeId, 'L2', 0);
  const c = await pool.connect();
  try {
    await c.query('SELECT pg_advisory_lock($1)', [MIRROR_LOCK_KEY]);
    const calls: string[] = [];
    const s = await mirrorPending({ apply: true, fetchFile: fetcherOf({ L2: await jpeg() }, calls) });
    assert.equal(s.stopped, 'locked'); assert.deepEqual(calls, []); assert.deepEqual(files(), []);
  } finally { await c.query('SELECT pg_advisory_unlock($1)', [MIRROR_LOCK_KEY]); c.release(); }
  assert.equal((await mirrorPending({ apply: true, fetchFile: fetcherOf({ L2: await jpeg() }) })).stored, 1);
});

test('неопределённый результат БД (замечание 1): файлы НЕ удаляются — запись могла примениться; повтор не плодит дублей', async () => {
  const img = await jpeg(700, 500);
  const rowOf = async (id: number) => (await q('SELECT id, listing_id, tg_file_id, storage_key, thumb_key FROM photos WHERE id=$1', [id]))[0];
  assert.equal(isDefiniteDbFailure(Object.assign(new Error('x'), { code: '57014' })), false, 'таймаут запроса — неопределённо');
  assert.equal(isDefiniteDbFailure(new Error('Connection terminated unexpectedly')), false);
  assert.equal(isDefiniteDbFailure(Object.assign(new Error('x'), { code: '08006' })), false);
  assert.equal(isDefiniteDbFailure(Object.assign(new Error('x'), { code: '23514' })), true);
  assert.equal(isDefiniteDbFailure(Object.assign(new Error('x'), { code: 'P0001' })), true);

  // а) запрос ВЫПОЛНЕН и зафиксирован, но ответ потерян (обрыв соединения)
  clean(); await q('DELETE FROM photos');
  let id = await addPhoto(activeId, 'U1', 0);
  const st = new LocalPhotoStorage(root);
  const lostReply = async (text: string, params?: unknown[]) => { await q(text, params); throw new Error('Connection terminated unexpectedly'); };
  let r = await mirrorPhoto(await rowOf(id) as any, fetcherOf({ U1: img }), st, lostReply);
  assert.equal(r.result, 'failed'); assert.match(String(r.reason), /неизвестен/);
  const committed = await rowOf(id);
  assert.ok(committed.storage_key, 'запись действительно применилась');
  assert.equal(files().length, 2, 'файлы, на которые ссылается запись, на месте');
  botCalls = 0;
  const ok = await app.inject({ url: `/api/photos/${id}` });
  assert.equal(ok.statusCode, 200); assert.equal(ok.headers['content-type'], 'image/webp'); assert.equal(botCalls, 0, 'и отдаются с диска');

  // б) запрос НЕ дошёл до БД (обрыв до выполнения): запись пустая, файлы остаются как безвредные «сироты» и переиспользуются
  clean(); await q('DELETE FROM photos');
  id = await addPhoto(activeId, 'U2', 0);
  r = await mirrorPhoto(await rowOf(id) as any, fetcherOf({ U2: img }), st, async () => { throw new Error('ECONNRESET'); });
  assert.equal(r.result, 'failed'); assert.equal(files().length, 2, 'файлы не удалены');
  assert.equal((await rowOf(id)).storage_key, null);
  const again = await mirrorPending({ apply: true, fetchFile: fetcherOf({ U2: img }) });
  assert.equal(again.stored, 1); assert.equal(files().length, 2, 'повтор использовал те же имена — дублей нет');

  // в) таймаут/отмена запроса (57014) — тоже неопределённо
  clean(); await q('DELETE FROM photos');
  id = await addPhoto(activeId, 'U3', 0);
  r = await mirrorPhoto(await rowOf(id) as any, fetcherOf({ U3: img }), st, async () => { throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }); });
  assert.equal(r.result, 'failed'); assert.equal(files().length, 2);
});

test('определённый отказ БД (замечание 1): файлы, на которые уже ссылается запись (параллельный запуск), не удаляются; чужие сироты — удаляются', async () => {
  const img = await jpeg(700, 500);
  const rowOf = async (id: number) => (await q('SELECT id, listing_id, tg_file_id, storage_key, thumb_key FROM photos WHERE id=$1', [id]))[0];
  clean(); await q('DELETE FROM photos');
  const id = await addPhoto(activeId, 'D1', 0);
  const st = new LocalPhotoStorage(root);
  // «другой запуск» успел зафиксировать запись с теми же файлами, а наш UPDATE получил ошибку ограничения
  const otherWins = async (text: string, params?: unknown[]) => { await q(text, params); throw Object.assign(new Error('check violation'), { code: '23514' }); };
  const r = await mirrorPhoto(await rowOf(id) as any, fetcherOf({ D1: img }), st, otherWins);
  assert.equal(r.result, 'failed');
  assert.ok((await rowOf(id)).storage_key); assert.equal(files().length, 2, 'на файлы ссылается запись — они целы');
  assert.equal((await mirrorPending({ apply: true, verify: true, fetchFile: fetcherOf({}) })).verify!.damaged, 0, 'и целостность не нарушена');
  // а вот если запись на них НЕ ссылается — убираем
  clean(); await q('DELETE FROM photos');
  const id2 = await addPhoto(activeId, 'D2', 0);
  const noRef = async () => { throw Object.assign(new Error('check violation'), { code: '23514' }); };
  assert.equal((await mirrorPhoto(await rowOf(id2) as any, fetcherOf({ D2: img }), st, noRef)).reason, 'бд');
  assert.deepEqual(files(), []);
});

test('«строка изменена другим запуском» (UPDATE вернул 0 строк): ничего не затираем, наши файлы убираем только если на них не ссылаются', async () => {
  const img = await jpeg(700, 500);
  clean(); await q('DELETE FROM photos');
  const id = await addPhoto(activeId, 'S1', 0);
  const st = new LocalPhotoStorage(root);
  const row = (await q('SELECT id, listing_id, tg_file_id, storage_key, thumb_key FROM photos WHERE id=$1', [id]))[0];
  assert.equal((await mirrorPhoto(row as any, fetcherOf({ S1: img }), st)).result, 'stored');
  const files1 = files().sort();
  // повтор с устаревшим снимком строки (storage_key=null), хотя запись уже перенесена: WHERE не совпадёт
  const r = await mirrorPhoto(row as any, fetcherOf({ S1: img }), st);
  assert.equal(r.result, 'skipped'); assert.deepEqual(files().sort(), files1, 'файлы, на которые ссылается запись, не удалены');
});

// ───────────── замечание 2: проверка целостности и повторный перенос ─────────────
test('--verify (замечание 2): dry-run только сообщает о повреждённых; --apply переносит их заново, целые не трогает; повтор — чисто', async () => {
  clean(); await q('DELETE FROM photos');
  const ids = [await addPhoto(activeId, 'V1', 0), await addPhoto(activeId, 'V2', 1), await addPhoto(activeId, 'V3', 2), await addPhoto(activeId, 'V4', 3)];
  const imgs: Record<string, Buffer> = { V1: await jpeg(600, 400), V2: await jpeg(610, 400), V3: await jpeg(620, 400), V4: await jpeg(630, 400) };
  await mirrorPending({ apply: true, fetchFile: fetcherOf(imgs) });
  const rows = await q('SELECT * FROM photos WHERE id = ANY($1) ORDER BY id', [ids]);
  const st = new LocalPhotoStorage(root);
  const flipped = Buffer.from((await st.read(rows[0].storage_key, 1e7))!); flipped[flipped.length - 4] ^= 0xff;
  await st.put(rows[0].storage_key, flipped);                       // V1: подмена байта в полном файле
  await st.delete(rows[1].thumb_key);                               // V2: пропала миниатюра
  await st.put(rows[2].thumb_key, Buffer.from('мусор'));            // V3: миниатюра — мусор
  await q('UPDATE photos SET tg_file_id=NULL WHERE id=$1', [ids[2]]); // V3 источника в Telegram нет — восстановить нечем
  const calls: string[] = [];
  const before = await q('SELECT * FROM photos ORDER BY id');
  const dry = await mirrorPending({ apply: false, verify: true });
  assert.deepEqual(dry.verify, { checked: 4, damaged: 3, repaired: 0, unrepairable: 1, exhausted: 0 });
  assert.deepEqual(await q('SELECT * FROM photos ORDER BY id'), before, 'dry-run не меняет БД'); assert.equal(dry.processed, 0);
  const res = await mirrorPending({ apply: true, verify: true, fetchFile: fetcherOf(imgs, calls) });
  assert.deepEqual(calls.sort(), ['V1', 'V2'], 'скачаны только восстанавливаемые повреждённые');
  assert.deepEqual(res.verify, { checked: 4, damaged: 3, repaired: 2, unrepairable: 1, exhausted: 0 });
  assert.equal(res.stored, 2); assert.equal(res.failed, 0);
  const after = await q('SELECT * FROM photos WHERE id = ANY($1) ORDER BY id', [ids]);
  assert.deepEqual([after[3].storage_key, after[3].stored_at], [rows[3].storage_key, rows[3].stored_at], 'целое не тронуто');
  assert.equal(after[0].storage_key, rows[0].storage_key, 'то же содержимое → то же имя, файл перезаписан атомарно');
  for (const i of [0, 1]) { botCalls = 0; const r = await app.inject({ url: `/api/photos/${ids[i]}` }); assert.equal(r.headers['content-type'], 'image/webp'); assert.equal(botCalls, 0); }
  assert.equal(files().filter((f) => f.endsWith('.tmp')).length, 0);
  const clean2 = await mirrorPending({ apply: true, verify: true, fetchFile: fetcherOf(imgs, calls) });
  assert.deepEqual(clean2.verify, { checked: 4, damaged: 1, repaired: 0, unrepairable: 1, exhausted: 0 }, 'остался только невосстановимый V3');
  assert.equal(calls.length, 2, 'повторный запуск ничего не качает');
});

test('--verify (замечание 2): пропавший каталог медиа восстанавливается целиком; сбой Telegram не ломает запись, попытки учитываются', async () => {
  clean(); await q('DELETE FROM photos');
  const ids = [await addPhoto(activeId, 'W1', 0), await addPhoto(activeId, 'W2', 1)];
  const imgs: Record<string, Buffer | Error> = { W1: await jpeg(600, 400), W2: await jpeg(610, 400) };
  await mirrorPending({ apply: true, fetchFile: fetcherOf(imgs) });
  const keys = await q('SELECT storage_key, thumb_key FROM photos ORDER BY id');
  clean();                                                                                       // потеряли весь том
  botCalls = 0;
  assert.equal((await app.inject({ url: `/api/photos/${ids[0]}` })).statusCode, 200); assert.equal(botCalls, 1, 'сайт работает через Telegram');
  imgs.W2 = new FetchError('getFile http=400');
  const res = await mirrorPending({ apply: true, verify: true, fetchFile: fetcherOf(imgs) });
  assert.deepEqual(res.verify, { checked: 2, damaged: 2, repaired: 1, unrepairable: 0, exhausted: 0 });
  assert.equal(res.failed, 1); assert.deepEqual(res.reasons, { 'getFile http=400': 1 });
  const w2 = (await q('SELECT storage_key, mirror_attempts, mirror_fail_reason FROM photos WHERE id=$1', [ids[1]]))[0];
  assert.equal(w2.storage_key, keys[1].storage_key, 'запись не испорчена'); assert.equal(w2.mirror_attempts, 1);
  assert.equal(files().length, 2, 'восстановлено одно фото (2 файла)');
  const done = await mirrorPending({ apply: true, verify: true, maxAttempts: 1, fetchFile: fetcherOf(imgs) });
  assert.equal(done.verify!.exhausted, 1, 'после исчерпания попыток пропускается');
});

// ───────────── замечание 3: --limit 0 и неизвестные параметры ─────────────
test('--limit 0 (замечание 3): ничего не обрабатывается и не скачивается (раньше 0 означал «без ограничения»)', async () => {
  clean(); await q('DELETE FROM photos'); await addPhoto(activeId, 'Z1', 0); await addPhoto(activeId, 'Z2', 1);
  const calls: string[] = [];
  const s = await mirrorPending({ apply: true, limit: 0, fetchFile: fetcherOf({ Z1: await jpeg(), Z2: await jpeg() }, calls) });
  assert.equal(s.processed, 0); assert.equal(s.stopped, 'limit'); assert.deepEqual(calls, []); assert.deepEqual(files(), []);
  assert.equal(s.wouldProcess, 0);
  assert.equal((await mirrorPending({ apply: true, limit: 1, fetchFile: fetcherOf({ Z1: await jpeg(), Z2: await jpeg() }) })).processed, 1);
});

test('аргументы скрипта (замечание 3): строгий разбор', () => {
  const bad = (a: string[], re: RegExp) => assert.throws(() => parseMigrateArgs(a), (e: any) => e instanceof UsageError && re.test(e.message), a.join(' '));
  bad(['--limit', '0'], /1\.\./); bad(['--limit'], /целое/); bad(['--limit', '-5'], /целое|--/); bad(['--limit', '5x'], /целое/); bad(['--limit', '1e3'], /целое/);
  bad(['--limit', '2000000'], /допустимо/); bad(['--limit=5'], /неизвестный/); bad(['--limt', '5'], /неизвестный/); bad(['--aply'], /неизвестный/);
  bad(['apply'], /лишний/); bad(['--apply', '--apply'], /дважды/); bad(['--limit', '1', '--limit', '2'], /дважды/); bad(['--listing', '0'], /допустимо/);
  bad(['--max-attempts', '0'], /допустимо/); bad(['--delay-ms', '60001'], /допустимо/); bad(['--limit', '--apply'], /целое/); bad(['--limit', ' 5'], /целое/);
  assert.deepEqual(parseMigrateArgs([]), { apply: false, verify: false, help: false, delayMs: 300, maxAttempts: 3 });
  assert.deepEqual(parseMigrateArgs(['--apply', '--limit', '5', '--listing', '12', '--delay-ms', '0', '--max-attempts', '2', '--verify']),
    { apply: true, verify: true, help: false, limit: 5, listingId: 12, delayMs: 0, maxAttempts: 2 });
});

test('скрипт целиком (замечания 3 и «отключение»): коды выхода, отказ на опечатках, отключённое хранилище', async () => {
  const run = (args: string[], env: Record<string, string> = {}) => spawnSync(process.execPath, ['--import', 'tsx', 'scripts/photo-migrate.ts', ...args],
    { env: { ...process.env, PHOTO_STORAGE_DIR: root, BOT_TOKEN: '', ...env }, encoding: 'utf8', timeout: 60_000 });
  clean(); await q('DELETE FROM photos'); const id = await addPhoto(activeId, 'C1', 0);
  for (const a of [['--limit', '0'], ['--bogus'], ['--apply', '--limit=3'], ['--limit', 'x']]) {
    const r = run(a);
    assert.equal(r.status, 2, `${a.join(' ')}: ${r.stderr}`); assert.match(r.stderr, /Ошибка:/); assert.ok(!/режим:/.test(r.stdout), 'до разбора аргументов ничего не запускается');
  }
  assert.equal((await q('SELECT storage_key FROM photos WHERE id=$1', [id]))[0].storage_key, null);
  const dry = run([]);
  assert.equal(dry.status, 0, dry.stderr); assert.match(dry.stdout, /dry-run/); assert.match(dry.stdout, /"telegramOnly": 1/); assert.match(dry.stdout, /Dry-run: ничего не изменено/);
  const noToken = run(['--apply']);
  assert.equal(noToken.status, 1); assert.match(noToken.stderr + noToken.stdout, /BOT_TOKEN/); assert.deepEqual(files(), []);
  for (const dir of ['', 'относительный/путь']) {                                                   // хранилище отключено/некорректно
    const off = run([], { PHOTO_STORAGE_DIR: dir }); assert.equal(off.status, 0); assert.match(off.stdout, /НЕ настроено/);
    const offApply = run(['--apply'], { PHOTO_STORAGE_DIR: dir, BOT_TOKEN: 'x' }); assert.equal(offApply.status, 1); assert.match(offApply.stderr + offApply.stdout, /PHOTO_STORAGE_DIR/);
    const offVerify = run(['--verify'], { PHOTO_STORAGE_DIR: dir }); assert.equal(offVerify.status, 1);
  }
  assert.equal(run(['--help']).status, 0);
});

// ───────────── отключение хранилища (docker compose) ─────────────
test('docker compose work: PHOTO_STORAGE_DIR отключается пустым значением в .env.work, без правки compose-файла', (t) => {
  const have = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' });
  if (have.status !== 0) return t.skip('docker compose недоступен');
  const dir = mkdtempSync(join(tmpdir(), 'compose-'));
  try {
    writeFileSync(join(dir, 'docker-compose.work.yml'), readFileSync('deploy/work/docker-compose.work.yml'));
    writeFileSync(join(dir, '.env.work'), '');
    const val = (envText: string) => {
      writeFileSync(join(dir, 'e'), `DB_PASSWORD=x\n${envText}`);
      const { PHOTO_STORAGE_DIR: _unused, ...cleanEnv } = process.env;                       // переменная оболочки перекрыла бы файл
      const r = spawnSync('docker', ['compose', '--env-file', join(dir, 'e'), '-f', join(dir, 'docker-compose.work.yml'), 'config', '--format', 'json'], { encoding: 'utf8', env: cleanEnv });
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout).services.app.environment.PHOTO_STORAGE_DIR as string;
    };
    assert.equal(val(''), '/data/media', 'по умолчанию включено');
    assert.equal(val('PHOTO_STORAGE_DIR=\n'), '', 'пустое значение отключает');
    assert.equal(val('PHOTO_STORAGE_DIR=/data/other\n'), '/data/other');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ───────────── замечание 4: откат 015 после фактического переноса ─────────────
test('откат (замечание 4): код-only — старые запросы работают на схеме 015 с перенесёнными фото; tg_file_id и позиции не менялись', async () => {
  clean(); await q('DELETE FROM photos');
  const a = await addPhoto(activeId, 'R1', 0), b = await addPhoto(activeId, 'R2', 1);
  await mirrorPending({ apply: true, fetchFile: fetcherOf({ R1: await jpeg(), R2: await jpeg(500, 500) }) });
  assert.equal((await q('SELECT count(*)::int n FROM photos WHERE storage_key IS NOT NULL'))[0].n, 2);
  // запросы старого кода (9a4906f) дословно
  const oldSel = await q(`SELECT p.tg_file_id, p.storage_key FROM photos p JOIN listings l ON l.id=p.listing_id WHERE p.id=$1`, [a]);
  assert.equal(oldSel[0].tg_file_id, 'R1');
  await q('INSERT INTO photos (listing_id, tg_file_id, position) VALUES ($1,$2,$3)', [activeId, 'R3', 2]);
  const ids = await q(`SELECT json_agg(p.id ORDER BY p.position) AS photo_ids FROM photos p WHERE p.listing_id=$1`, [activeId]);
  assert.equal(ids[0].photo_ids.length, 3);
  assert.equal((await q(`SELECT tg_file_id FROM photos WHERE listing_id=$1 ORDER BY position LIMIT 1`, [activeId]))[0].tg_file_id, 'R1');
  assert.ok(b);
});

test('откат (замечание 4): 015_down после переноса — данные Telegram целы, файлы не удаляются, повторное накатывание и перенос идемпотентны', async () => {
  clean(); await q('DELETE FROM photos');
  const a = await addPhoto(activeId, 'B1', 0), b = await addPhoto(activeId, 'B2', 1);
  const imgs = { B1: await jpeg(), B2: await jpeg(500, 500) };
  await mirrorPending({ apply: true, fetchFile: fetcherOf(imgs) });
  const onDisk = files().sort(); assert.equal(onDisk.length, 4);
  const cols = async () => (await q(`SELECT column_name FROM information_schema.columns WHERE table_name='photos' AND column_name IN ('thumb_key','sha256','thumb_sha256','mirror_attempts')`)).length;
  const downSql = readFileSync('db/rollback/015_down.sql', 'utf8');
  try {
    // защита: фото только на диске (без tg_file_id) откат блокирует и ничего не меняет
    await q(`INSERT INTO photos (listing_id, storage_key, position) VALUES ($1,'ph/1/1-aaaaaaaa-full.webp',7)`, [activeId]);
    await assert.rejects(pool.query(downSql), /только на диске/);
    assert.equal(await cols(), 4, 'схема не тронута'); assert.equal((await q('SELECT count(*)::int n FROM photos WHERE storage_key IS NOT NULL'))[0].n, 3);
    await q(`DELETE FROM photos WHERE position=7`);
    // сам откат
    await pool.query(downSql);
    assert.equal(await cols(), 0, 'новые колонки удалены');
    const rows = await q('SELECT id, tg_file_id, storage_key, position FROM photos ORDER BY id');
    assert.deepEqual(rows.map((r: any) => [r.id, r.tg_file_id, r.storage_key, r.position]), [[a, 'B1', null, 0], [b, 'B2', null, 1]], 'tg_file_id и порядок целы, ссылок на диск не осталось');
    assert.deepEqual(files().sort(), onDisk, 'файлы на диске не удалены');
    // старый код (без 015) читает фото по прежним запросам: источник — Telegram
    assert.equal((await q(`SELECT p.tg_file_id, p.storage_key FROM photos p JOIN listings l ON l.id=p.listing_id WHERE p.id=$1`, [a]))[0].tg_file_id, 'B1');
  } finally { await migrate(); }                                                              // схема возвращается при любом исходе
  assert.equal(await cols(), 4, 'повторное накатывание 015');
  const res = await mirrorPending({ apply: true, fetchFile: fetcherOf(imgs) });
  assert.equal(res.stored, 2); assert.deepEqual(files().sort(), onDisk, 'те же имена файлов — дублей нет');
  assert.equal((await mirrorPending({ apply: true, verify: true, fetchFile: fetcherOf({}) })).verify!.damaged, 0);
  botCalls = 0;
  assert.equal((await app.inject({ url: `/api/photos/${a}` })).headers['content-type'], 'image/webp'); assert.equal(botCalls, 0);
});
