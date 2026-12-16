import 'dotenv/config';

function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Не задана переменная окружения ${name}`);
  return v;
}

export const config = {
  databaseUrl: req('DATABASE_URL'),
  port: Number(process.env.PORT ?? 3000),
  botToken: process.env.BOT_TOKEN || '',        // пусто = API без бота
  channelId: process.env.CHANNEL_ID || '',      // @username или -100..., пусто = без автопостинга
  siteUrl: process.env.SITE_URL || 'http://localhost:3000',
  adminToken: process.env.ADMIN_TOKEN || '',    // токен для /api/admin/*; пусто = админ-API выключен
  adminTgIds: (process.env.ADMIN_TG_IDS || '').split(',').map((s) => Number(s.trim())).filter(Boolean), // модераторы в Telegram
};
