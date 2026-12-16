import { config } from './config.js';
import { migrate } from './migrate.js';
import { buildServer } from './api/server.js';
import { createBot } from './bot/bot.js';

await migrate();

const bot = config.botToken ? createBot(config.botToken) : undefined;
const app = buildServer(bot);
await app.listen({ port: config.port, host: '0.0.0.0' });
console.log(`API: http://localhost:${config.port}`);

if (bot) {
  bot.start({ onStart: (me) => console.log(`Бот запущен: @${me.username}`) });
} else {
  console.log('BOT_TOKEN не задан — бот выключен, работает только API');
}
