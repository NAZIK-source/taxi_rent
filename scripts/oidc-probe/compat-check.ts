/**
 * Проверка: OIDC добавляется без изменения существующих пользователей, Telegram identities и сессий.
 *   npx tsx --env-file=.env.oidc-test scripts/oidc-probe/compat-check.ts
 * В ОДНОЙ транзакции с ROLLBACK (миграции 010 НЕ создаются и не применяются):
 *   1) снимает контрольные суммы users / auth_identities / auth_sessions / user_roles;
 *   2) расширяет CHECK auth_sessions.auth_method значением 'telegram_oidc' (так будет выглядеть будущая миграция);
 *   3) убеждается, что все существующие строки проходят новое ограничение, а суммы не изменились;
 *   4) откатывает транзакцию и проверяет, что исходное ограничение на месте.
 */
import pg from 'pg';
import { cfg, assertTestDb } from './common.js';

if (!cfg.dbUrl) { console.error('OIDC_TEST_DATABASE_URL не задан'); process.exit(2); }
assertTestDb(cfg.dbUrl);
const c = new pg.Client({ connectionString: cfg.dbUrl }); await c.connect();
const TABLES = ['users', 'auth_identities', 'auth_sessions', 'user_roles'];
const sums = async () => { const o: Record<string, { n: number; h: string }> = {}; for (const t of TABLES) o[t] = (await c.query(`SELECT count(*)::int n, coalesce(md5(string_agg(x::text, '|' ORDER BY x::text)),'') h FROM ${t} x`)).rows[0]; return o; };
const conDef = async () => (await c.query(`SELECT pg_get_constraintdef(oid) d, conname FROM pg_constraint WHERE conrelid='auth_sessions'::regclass AND contype='c' AND pg_get_constraintdef(oid) LIKE '%auth_method%'`)).rows[0];
let ok = true; const say = (b: boolean, m: string) => { ok &&= b; console.log(`${b ? 'OK  ' : 'FAIL'} ${m}`); };

const before = await sums(), con = await conDef();
console.log('до:', JSON.stringify(before)); console.log('CHECK:', con.conname, con.d);
await c.query('BEGIN');
try {
  await c.query(`ALTER TABLE auth_sessions DROP CONSTRAINT ${con.conname}`);
  await c.query(`ALTER TABLE auth_sessions ADD CONSTRAINT ${con.conname} CHECK (auth_method IN ('telegram_bot','telegram_widget','telegram_miniapp','telegram_oidc'))`);   // валидирует ВСЕ существующие строки
  say(true, 'расширенный CHECK принял все существующие сессии');
  const mid = await sums();
  for (const t of TABLES) say(mid[t].n === before[t].n && mid[t].h === before[t].h, `${t}: данные не изменились (${mid[t].n} строк)`);
  // identity для OIDC — тот же provider='telegram', изменений схемы auth_identities не требуется
  say((await c.query(`SELECT 1 FROM pg_constraint WHERE conrelid='auth_identities'::regclass AND pg_get_constraintdef(oid) LIKE '%telegram%[1-9]%'`)).rowCount! >= 1, "auth_identities: CHECK формата telegram-uid уже есть, новый provider не нужен");
} finally { await c.query('ROLLBACK'); }
const after = await sums(), con2 = await conDef();
say(con2.d === con.d, 'после ROLLBACK ограничение исходное (миграция не применялась)');
for (const t of TABLES) say(after[t].h === before[t].h, `${t}: после ROLLBACK без изменений`);
say((await c.query(`SELECT 1 FROM schema_migrations WHERE name LIKE '010%'`)).rowCount === 0, 'миграции 010 в БД нет');
await c.end(); process.exit(ok ? 0 : 1);
