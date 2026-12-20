// Главное меню бота и ссылки на каталог, кабинет, канал и сообщества.
// В меню попадают ТОЛЬКО реализованные функции: «Избранное» и «Подписки» не показываются, пока их нет в боте;
// «Канал», «Чат водителей», «Клуб владельцев» появляются, когда для них задана корректная ссылка t.me.
import { Keyboard } from 'grammy';
import { config } from '../config.js';

export const MENU = {
  find: '🔎 Найти автомобиль',
  add: '🚘 Сдать автомобиль',
  mine: '🚗 Мои автомобили',
  calc: '🧮 Калькуляторы',
  cabinet: '👤 Личный кабинет',
  drivers: '💬 Чат водителей',
  club: '🔒 Клуб владельцев',
  channel: '📢 Канал TaxiRent',
  help: '🆘 Помощь',
} as const;

/** Прежние подписи кнопок: у пользователей на экране может остаться старая клавиатура. */
export const LEGACY = { add: '➕ Добавить авто', mine: '📋 Мои объявления' } as const;

export type BotLinks = { channel?: string; driversChat?: string; ownersClub?: string; support?: string };

const TG_URL = /^https:\/\/(?:t|telegram)\.me\/[A-Za-z0-9_+\/-]{3,80}$/;
const okUrl = (v: unknown): string | undefined => { const s = String(v ?? '').trim(); return TG_URL.test(s) ? s : undefined; };

/** Ссылки читаются из окружения: CHANNEL_URL (иначе выводится из CHANNEL_ID вида @name), DRIVERS_CHAT_URL, OWNERS_CLUB_URL, SUPPORT_URL. Некорректные — игнорируются. */
export function resolveBotLinks(e: Record<string, string | undefined> = process.env, channelId: string = config.channelId): BotLinks {
  const fromId = /^@[A-Za-z][A-Za-z0-9_]{4,31}$/.test(channelId) ? `https://t.me/${channelId.slice(1)}` : undefined;
  return { channel: okUrl(e.CHANNEL_URL) ?? fromId, driversChat: okUrl(e.DRIVERS_CHAT_URL), ownersClub: okUrl(e.OWNERS_CLUB_URL), support: okUrl(e.SUPPORT_URL) };
}

export function buildMainMenu(links: BotLinks): Keyboard {
  const rows: string[][] = [[MENU.find, MENU.add], [MENU.mine, MENU.calc], [MENU.cabinet]];
  if (links.channel) rows[2].push(MENU.channel);
  const comm = [links.driversChat ? MENU.drivers : '', links.ownersClub ? MENU.club : ''].filter(Boolean);
  if (comm.length) rows.push(comm);
  rows.push([MENU.help]);
  const kb = new Keyboard();
  rows.forEach((r, i) => { r.forEach((t) => kb.text(t)); if (i < rows.length - 1) kb.row(); });
  return kb.resized();
}

export const catalogUrl = () => `${config.siteUrl}/cars/`;
export const cabinetUrl = () => `${config.siteUrl}/account/`;

export function helpText(links: BotLinks): string {
  return [
    '🆘 Помощь TaxiRent',
    '',
    'TaxiRent — площадка, где водители находят автомобили в аренду под такси, а владельцы бесплатно их размещают.',
    '',
    '🔎 Найти автомобиль — каталог на сайте с фильтрами по городу, цене и топливу.',
    '🚘 Сдать автомобиль — пошаговое объявление: марка, цена, фото; после проверки модератором оно попадёт в каталог и канал.',
    '🚗 Мои автомобили — ваши объявления: статус, цена, пауза.',
    '🧮 Калькуляторы — чистый заработок водителя и доходность арендодателя, без регистрации.',
    '👤 Личный кабинет — тот же аккаунт на сайте: вход через Telegram.',
    '',
    'Команды: /start — меню, /calc — калькуляторы, /cancel — отменить текущее действие, /help — эта справка.',
    links.support ? '\nНе нашли ответ? Нажмите «Написать в поддержку».' : '\nВопросы по работе сервиса — в канале и на сайте.',
  ].join('\n');
}
