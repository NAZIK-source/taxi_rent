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

// ───────── Комплект БД + медиа (backup-set.sh / verify-backup-set.sh): реальный pg_dump и восстановление во временную БД, без Docker ─────────
const BS = new URL('../deploy/work/backup-set.sh', import.meta.url).pathname;
const VS = new URL('../deploy/work/verify-backup-set.sh', import.meta.url).pathname;
const PGENV = { PGPASSWORD: 'renthub', PGHOST: 'localhost', PGUSER: 'renthub' };
const psql = (db: string, sql: string) => spawnSync('psql', ['-q', '-At', '-d', db, '-c', sql], { env: { PATH: process.env.PATH!, ...PGENV }, encoding: 'utf8' });
const dbExists = (n: string) => psql('postgres', `SELECT 1 FROM pg_database WHERE datname='${n}'`).stdout.trim() === '1';

async function setFixture() {
  const f = await fixture(); const src = `bkset_src_${process.pid}_test`;
  spawnSync('dropdb', ['--if-exists', src], { env: { PATH: process.env.PATH!, ...PGENV } });
  assert.equal(spawnSync('createdb', [src], { env: { PATH: process.env.PATH!, ...PGENV } }).status, 0);
  assert.equal(psql(src, 'CREATE TABLE listings(id int primary key); CREATE TABLE photos(id int primary key, listing_id int references listings(id), storage_key text, sha256 text, thumb_key text, thumb_sha256 text)').status, 0);
  psql(src, 'INSERT INTO listings VALUES (1),(2),(3)');
  const lines = f.rows; // [full, thumb] × 3
  for (let i = 0; i < 3; i++) { const [fk, fs] = lines[i * 2].split(' '), [tk, ts] = lines[i * 2 + 1].split(' '); psql(src, `INSERT INTO photos VALUES (${i + 1}, ${i + 1}, '${fk}', '${fs}', '${tk}', '${ts}')`); }
  const out = mkdtempSync(join(tmpdir(), 'sets-'));
  const env = { ...PGENV, MEDIA_DIR: f.media, BACKUP_DIR: out, DB_DUMP_CMD: `pg_dump -U renthub ${src}`, DB_EXEC: '', DB_USER: 'renthub' };
  const done = () => { spawnSync('dropdb', ['--if-exists', src], { env: { PATH: process.env.PATH!, ...PGENV } }); rmSync(f.media, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); };
  return { ...f, src, out, env, done };
}
const setDir = (out: string) => join(out, readdirSync(out).filter((x) => x.startsWith('set-')).sort().pop()!);

test('M5: комплект: один каталог (БД+медиа), проверка из ОДНОГО комплекта: восстановление во временную БД, она удалена, рабочая БД не тронута', async () => {
  const s = await setFixture();
  try {
    const b = run(BS, s.env); assert.equal(b.status, 0, b.stdout + b.stderr);
    const d = setDir(s.out); const names = readdirSync(d).sort();
    assert.deepEqual(names, ['SET.info', 'SET.sha256', 'db.sql.gz', 'media.manifest', 'media.meta', 'media.tar.gz', 'media.tar.gz.sha256']);
    assert.equal(readdirSync(s.out).filter((x) => !x.startsWith('set-')).length, 0, 'ничего вне каталога комплекта');
    const info = readFileSync(join(d, 'SET.info'), 'utf8'); assert.match(info, /db_dump_started=/); assert.match(info, /media_archive_started=/);
    const scratch = `restore_check_m5_${process.pid}`;
    const v = run(VS, { ...s.env, SCRATCH_DB: scratch }, [d]); assert.equal(v.status, 0, v.stdout + v.stderr);
    assert.match(v.stdout, /хэши всех файлов комплекта: ок/); assert.match(v.stdout, /дамп восстановлен/); assert.match(v.stdout, /объявлений\|фото\): 3\|3/); assert.match(v.stdout, /ВОССТАНОВЛЕНИЕ ПРОВЕРЕНО/);
    assert.equal(dbExists(scratch), false, 'временная БД удалена');
    assert.equal(psql(s.src, 'SELECT count(*) FROM photos').stdout.trim(), '3', 'исходная БД не тронута');
    assert.equal(run(VS, { ...s.env, SCRATCH_DB: scratch }).status, 0, 'без аргумента берётся самый свежий комплект');
  } finally { s.done(); }
});

test('M6: комплект: порча любого файла комплекта, пропавшее фото, дамп без таблицы — обнаруживаются; неполный комплект не остаётся', async () => {
  const s = await setFixture();
  try {
    assert.equal(run(BS, s.env).status, 0); const d = setDir(s.out);
    const scratch = `restore_check_m6_${process.pid}`; const env = { ...s.env, SCRATCH_DB: scratch };
    appendFileSync(join(d, 'media.tar.gz'), 'x');
    let v = run(VS, env, [d]); assert.equal(v.status, 1); assert.match(v.stdout, /комплект повреждён/); assert.equal(dbExists(scratch), false);
    // фото есть в дампе, но файла нет в медиа на момент копирования
    rmSync(s.out, { recursive: true, force: true }); mkdirSync(s.out);
    rmSync(join(s.media, 'ph/2'), { recursive: true });
    assert.equal(run(BS, s.env).status, 0, 'копия создаётся (она не знает о потере)');
    v = run(VS, env, [setDir(s.out)]); assert.equal(v.status, 1, 'но проверка из того же комплекта обнаруживает потерю'); assert.match(v.stdout, /нет в копии: ph\/2\//); assert.equal(dbExists(scratch), false);
    // дамп без таблицы photos → комплект не создаётся и каталог не остаётся
    const out2 = mkdtempSync(join(tmpdir(), 'sets2-')); const bad = run(BS, { ...s.env, BACKUP_DIR: out2, DB_DUMP_CMD: 'echo -- empty' });
    assert.equal(bad.status, 1); assert.equal(readdirSync(out2).length, 0, 'неполный комплект удалён'); rmSync(out2, { recursive: true, force: true });
    const bad2 = run(BS, { ...s.env, BACKUP_DIR: out2, DB_DUMP_CMD: 'exit 3' }); assert.notEqual(bad2.status, 0); assert.equal(readdirSync(out2).length, 0); rmSync(out2, { recursive: true, force: true });
    // защита имени временной БД
    assert.equal(run(VS, { ...s.env, SCRATCH_DB: 'taxirent_work' }, [setDir(s.out)]).status, 2);
  } finally { s.done(); }
});

test('M7: согласованность: фото, добавленное ПОСЛЕ дампа, но до архива, не ломает проверку; ротация хранит KEEP комплектов', async () => {
  const s = await setFixture();
  try {
    // «гонка»: после снятия дампа (команда дампа сама подкладывает новый файл — как загрузка во время копирования) медиа получает лишний файл
    const extra = join(s.media, 'ph/7'); mkdirSync(extra, { recursive: true });
    const dump = `pg_dump -U renthub ${s.src}; echo X > ${extra}/7-cafebabe-full.webp`;
    assert.equal(run(BS, { ...s.env, DB_DUMP_CMD: dump }).status, 0);
    const v = run(VS, { ...s.env, SCRATCH_DB: `restore_check_m7_${process.pid}` }, [setDir(s.out)]);
    assert.equal(v.status, 1, 'файл не WebP в медиа ловится, но НЕ как отсутствие фото из БД'); assert.doesNotMatch(v.stdout, /нет в копии/);
    rmSync(join(extra, '7-cafebabe-full.webp')); await new Promise((r) => setTimeout(r, 1100));
    for (let i = 0; i < 3; i++) { const rr = run(BS, { ...s.env, KEEP: '2' }); assert.equal(rr.status, 0, rr.stdout + rr.stderr); await new Promise((r) => setTimeout(r, 1100)); }
    assert.equal(readdirSync(s.out).filter((x) => x.startsWith('set-')).length, 2);
    assert.equal(run(BS, { ...s.env, KEEP: '1' }).status, 2);
  } finally { s.done(); }
});

// ───────── Сбой rsync не должен стоить исправной локальной копии ─────────
const stubRsync = (code: number) => { const d = mkdtempSync(join(tmpdir(), 'rs-')); writeFileSync(join(d, 'rsync'), `#!/bin/sh\necho "rsync: connection unexpectedly closed" >&2\nexit ${code}\n`, { mode: 0o755 }); return d; };
const withStub = (env: Record<string, string>, d: string) => ({ ...env, PATH: `${d}:${process.env.PATH}` });

test('M8: комплект: rsync не удался — код 3, локальный комплект ЦЕЛ, проверка восстановления проходит, ротация не удаляет старые', async () => {
  const s = await setFixture(); const stub = stubRsync(23);
  try {
    assert.equal(run(BS, s.env).status, 0); await new Promise((r) => setTimeout(r, 1100));          // исправный старый комплект
    const before = readdirSync(s.out).filter((x) => x.startsWith('set-'));
    const r = run(BS, withStub({ ...s.env, MEDIA_BACKUP_RSYNC: 'user@host:/b/', KEEP: '2' }, stub));
    assert.equal(r.status, 3, r.stdout + r.stderr); assert.match(r.stdout, /ЦЕЛ и сохранён/);
    const sets = readdirSync(s.out).filter((x) => x.startsWith('set-')).sort();
    assert.equal(sets.length, before.length + 1, 'новый комплект на месте, старый не удалён');
    const v = run(VS, { ...s.env, SCRATCH_DB: `restore_check_m8_${process.pid}` }, [setDir(s.out)]);
    assert.equal(v.status, 0, v.stdout + v.stderr);
  } finally { s.done(); rmSync(stub, { recursive: true, force: true }); }
});

test('M9: копия медиа: rsync не удался — код 3, архив и служебные файлы остались, старые копии не ротируются; без сбоя ротация работает', async () => {
  const f = await fixture(); const stub = stubRsync(12);
  try {
    for (let i = 0; i < 3; i++) { assert.equal(run(BK, { ...f.env, KEEP: '2' }).status, 0); await new Promise((r) => setTimeout(r, 1100)); }
    assert.equal(readdirSync(f.backups).filter((x) => x.endsWith('.tar.gz')).length, 2);
    const r = run(BK, withStub({ ...f.env, MEDIA_BACKUP_RSYNC: 'user@host:/b/', KEEP: '2' }, stub));
    assert.equal(r.status, 3, r.stdout + r.stderr); assert.match(r.stdout, /ЦЕЛА и сохранена/);
    const arch = readdirSync(f.backups).filter((x) => x.endsWith('.tar.gz'));
    assert.equal(arch.length, 3, 'новая копия сохранена, ротация пропущена');
    for (const a of arch) { const b = a.slice(0, -7); for (const ext of ['.tar.gz', '.tar.gz.sha256', '.manifest', '.meta']) assert.ok(existsSync(join(f.backups, b + ext)), b + ext); }
  } finally { rmSync(f.media, { recursive: true, force: true }); rmSync(f.backups, { recursive: true, force: true }); rmSync(stub, { recursive: true, force: true }); }
});
