import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

// Загружаем config.ts в отдельном процессе с заданным окружением (как делает security.test.ts) и смотрим, что он принял.
const load = (env: Record<string, string>) => {
  const r = spawnSync('node', ['--import', 'tsx', '-e',
    "import('./src/config.ts').then(m=>{const c=m.config;console.log('LOADED '+JSON.stringify({apiOnly:c.apiOnly,t:c.botToken,u:c.botUsername,ch:c.channelId,isProd:c.isProd}))})"], {
    env: { PATH: process.env.PATH!, DOTENV_CONFIG_PATH: '/nonexistent', ...env }, encoding: 'utf8',
  });
  const m = /LOADED (\{.*\})/.exec(r.stdout);
  return { ok: r.status === 0 && !!m, cfg: m ? JSON.parse(m[1]) : null, err: r.stdout + r.stderr };
};
const SECRETS = { AUTH_JWT_KEYS: 'k1:' + 'a'.repeat(40), AUTH_REFRESH_KEY: 'r'.repeat(40) };
const PROD = { NODE_ENV: 'production', DATABASE_URL: 'postgres://u:longstrongpass1@db:5432/taxirent_work', SITE_URL: 'https://taxirent.kz', ...SECRETS };
const TG = { BOT_TOKEN: '111:FAKE', BOT_USERNAME: 'TaxiRent_kz_bot', CHANNEL_ID: '@TaxiRent_kz', BOT_MODE: 'webhook', WEBHOOK_URL: 'https://taxirent.kz/telegram/webhook', WEBHOOK_SECRET: 'w'.repeat(24) };

test('обычный production принимает полный набор секретов, apiOnly выключен', () => {
  const r = load({ ...PROD, ...TG });
  assert.ok(r.ok, r.err);
  assert.equal(r.cfg.apiOnly, false);
  assert.equal(r.cfg.t, '111:FAKE');
});

test('обычный production по-прежнему требует Telegram: без токена, имени бота, канала, webhook-секрета — отказ', () => {
  for (const drop of ['BOT_TOKEN', 'BOT_USERNAME', 'CHANNEL_ID', 'WEBHOOK_SECRET'] as const) {
    const env: Record<string, string> = { ...PROD, ...TG }; delete env[drop];
    const r = load(env);
    assert.equal(r.ok, false, `без ${drop} production не должен стартовать`);
  }
  assert.equal(load({ ...PROD, ...TG, WEBHOOK_URL: 'http://taxirent.kz/x' }).ok, false, 'webhook только по https');
});

test('API_ONLY=true в production: токен, бот, канал и webhook не требуются', () => {
  const r = load({ ...PROD, API_ONLY: 'true' });
  assert.ok(r.ok, r.err);
  assert.deepEqual(r.cfg, { apiOnly: true, t: '', u: '', ch: '', isProd: true });
  const w = load({ ...PROD, API_ONLY: 'true', BOT_MODE: 'webhook' });   // режим webhook без WEBHOOK_URL/секрета — в API_ONLY не проверяется
  assert.ok(w.ok, w.err);
});

test('API_ONLY=true игнорирует токен и канал, даже если они заданы (Telegram не инициализируется)', () => {
  const r = load({ ...PROD, ...TG, API_ONLY: 'true' });
  assert.ok(r.ok, r.err);
  assert.equal(r.cfg.t, ''); assert.equal(r.cfg.u, ''); assert.equal(r.cfg.ch, '');
});

test('API_ONLY=true сохраняет остальные production-проверки безопасности', () => {
  const base = { ...PROD, API_ONLY: 'true' };
  assert.equal(load({ ...base, DATABASE_URL: 'postgres://u:weak@db:5432/taxirent_work' }).ok, false, 'слабый пароль БД');
  assert.equal(load({ ...base, DATABASE_URL: 'postgres://u:longstrongpass1@db:5432/renthub_test' }).ok, false, 'тестовая БД в production');
  assert.equal(load({ ...base, SITE_URL: 'http://localhost:3000' }).ok, false, 'SITE_URL не публичный https');
  assert.equal(load({ ...base, AUTH_JWT_KEYS: '' }).ok, false, 'нет AUTH_JWT_KEYS');
  assert.equal(load({ ...base, AUTH_JWT_KEYS: 'k1:short' }).ok, false, 'короткий ключ JWT');
  assert.equal(load({ ...base, AUTH_REFRESH_KEY: '' }).ok, false, 'нет AUTH_REFRESH_KEY');
});

test('API_ONLY включается только строго значением true', () => {
  for (const v of ['TRUE', '1', 'yes', 'false', '']) {
    const r = load({ ...PROD, API_ONLY: v });
    assert.equal(r.ok, false, `API_ONLY=«${v}» не должен ослаблять требования к Telegram`);
  }
});
