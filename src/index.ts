import { config } from './config.js';
import { pool } from './db.js';
import { migrate } from './migrate.js';
import { buildServer } from './api/server.js';
import { createBot } from './bot/bot.js';
import { bootstrapAdmins } from './services/adminAuth.js';
import { startChannelWorker } from './services/channelQueue.js';
import { startMaintenance } from './services/maintenance.js';
import { checkForeignWebhook, maskUrl } from './services/webhookGuard.js';

await migrate();
if (config.bootstrapAdminTgIds.length) {
  const n = await bootstrapAdmins(config.bootstrapAdminTgIds);
  if (n) console.log(`Назначено администраторов из ADMIN_TG_IDS: ${n}`);
}

const bot = config.botToken ? createBot(config.botToken) : undefined;
if (bot) {
  // До запуска сервера: не затирать чужой webhook (setWebhook/deleteWebhook ниже его заменили бы).
  const g = await checkForeignWebhook(bot.api, config.botMode === 'webhook' ? config.webhookUrl : '', config.allowWebhookOverwrite);
  if (!g.ok) { console.error(g.reason); process.exit(1); }
  if (g.overwrite) console.warn(`ALLOW_WEBHOOK_OVERWRITE=true: прежний webhook (${maskUrl(g.existing)}) будет заменён`);
}
const app = buildServer(bot);
await app.listen({ port: config.port, host: '0.0.0.0' });
console.log(`API: http://localhost:${config.port} (${config.nodeEnv})`);

const maintenance = startMaintenance(undefined, bot?.api);
let worker: { stop(): Promise<void> } | undefined;

if (bot) {
  if (config.channelId) worker = startChannelWorker(bot.api);
  else console.log('CHANNEL_ID не задан — публикации в канал копятся в очереди и уйдут, когда канал будет настроен');

  if (config.botMode === 'webhook') {
    await bot.api.setWebhook(config.webhookUrl, { secret_token: config.webhookSecret, allowed_updates: ['message', 'callback_query'] });
    console.log('Бот: webhook установлен');
  } else {
    await bot.api.deleteWebhook();
    bot.start({ onStart: (me) => console.log(`Бот запущен (polling): @${me.username}`) });
  }
} else {
  console.log(config.apiOnly
    ? 'API_ONLY=true — Telegram отключён: бот не создаётся, webhook не регистрируется и не удаляется, публикации в канал не запускаются'
    : 'BOT_TOKEN не задан — бот выключен, работает только API');
}

// Корректное завершение: дожидаемся текущей задачи очереди, закрываем HTTP и пул БД.
let closing = false;
async function shutdown(signal: string) {
  if (closing) return;
  closing = true;
  console.log(`${signal}: завершаем работу…`);
  const force = setTimeout(() => process.exit(1), 15_000);
  force.unref();
  try {
    maintenance.stop();
    if (bot && config.botMode === 'polling') await bot.stop();
    await worker?.stop();
    await app.close();
    await pool.end();
    process.exit(0);
  } catch (e) {
    console.error('ошибка при завершении', e);
    process.exit(1);
  }
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('unhandledRejection', (e) => console.error('unhandledRejection', e));
