import './env.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';

// Воспроизводит перенос на ИЗОЛИРОВАННОЙ копии: схема 001–003 с «старыми» данными -> миграции 004–006 -> повтор -> откат -> повтор.
const base = process.env.DATABASE_URL!.replace(/\/[^/]*$/, '');
const url = (n: string) => `${base}/${n}`;
const oldDir = mkdtempSync(join(tmpdir(), 'mig-old-'));
for (const f of ['001_init.sql', '002_taxirent.sql', '003_stability.sql']) copyFileSync(join('db/migrations', f), join(oldDir, f));
const migrate = (db: string, dir?: string) => spawnSync('node', ['--import', 'tsx', '-e', `import('./src/migrate.ts').then(async m=>{await m.migrate(${dir ? JSON.stringify(dir) : ''});(await import('./src/db.ts')).pool.end()}).catch(e=>{console.error(e.message);process.exit(1)})`],
  { env: { PATH: process.env.PATH!, NODE_ENV: 'test', DATABASE_URL: url(db) }, encoding: 'utf8' });
const dbs = ['auth_legacy_test', 'auth_legacy_dirty_test'];

async function fresh(name: string) {
  const a = new pg.Client({ connectionString: `${base}/postgres` }); await a.connect();
  await a.query(`DROP DATABASE IF EXISTS "${name}"`); await a.query(`CREATE DATABASE "${name}"`); await a.end();
  assert.equal(migrate(name, oldDir).status, 0);
  const c = new pg.Client({ connectionString: url(name) }); await c.connect();
  return c;
}
const seed = async (c: pg.Client) => {
  const sql = `
  INSERT INTO users (id, role, name, phone, is_blocked) OVERRIDING SYSTEM VALUE VALUES
   (1,'renter','R',NULL,false),(2,'owner','O2',NULL,false),(3,'owner','O0',NULL,false),(4,'company','C0',NULL,false),(5,'company','C1',NULL,false),
   (6,'admin','A1',NULL,false),(7,'admin','A2',NULL,false),(8,'owner','B',NULL,true),(9,'renter','RP','+77010000009',false),(10,'owner','NoTg',NULL,false);
  INSERT INTO telegram_accounts (user_id, tg_id) VALUES (1,101),(2,102),(3,103),(4,104),(5,105),(6,106),(7,107),(8,108),(9,109);
  INSERT INTO listings (owner_id, category_id, city_id, title, price_day, status)
   SELECT o, (SELECT id FROM categories WHERE slug='cars'), (SELECT id FROM cities WHERE slug='almaty'), 't', 1000, 'active' FROM (VALUES (2),(2),(5),(7),(8)) v(o);
  INSERT INTO api_tokens (user_id, token_hash) VALUES (6,'h6'),(7,'h7');
  INSERT INTO users (id, role) OVERRIDING SYSTEM VALUE SELECT 1000+g, 'owner' FROM generate_series(1,1500) g;
  INSERT INTO telegram_accounts (user_id, tg_id) SELECT 1000+g, 900000+g FROM generate_series(1,1500) g;
  SELECT setval(pg_get_serial_sequence('users','id'), 10000);`;
  await c.query(sql);
};
const sums = async (c: pg.Client) => {
  const o: Record<string, string> = {};
  for (const t of ['users', 'telegram_accounts', 'listings', 'api_tokens']) o[t] = (await c.query(`SELECT md5(string_agg((to_jsonb(x) - 'prospect_id' - 'prepared_by' - 'section' - 'price_hour' - 'price_shift' - 'price_trip' - 'is_test')::text, '|' ORDER BY (to_jsonb(x) - 'prospect_id' - 'prepared_by' - 'section' - 'price_hour' - 'price_shift' - 'price_trip')::text)) m FROM ${t} x`)).rows[0].m;
  return o;
};
const runFile = async (c: pg.Client, f: string) => { await c.query('BEGIN'); try { await c.query(readFileSync(f, 'utf8')); await c.query('COMMIT'); } catch (e) { await c.query('ROLLBACK'); throw e; } };
const newTables = "('user_roles','auth_identities','auth_sessions','refresh_tokens','auth_challenges','telegram_auth_replay','auth_throttle','auth_passwords')";

after(async () => {
  const a = new pg.Client({ connectionString: `${base}/postgres` }); await a.connect();
  for (const n of dbs) await a.query(`DROP DATABASE IF EXISTS "${n}"`);
  await a.end();
});

test('перенос старых ролей/Telegram: соответствие, повторное применение, откат без потерь, повторное накатывание', async () => {
  const c = await fresh('auth_legacy_test');
  try {
    await seed(c);
    const before = await sums(c);
    assert.equal(migrate('auth_legacy_test').status, 0, 'применение 004–007');
    assert.deepEqual(await sums(c), before, 'старые таблицы не изменены миграцией');

    const roles = Object.fromEntries((await c.query(`SELECT user_id, string_agg(role, ',' ORDER BY role) r FROM user_roles WHERE user_id<=10 GROUP BY 1`)).rows.map((r) => [r.user_id, r.r]));
    assert.deepEqual(roles, { 1: 'user', 2: 'landlord,user', 3: 'user', 4: 'landlord,user', 5: 'landlord,user', 6: 'admin,user', 7: 'admin,landlord,user', 8: 'landlord,user', 9: 'user', 10: 'user' });
    assert.equal((await c.query(`SELECT count(*)::int n FROM user_roles WHERE role='landlord' AND user_id>1000`)).rows[0].n, 0, '1500 владельцев без объявлений НЕ стали landlord');
    assert.equal((await c.query(`SELECT count(*)::int n FROM user_roles WHERE role='moderator'`)).rows[0].n, 0);
    const n = (await c.query(`SELECT (SELECT count(*) FROM users)::int u, (SELECT count(*) FROM user_roles WHERE role='user')::int ur, (SELECT count(*) FROM telegram_accounts)::int t,
      (SELECT count(*) FROM auth_identities WHERE provider='telegram')::int i, (SELECT count(*) FROM auth_identities WHERE provider='phone')::int ph`)).rows[0];
    assert.deepEqual(n, { u: 1510, ur: 1510, t: 1509, i: 1509, ph: 0 });
    assert.equal((await c.query(`SELECT count(*)::int n FROM telegram_accounts t JOIN auth_identities i ON i.provider='telegram' AND i.provider_uid=t.tg_id::text AND i.user_id=t.user_id`)).rows[0].n, 1509);

    assert.equal(migrate('auth_legacy_test').status, 0, 'повторный запуск раннера');
    for (const f of ['004_auth_roles_identities', '005_auth_sessions', '006_auth_challenges', '008_auth_challenge_session', '009_auth_challenge_context']) await runFile(c, `db/migrations/${f}.sql`); // повторное исполнение SQL
    assert.equal((await c.query(`SELECT count(*)::int n FROM user_roles`)).rows[0].n, 1517 /* 1510 user + 5 landlord (2,4,5,7,8) + 2 admin (6,7) */, 'повторное исполнение не плодит строки');

    // данные 011/012 (фото и контакты) до отката
    await c.query(`INSERT INTO user_avatars (user_id, content_type, data, version) VALUES (1,'image/webp','\\x52494646','0123456789abcdef')`);
    await c.query(`INSERT INTO user_contacts (user_id, phone, source) VALUES (1,'+77001234567','web_registration')`);
    await c.query(`INSERT INTO web_registrations (user_id) VALUES (2)`);
    // откат
    for (const f of ['025', '024', '023', '022', '021', '020', '019', '018', '017', '016', '015', '014', '013', '012', '011', '009', '008', '007', '006', '005', '004']) await runFile(c, `db/rollback/${f}_down.sql`);
    assert.equal((await c.query(`SELECT count(*)::int n FROM pg_tables WHERE schemaname='public' AND tablename IN ${newTables}`)).rows[0].n, 0);
    assert.deepEqual((await c.query(`SELECT name FROM schema_migrations ORDER BY name`)).rows.map((r) => r.name), ['001_init.sql', '002_taxirent.sql', '003_stability.sql']);
    assert.equal((await c.query(`SELECT count(*)::int n FROM user_avatars`)).rows[0].n, 1, 'откат 011 не удаляет фото');
    assert.equal((await c.query(`SELECT phone FROM user_contacts WHERE user_id=1`)).rows[0].phone, '+77001234567', 'откат 012 не удаляет контакты');
    assert.equal((await c.query(`SELECT count(*)::int n FROM web_registrations`)).rows[0].n, 1, 'откат 012 не удаляет признак регистрации');
    assert.deepEqual(await sums(c), before, 'после отката данные идентичны исходным');
    assert.equal((await c.query(`INSERT INTO users (name) VALUES ('legacy-after-rollback') RETURNING id`)).rowCount, 1, 'старый код работает без новых таблиц');

    // повторное накатывание после отката
    assert.equal(migrate('auth_legacy_test').status, 0);
    assert.equal((await c.query(`SELECT count(*)::int n FROM auth_identities`)).rows[0].n, 1509);
    assert.equal((await c.query(`SELECT count(*)::int n FROM user_avatars`)).rows[0].n + (await c.query(`SELECT count(*)::int n FROM user_contacts`)).rows[0].n, 2, 'повторное накатывание 011/012 не затёрло данные');
    assert.equal((await c.query(`SELECT string_agg(role, ',' ORDER BY role) r FROM user_roles WHERE user_id=7`)).rows[0].r, 'admin,landlord,user');
  } finally { await c.end(); }
});

test('аварийный перенос: дубль Telegram у одного пользователя прерывает миграцию целиком, ничего не остаётся', async () => {
  const c = await fresh('auth_legacy_dirty_test');
  try {
    await c.query(`INSERT INTO users (id, role) OVERRIDING SYSTEM VALUE VALUES (1,'owner'),(2,'owner')`);
    await c.query(`INSERT INTO telegram_accounts (user_id, tg_id) VALUES (1,501),(1,502),(2,503)`); // два Telegram у одного аккаунта
    const before = await sums(c);
    const r = migrate('auth_legacy_dirty_test');
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /не перенесено/);
    assert.equal((await c.query(`SELECT count(*)::int n FROM pg_tables WHERE schemaname='public' AND tablename IN ${newTables}`)).rows[0].n, 0, 'новые таблицы не созданы');
    assert.equal((await c.query(`SELECT count(*)::int n FROM schema_migrations WHERE name LIKE '004%'`)).rows[0].n, 0);
    assert.deepEqual(await sums(c), before);
  } finally { await c.end(); }
});

