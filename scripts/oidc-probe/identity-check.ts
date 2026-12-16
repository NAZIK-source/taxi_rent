/**
 * Только чтение. Принимает Telegram ID (claim id из отчёта пробы) и показывает, как он ляжет в существующую модель:
 *   npx tsx --env-file=.env.oidc-test scripts/oidc-probe/identity-check.ts <id>
 * Проверяет: формат uid, есть ли такая identity в auth_identities, чей это аккаунт, блокировки, роли; считает, что вход через OIDC
 * использовал бы тот же resolveTelegramUser (provider='telegram', provider_uid=String(id)) и НЕ создал ничего нового для существующего пользователя.
 * Данные на выходе маскируются (имя не выводится). Работает только с БД *_test / *_audit.
 */
import pg from 'pg';
import { cfg, assertTestDb } from './common.js';

const id = process.argv[2];
if (!id || !/^[1-9][0-9]{0,18}$/.test(id)) { console.error('Использование: identity-check.ts <telegram id>'); process.exit(2); }
if (!cfg.dbUrl) { console.error('OIDC_TEST_DATABASE_URL не задан'); process.exit(2); }
assertTestDb(cfg.dbUrl);
const c = new pg.Client({ connectionString: cfg.dbUrl }); await c.connect();
await c.query('BEGIN READ ONLY');
const ident = (await c.query(`SELECT i.id, i.user_id, i.verified_at IS NOT NULL verified, i.verified_via FROM auth_identities i WHERE provider='telegram' AND provider_uid=$1`, [id])).rows[0];
console.log('Telegram uid:', id, '| формат CHECK: OK');
if (!ident) console.log('auth_identities: записи нет → при входе resolveTelegramUser создаст НОВОГО пользователя (только после подтверждения; для OIDC — сразу после проверки id_token)');
else {
  const u = (await c.query(`SELECT u.id, u.is_blocked blocked FROM users u WHERE u.id=$1`, [ident.user_id])).rows[0];
  const roles = (await c.query(`SELECT role FROM user_roles WHERE user_id=$1 ORDER BY role`, [ident.user_id])).rows.map((r) => r.role);
  const n = (await c.query(`SELECT count(*)::int n FROM auth_sessions WHERE user_id=$1 AND revoked_at IS NULL`, [ident.user_id])).rows[0].n;
  console.log(`auth_identities: найдена (identity #${ident.id}, user #${ident.user_id}, verified=${ident.verified}, via=${ident.verified_via})`);
  console.log(`аккаунт: blocked=${u?.blocked}; роли=[${roles.join(',')}]; активных сессий=${n}`);
  console.log('Вход по OIDC дал бы СУЩЕСТВУЮЩИЙ аккаунт, новая identity/пользователь не создаётся.');
}
const sub = process.argv[3];
if (sub) console.log(`Если бы uid взяли из sub («${sub}»): ${(await c.query(`SELECT 1 FROM auth_identities WHERE provider='telegram' AND provider_uid=$1`, [sub])).rowCount ? 'совпало бы с ЧУЖОЙ записью!' : 'записи нет (создался бы дубликат-аккаунт)'}`);
await c.query('ROLLBACK'); await c.end();
