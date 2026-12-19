// Импортируется ПЕРВЫМ в каждом тесте. Полностью отделяет тесты от рабочей базы:
//  - NODE_ENV=test, база берётся только из TEST_DATABASE_URL (не из .env!) и обязана оканчиваться на _test;
//  - config.ts дополнительно отказывается стартовать при NODE_ENV=test с «нетестовой» базой;
//  - тестовая база создаётся автоматически и очищается перед каждым файлом тестов (resetDb).
import pg from 'pg';

process.env.NODE_ENV = 'test';
const url = process.env.TEST_DATABASE_URL ?? 'postgres://renthub:renthub@localhost:5432/renthub_test';
const name = new URL(url).pathname.replace(/^\//, '');
if (!/_test$/.test(name)) throw new Error(`TEST_DATABASE_URL должен указывать на базу *_test, получено «${name}»`);

process.env.DATABASE_URL = url;
for (const k of ['BOT_TOKEN', 'CHANNEL_ID', 'ADMIN_TG_IDS', 'WEBHOOK_URL', 'WEBHOOK_SECRET', 'CORS_ORIGINS']) process.env[k] = '';
process.env.SITE_URL = 'https://taxirent.test';
process.env.BOT_MODE = 'polling';
process.env.BOT_REQUIRE_TERMS = '0';   // тесты бота не про согласие; его проверяет отдельный тест в bot.test.ts
process.env.AUTH_JWT_KEYS = 'test-k1:' + 'a'.repeat(40);
process.env.AUTH_REFRESH_KEY = 'r'.repeat(40);

const admin = new pg.Client({ connectionString: url.replace(/\/[^/]*$/, '/postgres') });
await admin.connect();
const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [name]);
if (!exists.rowCount) await admin.query(`CREATE DATABASE "${name}"`);
await admin.end();
