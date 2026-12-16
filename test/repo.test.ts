import './env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

const sh = (cmd: string, env: Record<string, string> = {}) =>
  spawnSync('bash', ['-c', cmd], { encoding: 'utf8', env: { PATH: process.env.PATH!, ...env } });
const ignored = (p: string) => spawnSync('git', ['check-ignore', '-q', p]).status === 0;

test('.gitignore: секреты и бэкапы исключены, шаблоны — нет', () => {
  for (const p of ['.env', '.env.production', '.env.staging', '.env.local', 'backups/taxirent-1.dump', 'backups/x/y.sql', 'any.dump', 'node_modules/x', 'dist/a.js']) {
    assert.ok(ignored(p), `${p} должен игнорироваться`);
  }
  for (const p of ['.env.example', '.env.production.example']) assert.ok(!ignored(p), `${p} не должен игнорироваться`);
});

test('Git не отслеживает секреты, дампы и сборку', () => {
  const files = spawnSync('git', ['ls-files'], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
  const bad = files.filter((f) => /^\.env($|\.)/.test(f) && !/\.example$/.test(f) || /^backups\//.test(f) || /\.dump$/.test(f) || /^dist\//.test(f) || /^node_modules\//.test(f));
  assert.deepEqual(bad, []);
});

test('verify-restore.sh сохраняет параметры подключения (SSL и др.) для служебной и временной БД', () => {
  const run = (url: string) => sh('bash scripts/verify-restore.sh x', { DATABASE_URL: url, VERIFY_DRY_URLS: '1' }).stdout.trim().split('\n');
  const [a1, t1] = run('postgres://u:p@h:5432/taxirent?sslmode=require');
  assert.equal(a1, 'postgres://u:p@h:5432/postgres?sslmode=require');
  assert.match(t1, /^postgres:\/\/u:p@h:5432\/restore_check_\d+_\d+\?sslmode=require$/);
  const [a2, t2] = run('postgresql://u:p%2Fx@h/taxirent?sslmode=verify-full&sslrootcert=/etc/ca.pem&connect_timeout=5');
  assert.equal(a2, 'postgresql://u:p%2Fx@h/postgres?sslmode=verify-full&sslrootcert=/etc/ca.pem&connect_timeout=5');
  assert.ok(t2.endsWith('?sslmode=verify-full&sslrootcert=/etc/ca.pem&connect_timeout=5'));
  const [a3, t3] = run('postgres://u:p@h:5432/taxirent');
  assert.equal(a3, 'postgres://u:p@h:5432/postgres');
  assert.ok(!t3.includes('?'));
});

test('backup → verify-restore по SSL (sslmode=require) на реальной тестовой БД', () => {
  const base = process.env.DATABASE_URL!; // *_test
  const url = base + '?sslmode=require';
  const dir = spawnSync('mktemp', ['-d'], { encoding: 'utf8' }).stdout.trim();
  const b = sh(`BACKUP_DIR=${dir} bash scripts/backup.sh`, { DATABASE_URL: url });
  assert.equal(b.status, 0, b.stderr);
  const file = b.stdout.trim().split('\n').at(-1)!;
  const v = sh(`bash scripts/verify-restore.sh ${file}`, { DATABASE_URL: url });
  assert.equal(v.status, 0, v.stdout + v.stderr);
  assert.match(v.stdout, /^OK:/m);
  sh(`rm -rf ${dir}`);
});
