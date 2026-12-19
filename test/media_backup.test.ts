import './env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import sharp from 'sharp';

const BK = new URL('../deploy/work/backup-media.sh', import.meta.url).pathname;
const VR = new URL('../deploy/work/verify-media-restore.sh', import.meta.url).pathname;
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const run = (script: string, env: Record<string, string>, args: string[] = []) =>
  spawnSync('bash', [script, ...args], { env: { PATH: process.env.PATH!, ...env }, encoding: 'utf8' });

async function fixture() {
  const media = mkdtempSync(join(tmpdir(), 'media-')), backups = mkdtempSync(join(tmpdir(), 'bk-')), db = join(backups, 'db.txt');
  const rows: string[] = [];
  for (let i = 1; i <= 3; i++) {
    const full = await sharp({ create: { width: 64, height: 48, channels: 3, background: { r: i * 60, g: 10, b: 10 } } }).webp().toBuffer();
    const thumb = await sharp({ create: { width: 32, height: 24, channels: 3, background: { r: i * 60, g: 90, b: 10 } } }).webp().toBuffer();
    const d = join(media, 'ph', String(i)); mkdirSync(d, { recursive: true });
    const fk = `ph/${i}/${i}-${sha(full).slice(0, 8)}-full.webp`, tk = `ph/${i}/${i}-${sha(full).slice(0, 8)}-thumb.webp`;
    writeFileSync(join(media, fk), full); writeFileSync(join(media, tk), thumb);
    rows.push(`${fk} ${sha(full)}`, `${tk} ${sha(thumb)}`);
  }
  mkdirSync(join(media, 'st', '1'), { recursive: true }); writeFileSync(join(media, 'st/1/9-aaaaaaaa-full.webp'), 'temp');
  writeFileSync(join(media, 'ph/1/1-x.tmp'), 'partial');
  writeFileSync(db, rows.join('\n') + '\n');
  return { media, backups, db, rows, env: { MEDIA_DIR: media, BACKUP_DIR: backups, DB_LIST_CMD: `cat ${db}` } };
}
const archive = (b: string) => readdirSync(b).find((f) => f.endsWith('.tar.gz'))!;

test('M1: копия: только ph/, без st/ и .tmp; архив, хэш, манифест; проверка восстановления проходит', async () => {
  const f = await fixture();
  const r = run(BK, f.env); assert.equal(r.status, 0, r.stderr + r.stdout); assert.match(r.stdout, /файлов: 6/); assert.match(r.stdout, /независимая копия не настроена/);
  const a = archive(f.backups); for (const ext of ['.sha256', '']) assert.ok(existsSync(join(f.backups, a + ext)));
  const man = readFileSync(join(f.backups, a.replace('.tar.gz', '.manifest')), 'utf8'); assert.equal(man.trim().split('\n').length, 6); assert.ok(!man.includes('st/') && !man.includes('.tmp'));
  const v = run(VR, f.env); assert.equal(v.status, 0, v.stdout + v.stderr); assert.match(v.stdout, /ВОССТАНОВЛЕНИЕ ПРОВЕРЕНО/); assert.match(v.stdout, /5\. фото из БД \(6 файлов\)/);
  assert.equal(readFileSync(join(f.media, 'ph/1/1-x.tmp'), 'utf8'), 'partial', 'исходный каталог не тронут');
});

test('M2: проверка ловит: пропавший файл БД, неверный хэш в БД, повреждённый архив', async () => {
  const f = await fixture(); assert.equal(run(BK, f.env).status, 0);
  const good = readFileSync(f.db, 'utf8');
  writeFileSync(f.db, good + `ph/9/9-deadbeef-full.webp ${'a'.repeat(64)}\n`);
  let v = run(VR, f.env); assert.equal(v.status, 1); assert.match(v.stdout, /нет в копии: ph\/9\/9-deadbeef-full\.webp/);
  writeFileSync(f.db, good.replace(/^(\S+) [0-9a-f]{64}/, `$1 ${'b'.repeat(64)}`));
  v = run(VR, f.env); assert.equal(v.status, 1); assert.match(v.stdout, /хэш отличается от БД/);
  writeFileSync(f.db, good); assert.equal(run(VR, f.env).status, 0, 'исходное состояние проходит');
  appendFileSync(join(f.backups, archive(f.backups)), 'x');                          // порча архива
  v = run(VR, f.env); assert.equal(v.status, 1); assert.match(v.stdout + v.stderr, /хэш архива не совпал/);
});

test('M3: параметры, ротация, служебные файлы, формат .meta, отсутствие копии', async () => {
  const f = await fixture();
  assert.equal(run(BK, { ...f.env, KEEP: '1' }).status, 2, 'KEEP < 2 отклоняется');
  assert.equal(run(BK, { ...f.env, MEDIA_DIR: join(f.media, 'нет') }).status, 1);
  for (let i = 0; i < 3; i++) { assert.equal(run(BK, { ...f.env, KEEP: '2' }).status, 0); await new Promise((r) => setTimeout(r, 1100)); }
  assert.equal(readdirSync(f.backups).filter((x) => x.endsWith('.tar.gz')).length, 2, 'хранится KEEP наборов');
  assert.equal(readdirSync(f.backups).filter((x) => x.endsWith('.manifest')).length, 2, 'служебные файлы удалены вместе с архивом');
  assert.equal(run(VR, { ...f.env, BACKUP_DIR: mkdtempSync(join(tmpdir(), 'empty-')) }).status, 1, 'нет копии — ошибка');
  const meta = readFileSync(join(f.backups, archive(f.backups).replace('.tar.gz', '.meta')), 'utf8'); assert.match(meta, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\n$/);
  rmSync(f.media, { recursive: true, force: true });
});

test('M4: файл не в формате WebP внутри копии обнаруживается', async () => {
  const f = await fixture();
  writeFileSync(join(f.media, 'ph/1/2-ffffffff-full.webp'), 'JPEG-ИЛИ-ЧТО-УГОДНО-НЕ-WEBP');
  assert.equal(run(BK, f.env).status, 0);
  const v = run(VR, f.env); assert.equal(v.status, 1); assert.match(v.stdout, /не WebP: ph\/1\/2-ffffffff-full\.webp/); assert.match(v.stdout, /файлов не WebP: 1/);
});
