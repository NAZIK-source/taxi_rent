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

// ---- Ключи авторизации (только из окружения) ----
// AUTH_JWT_KEYS="kid2:секрет2,kid1:секрет1": первый — активный ключ подписи, остальные принимаются только для проверки (ротация).
// AUTH_REFRESH_KEY: ключ HMAC, из которого выводятся refresh-токены (смена отзовёт все refresh-токены).
const MIN_SECRET = 32;
export function parseJwtKeys(spec: string): { kid: string; secret: string }[] {
  const keys = spec.split(',').map((x) => x.trim()).filter(Boolean).map((x) => {
    const i = x.indexOf(':');
    return { kid: x.slice(0, i), secret: x.slice(i + 1) };
  });
  if (!keys.length) throw new Error('AUTH_JWT_KEYS пуст');
  const seen = new Set<string>();
  for (const k of keys) {
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(k.kid)) throw new Error('AUTH_JWT_KEYS: некорректный kid (допустимы буквы, цифры, _ и -, до 32 символов)');
    if (k.secret.length < MIN_SECRET) throw new Error(`AUTH_JWT_KEYS: секрет ключа «${k.kid}» короче ${MIN_SECRET} символов`);
    if (seen.has(k.kid)) throw new Error(`AUTH_JWT_KEYS: повторяющийся kid «${k.kid}»`);
    seen.add(k.kid);
  }
  return keys;
}
let jwtSpec = env.AUTH_JWT_KEYS || '';
let refreshKey = env.AUTH_REFRESH_KEY || '';
if (!isProd && !jwtSpec) {          // разработка без настройки: временные ключи на время жизни процесса, сессии не переживут перезапуск
  jwtSpec = 'dev-' + randomBytes(3).toString('hex') + ':' + randomBytes(32).toString('hex');
  console.warn('AUTH_JWT_KEYS не задан: используются временные ключи (токены перестанут действовать после перезапуска)');
}
if (!isProd && !refreshKey) refreshKey = randomBytes(32).toString('hex');

const siteUrl = env.SITE_URL || 'http://localhost:3000';
const botMode = (env.BOT_MODE || 'polling') as 'polling' | 'webhook';
// API_ONLY=true: приложение работает как обычное (в т.ч. NODE_ENV=production со всеми проверками безопасности), но Telegram не трогает:
// токен не нужен и игнорируется, бот не создаётся, webhook не регистрируется и не удаляется, публикации в канал не запускаются.
// Нужен для первого запуска и проверки API/БД до подключения бота. Включается только строго значением «true».
const apiOnly = env.API_ONLY === 'true';

export const config = {
  nodeEnv,
  isProd,
  databaseUrl,
  port: Number(env.PORT ?? 3000),
  apiOnly,
  botToken: apiOnly ? '' : env.BOT_TOKEN || '',            // пусто = API без бота
  botUsername: apiOnly ? '' : (env.BOT_USERNAME || '').replace(/^@/, ''),   // для deep-link t.me/<bot>?start=…
  channelId: apiOnly ? '' : env.CHANNEL_ID || '',          // @username или -100..., пусто = очередь публикаций не запускается
  siteUrl,
  botMode,
  webhookUrl: env.WEBHOOK_URL || '',        // https://api.example.kz/telegram/webhook
  webhookSecret: env.WEBHOOK_SECRET || '',  // секрет, который Telegram присылает в заголовке
  // WhatsApp Business: endpoint включается только когда заданы оба значения
  whatsappAppSecret: env.WHATSAPP_APP_SECRET || '',
  whatsappVerifyToken: env.WHATSAPP_VERIFY_TOKEN || '',
  whatsappDataKey: env.WHATSAPP_DATA_KEY || '',                  // шифрование переписки; потеря ключа = потеря истории
  // Автомодерация объявлений по правилам: off — выключена (как раньше, всё решает администратор); shadow — только записывает, что бы решил бот; on — выполняет решения.
  automodMode: (['off', 'shadow', 'on'] as const).find((m) => m === (env.AUTOMOD_MODE || 'off').toLowerCase()) ?? 'off',
  whatsappRetentionDays: Math.max(1, Number(env.WHATSAPP_RETENTION_DAYS) || 90),
  whatsappSendEnabled: env.WHATSAPP_SEND_ENABLED === 'true',     // по умолчанию отправка выключена
  whatsappAccessToken: env.WHATSAPP_ACCESS_TOKEN || '',
  whatsappPhoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID || '',
  whatsappApiVersion: env.WHATSAPP_API_VERSION || 'v23.0',
  allowWebhookOverwrite: env.ALLOW_WEBHOOK_OVERWRITE === 'true', // явное разрешение заменить уже установленный чужой webhook
  bootstrapAdminTgIds: (env.ADMIN_TG_IDS || '').split(',').map((s) => Number(s.trim())).filter(Boolean),
  seoExcludeListingIds: (env.SEO_EXCLUDE_LISTING_IDS || '').split(',').map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n > 0),
  corsOrigins: (env.CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
  // За nginx доверяем ТОЛЬКО внутренним адресам (loopback и частные сети docker): адрес клиента — последняя запись X-Forwarded-For, которую дописал nginx.
  // Доверие «всем» (true) брало первую запись, а её клиент пишет сам: подмена IP обходила бы лимиты запросов. TRUST_PROXY=<список адресов/сетей через запятую> — свой список.
  trustProxy: (env.TRUST_PROXY === 'true' ? 'loopback,linklocal,uniquelocal' : env.TRUST_PROXY && env.TRUST_PROXY !== 'false' ? env.TRUST_PROXY : false) as string | boolean,
  channelShowPhone: env.CHANNEL_SHOW_PHONE === 'true', // по умолчанию номер текстом в канале НЕ показываем
  // Спецтехника закрыта для публики, пока не наполнена: контакты, фото, карточки и статистика по ней снаружи недоступны.
  specialPublic: env.SPECIAL_PUBLIC === 'true',
  // Кнопки WhatsApp/Telegram в постах канала ведут через /api/go (учёт переходов). Включать после проверки на телефонах.
  channelTrackedLinks: env.CHANNEL_TRACKED_LINKS === 'true',
  channelMinIntervalMs: Number(env.CHANNEL_MIN_INTERVAL_MS ?? 3100), // ~19 сообщений/мин, лимит Telegram — 20
  authJwtKeys: jwtSpec ? parseJwtKeys(jwtSpec) : [],
  authRefreshKey: refreshKey,
  // Вход по email-коду. По умолчанию ВЫКЛЮЧЕН: включается EMAIL_LOGIN_ENABLED=true после настройки SMTP. Без включения Telegram-вход работает как раньше.
  emailLogin: env.EMAIL_LOGIN_ENABLED === 'true',
  emailCodeSecret: env.EMAIL_CODE_SECRET || (isProd ? '' : randomBytes(32).toString('hex')),
  smtp: { host: env.SMTP_HOST || '', port: Number(env.SMTP_PORT || 587), secure: env.SMTP_SECURE === 'true', user: env.SMTP_USER || '', pass: env.SMTP_PASS || '', from: env.SMTP_FROM || '' },
  // Локальное хранилище фото (абсолютный путь к постоянному тому). Пусто = выключено: фото отдаются только из Telegram, как раньше.
  get photoStorageDir(): string { return (process.env.PHOTO_STORAGE_DIR || '').trim(); },
  // Создание объявлений через сайт (этап B1). По умолчанию ВЫКЛЮЧЕНО: включать только после проверки независимой резервной копии медиа.
  get webListingsEnabled(): boolean { return process.env.WEB_LISTINGS_ENABLED === '1'; },
  viewSalt: env.VIEW_SALT || randomBytes(16).toString('hex'),
};

if (isProd) {
  const errors: string[] = [];
  if (!isPublicHttps(siteUrl)) errors.push('SITE_URL должен быть публичным https-адресом');
  if (!apiOnly) {                    // в API_ONLY Telegram не используется, его параметры не требуются; всё остальное проверяется как обычно
    if (!config.botToken) errors.push('BOT_TOKEN обязателен');
    if (!/^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(config.botUsername)) errors.push('BOT_USERNAME обязателен (имя бота без @)');
    if (!config.channelId) errors.push('CHANNEL_ID обязателен');
  }
  const pw = decodeURIComponent(new URL(databaseUrl).password);
  if (pw.length < 12 || ['renthub', 'postgres', 'password'].includes(pw)) errors.push('пароль БД слишком слабый (минимум 12 символов)');
  if (botMode === 'webhook' && !apiOnly) {
    if (!isPublicHttps(config.webhookUrl)) errors.push('WEBHOOK_URL должен быть публичным https-адресом');
    if (config.webhookSecret.length < 16) errors.push('WEBHOOK_SECRET должен быть не короче 16 символов');
  }
  if (config.whatsappAppSecret || config.whatsappVerifyToken) {
    if (config.whatsappAppSecret.length < 16 || config.whatsappVerifyToken.length < 16) errors.push('WHATSAPP_APP_SECRET и WHATSAPP_VERIFY_TOKEN задаются вместе, не короче 16 символов');
  }
  if (config.whatsappAppSecret && config.whatsappDataKey.length < MIN_SECRET) errors.push('для webhook WhatsApp нужен WHATSAPP_DATA_KEY (минимум 32 символа)');
  if (config.whatsappSendEnabled && (!config.whatsappAccessToken || !/^\d+$/.test(config.whatsappPhoneNumberId) || !config.whatsappAppSecret)) errors.push('WHATSAPP_SEND_ENABLED=true требует WHATSAPP_ACCESS_TOKEN, WHATSAPP_PHONE_NUMBER_ID и настроенный webhook');
  if (config.emailLogin) {
    if (!config.smtp.host) errors.push('EMAIL_LOGIN_ENABLED=true требует SMTP_HOST');
    if (!/^[^@\s<>]+@[^@\s<>]+$|<[^@\s]+@[^@\s]+>$/.test(config.smtp.from)) errors.push('EMAIL_LOGIN_ENABLED=true требует SMTP_FROM (адрес отправителя)');
    if (config.emailCodeSecret.length < MIN_SECRET) errors.push('EMAIL_LOGIN_ENABLED=true требует EMAIL_CODE_SECRET (минимум 32 символа)');
    if (!config.smtp.user !== !config.smtp.pass) errors.push('SMTP_USER и SMTP_PASS задаются вместе');
  }
  if (config.photoStorageDir && !/^\/[^\0]*$/.test(config.photoStorageDir)) errors.push('PHOTO_STORAGE_DIR должен быть абсолютным путём');
  try { parseJwtKeys(jwtSpec); } catch (e: any) { errors.push(e.message.includes('пуст') ? 'AUTH_JWT_KEYS обязателен' : e.message); }
  if (refreshKey.length < MIN_SECRET) errors.push('AUTH_REFRESH_KEY обязателен (минимум 32 символа)');
  if (errors.length) throw new Error('Некорректная production-конфигурация:\n - ' + errors.join('\n - '));
}
