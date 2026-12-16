import 'dotenv/config';
import { randomBytes } from 'node:crypto';

const env = process.env;
export const nodeEnv = env.NODE_ENV ?? 'development';
const isProd = nodeEnv === 'production';

function req(name: string): string {
  const v = env[name];
  if (!v) throw new Error(`Не задана переменная окружения ${name}`);
  return v;
}

export function dbNameOf(url: string): string {
  return new URL(url).pathname.replace(/^\//, '');
}

/** https и не локальный адрес: только такие URL принимает Telegram для кнопок и годятся для production. */
export function isPublicHttps(u: string): boolean {
  try {
    const x = new URL(u);
    if (x.protocol !== 'https:') return false;
    const h = x.hostname;
    return !(h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^(127\.|10\.|192\.168\.|0\.)/.test(h));
  } catch {
    return false;
  }
}

const databaseUrl = req('DATABASE_URL');
const dbName = dbNameOf(databaseUrl);
const isTestDb = /_(test|audit)$/.test(dbName);

// Изоляция: тесты работают только с базой *_test / *_audit, production — никогда с ними.
if (nodeEnv === 'test' && !isTestDb) {
  throw new Error(`Изоляция тестов: при NODE_ENV=test база должна оканчиваться на _test или _audit, получено «${dbName}»`);
}
if (isProd && isTestDb) {
  throw new Error(`В production нельзя использовать тестовую базу «${dbName}»`);
}

const siteUrl = env.SITE_URL || 'http://localhost:3000';
const botMode = (env.BOT_MODE || 'polling') as 'polling' | 'webhook';

export const config = {
  nodeEnv,
  isProd,
  databaseUrl,
  port: Number(env.PORT ?? 3000),
  botToken: env.BOT_TOKEN || '',            // пусто = API без бота
  channelId: env.CHANNEL_ID || '',          // @username или -100..., пусто = очередь публикаций не запускается
  siteUrl,
  botMode,
  webhookUrl: env.WEBHOOK_URL || '',        // https://api.example.kz/telegram/webhook
  webhookSecret: env.WEBHOOK_SECRET || '',  // секрет, который Telegram присылает в заголовке
  bootstrapAdminTgIds: (env.ADMIN_TG_IDS || '').split(',').map((s) => Number(s.trim())).filter(Boolean),
  corsOrigins: (env.CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
  trustProxy: env.TRUST_PROXY === 'true',   // true, если API стоит за nginx/Caddy
  channelShowPhone: env.CHANNEL_SHOW_PHONE === 'true', // по умолчанию номер текстом в канале НЕ показываем
  channelMinIntervalMs: Number(env.CHANNEL_MIN_INTERVAL_MS ?? 3100), // ~19 сообщений/мин, лимит Telegram — 20
  viewSalt: env.VIEW_SALT || randomBytes(16).toString('hex'),
};

if (isProd) {
  const errors: string[] = [];
  if (!isPublicHttps(siteUrl)) errors.push('SITE_URL должен быть публичным https-адресом');
  if (!config.botToken) errors.push('BOT_TOKEN обязателен');
  if (!config.channelId) errors.push('CHANNEL_ID обязателен');
  const pw = decodeURIComponent(new URL(databaseUrl).password);
  if (pw.length < 12 || ['renthub', 'postgres', 'password'].includes(pw)) errors.push('пароль БД слишком слабый (минимум 12 символов)');
  if (botMode === 'webhook') {
    if (!isPublicHttps(config.webhookUrl)) errors.push('WEBHOOK_URL должен быть публичным https-адресом');
    if (config.webhookSecret.length < 16) errors.push('WEBHOOK_SECRET должен быть не короче 16 символов');
  }
  if (errors.length) throw new Error('Некорректная production-конфигурация:\n - ' + errors.join('\n - '));
}
