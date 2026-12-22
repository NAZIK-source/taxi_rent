import { randomUUID } from 'node:crypto';
import { Bot, InlineKeyboard, Keyboard } from 'grammy';
import { isPublicHttps, config } from '../config.js';
import { q } from '../db.js';
import {
  archiveListing, brandDisplay, changeOwnerStatus, changePrice, ClaimLostError, createCarListingEx, getListing, listByOwner, normalizeName, OWNER_STATUSES,
  upsertTelegramUser,
} from '../services/listings.js';
import { channelPostUrl, fmt, listingCaption, listingUrl } from '../services/channel.js';
import { approveListing, PhotosUnavailableError, rejectListing } from '../services/moderation.js';
import { listAdminTelegramIds } from '../services/adminAuth.js';
import { confirmPhoneViaTelegramContact, findUserByIdentity } from '../services/authIdentities.js';
import { IdentityConflictError, InvalidIdentityError } from '../services/authErrors.js';
import { challengeForStart, confirmChallengeByBot, START_TOKEN_RE } from '../services/telegramLogin.js';
import { hasAcceptedTerms, recordTermsConsent } from '../services/compliance.js';
import { withTx } from '../db.js';
import { startMessage } from './authNotice.js';
import { routeToModeration, listAutoDecisions, overrideAutoDecision, OverrideError, recheckListing } from '../services/automod.js';
import { revokeAllSessions } from '../services/sessions.js';
import { throttleHit } from '../services/throttle.js';
import { photoLimit } from '../services/photoLimit.js';
import { addDraftPhoto, albumCounters, adoptFallback, albumTuning, claimAlbumFallback, claimAlbumSend, markAlbumShown, finishPhotos, releaseAlbumSend, setAlbumMessage } from '../services/draftPhotos.js';
import { advanceStep, toggleOpt } from '../services/wizard.js';
import { resolveMakeText, resolveModelText, searchCatalog } from '../services/carCatalog.js';
import { cityKb, fuelKb, FUELS, gearKb, GEARS, optsKb, photoKb } from './wizardKb.js';
import { activeDraftStep, claimPriceInput, restorePriceInput } from '../services/botState.js';
import { buildMainMenu, resolveBotLinks } from './menu.js';
import { registerBotMenu } from './calcFlow.js';
import { registerBotSearch } from './searchFlow.js';
import { albumText, photoAddedText, photoOverLimitText, photoPromptText, SKIP_LABEL, SKIP_LABELS } from './photoTexts.js';

type State = { step: string; data: Record<string, any> };

async function getState(tgId: number): Promise<State | null> {
  return (await q('SELECT step, data FROM bot_state WHERE tg_id=$1', [tgId]))[0] ?? null;
}
async function setState(tgId: number, step: string, data: Record<string, any> = {}) {
  await q(
    `INSERT INTO bot_state (tg_id, step, data) VALUES ($1,$2,$3)
     ON CONFLICT (tg_id) DO UPDATE SET step=$2, data=$3, updated_at=now()`,
    [tgId, step, data],
  );
}
const clearState = (tgId: number) => q('DELETE FROM bot_state WHERE tg_id=$1', [tgId]);

const parseMoney = (s: string) => {
  const n = Number(s.replace(/[\s_]/g, '').replace(/₸|тг|тенге/gi, ''));
  return Number.isInteger(n) && n >= 0 ? n : null;
};

// Главное меню строится по реализованным функциям и настроенным ссылкам (см. menu.ts); пересобирается в createBot.
let botLinks = resolveBotLinks();
let mainMenu = buildMainMenu(botLinks);

/** Статус в карточке владельца — явно, словами. */
const OWNER_STATUS_TITLE: Record<string, string> = {
  active: '🟢 Свободна', rented: '🔴 Занята', paused: '⏸ На паузе', pending: '🕓 На модерации', rejected: '❌ Отклонено', blocked: '⛔ Заблокировано',
};

/**
 * Клавиатура владельца: только доступные переходы из текущего статуса (выбранный статус кнопкой не дублируется).
 * active: Занята, Пауза · rented: Свободна, Пауза · paused: Возобновить, Занята.
 */
export const ownerKeyboard = (l: any, post?: { message_id: number } | null) => {
  const kb = new InlineKeyboard();
  const st = (to: string, label: string) => kb.text(label, `st:${l.id}:${to}`);
  if (l.status === 'active') { st('rented', '🔴 Занята'); st('paused', '⏸ Пауза'); kb.row(); }
  else if (l.status === 'rented') { st('active', '🟢 Свободна'); st('paused', '⏸ Пауза'); kb.row(); }
  else if (l.status === 'paused') { st('active', '🟢 Возобновить'); st('rented', '🔴 Занята'); kb.row(); }
  if (['active', 'paused', 'rented', 'pending'].includes(l.status)) kb.text('💰 Изменить цену', `price:${l.id}`).row();
  if (['active', 'paused', 'rented'].includes(l.status) && isPublicHttps(config.siteUrl)) {
    kb.url('🌐 На сайте', listingUrl(l));
    const ch = channelPostUrl(post);
    if (ch) kb.url('📢 В канале', ch);
    kb.row();
  }
  return kb.text('🗑 Удалить', `del:${l.id}`);
};

const channelPostOf = async (listingId: number) => (await q<{ message_id: number }>('SELECT message_id FROM channel_posts WHERE listing_id=$1', [listingId]))[0] ?? null;

/** Актуальная карточка владельца (текст + клавиатура) из свежих данных объявления. */
async function ownerCard(l: any) {
  const note = l.status === 'rejected' && l.reject_reason ? `\n❗ Причина отказа: ${l.reject_reason}` : '';
  const text = `📌 Статус: ${OWNER_STATUS_TITLE[l.status] ?? l.status}\n\n${listingCaption(l, { noStatus: true })}${note}\n👁 Просмотров: ${l.views}`;
  return { text, reply_markup: ownerKeyboard(l, await channelPostOf(l.id)) };
}
const cardArgs = async (l: any) => { const c = await ownerCard(l); return [c.text, { reply_markup: c.reply_markup }] as const; };
const isNotModified = (e: any) => /message is not modified/i.test(String(e?.description ?? e?.message ?? e));

/** /start <токен challenge> или нажатие кнопки с числом сверки. */
const isAuthFlowUpdate = (ctx: any): boolean =>
  /^\/start(@\w+)? [A-Za-z0-9_-]{43}$/.test(ctx.message?.text ?? '') || /^ac:[0-9a-f-]{36}:(\d{2}|no)$/.test(ctx.callbackQuery?.data ?? '');

export function createBot(token: string) {
  const bot = new Bot(token);
  botLinks = resolveBotLinks(); mainMenu = buildMainMenu(botLinks);
  bot.catch((err) => console.error('bot error', err.error));

  // 1) Повторная доставка одного и того же апдейта (ретрай Telegram) обрабатывается только раз.
  bot.use(async (ctx, next) => {
    const fresh = await q(`INSERT INTO processed_updates (update_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING 1`, [ctx.update.update_id]);
    if (!fresh[0]) return;
    await next();
  });

  // 2) Пользователь из БД. Заблокированным доступ закрыт целиком; права берутся только из БД (user_roles).
  bot.use(async (ctx, next) => {
    if (!ctx.from) return next();
    const f = ctx.from;
    // Вход/привязка через deep-link НЕ создаёт аккаунт Telegram-пользователя заранее: иначе привязка Telegram к существующему
    // аккаунту всегда упиралась бы в «уже есть другой аккаунт». Аккаунт появится только при подтверждённом входе (login).
    if (isAuthFlowUpdate(ctx)) {
      const known = await findUserByIdentity('telegram', f.id);
      if (known?.is_blocked) { if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: 'Доступ ограничён', show_alert: true }).catch(() => {}); else await ctx.reply('Доступ к сервису ограничён. Если это ошибка — напишите в поддержку.').catch(() => {}); return; }
      (ctx as any).dbUser = known ?? undefined;
      return next();
    }
    const user = await upsertTelegramUser({ id: f.id, username: f.username, name: [f.first_name, f.last_name].filter(Boolean).join(' ') });
    (ctx as any).dbUser = user;
    if (user.is_blocked) {
      if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: 'Доступ ограничён', show_alert: true }).catch(() => {});
      else await ctx.reply('Доступ к сервису ограничён. Если это ошибка — напишите в поддержку.').catch(() => {});
      return;
    }
    await next();
  });

  // Роли — из user_roles (грузятся вместе с пользователем на каждый апдейт). Модератор и админ одобряют/отклоняют по матрице прав.
  const canModerate = (ctx: any) => (ctx.dbUser?.roles ?? []).some((r: string) => r === 'admin' || r === 'moderator');
  const isAdmin = canModerate;
  async function me(ctx: any) {
    return ctx.dbUser ?? upsertTelegramUser({ id: ctx.from.id, username: ctx.from.username, name: ctx.from.first_name });
  }

  // ---- старт ----
  bot.command('start', async (ctx) => {
    // Вход через сайт/приложение: /start <одноразовый токен challenge>. Обычный /start без токена работает как раньше.
    const payload = String(ctx.match ?? '').trim();
    if (payload) return handleAuthStart(ctx, payload);
    const user = await me(ctx);
    if (user.phone && await activeDraftStep(ctx.from!.id)) {     // /start не стирает незавершённое объявление
      return ctx.reply('Выберите действие. У вас есть незавершённое объявление — продолжите ввод или отправьте /cancel.', { reply_markup: mainMenu });
    }
    await clearState(ctx.from!.id);
    // Меню доступно сразу, без телефона: номер запрашивается только при размещении автомобиля (startAdd).
    await ctx.reply(user.phone ? 'Выберите действие:' : 'Добро пожаловать в TaxiRent! Здесь водители находят авто в аренду под такси, а владельцы бесплатно размещают объявления. Выберите действие:', { reply_markup: mainMenu });
  });
  bot.command('cancel', async (ctx) => { await clearState(ctx.from!.id); await ctx.reply('Отменено.', { reply_markup: mainMenu }); });
  bot.command('add', (ctx) => startAdd(ctx));
  bot.command('my', (ctx) => showMine(ctx));
  // Меню: каталог, кабинет, канал, сообщества, помощь, калькуляторы (а также кнопки «Сдать»/«Мои автомобили» и их прежние подписи).
  registerBotSearch(bot);
  const calcText = registerBotMenu(bot, { links: botLinks, getMenu: () => mainMenu, startAdd, showMine });

  // ---- вход и привязка через deep-link: бот показывает три числа, верное — то, что на экране входа ----
  async function handleAuthStart(ctx: any, payload: string) {
    // Единый ответ для неизвестного, истёкшего и использованного токена: ничего не раскрываем.
    const invalid = () => ctx.reply('Ссылка недействительна или устарела. Начните вход заново на сайте или в приложении.');
    if (!START_TOKEN_RE.test(payload)) return invalid();
    if ((await throttleHit(`tgstart:${ctx.from.id}`, 10 * 60_000)) > 20) return invalid();
    const info = await challengeForStart(payload);
    if (!info) return invalid();
    const m = startMessage(info);
    await ctx.reply(m.text, { reply_markup: m.kb });
  }
  bot.callbackQuery(/^ac:([0-9a-f-]{36}):(\d{2}|no)$/, async (ctx) => {
    const picked = ctx.match[2] === 'no' ? 'deny' : Number(ctx.match[2]);
    const { result: r, purpose } = await confirmChallengeByBot(ctx.match[1], ctx.from.id, picked);
    // Вход: аккаунт создаётся (или находится) ТОЛЬКО после верного числа; привязка к существующему аккаунту новый аккаунт не создаёт.
    if (r === 'confirmed' && purpose === 'login') await upsertTelegramUser({ id: ctx.from.id, username: ctx.from.username, name: [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(' ') }, { webRegistration: true });
    const done = (t: string) => ctx.editMessageText(t).catch(() => {});
    if (r === 'confirmed') { await ctx.answerCallbackQuery({ text: 'Подтверждено' }); return done('✅ Подтверждено. Вернитесь на сайт или в приложение.'); }
    if (r === 'denied') {
      await ctx.answerCallbackQuery({ text: picked === 'deny' ? 'Запрос отклонён' : 'Неверное число — запрос отклонён', show_alert: true });
      return done(picked === 'deny' ? '⛔ Запрос отклонён. Если вы его не начинали — ничего больше делать не нужно.' : '⛔ Неверное число — запрос отклонён. Если вы не начинали вход, всё в порядке; иначе начните вход заново.');
    }
    await ctx.answerCallbackQuery({ text: 'Ссылка устарела', show_alert: true });
  });

  // «Завершить все сессии» из уведомления о входе: только для самого владельца Telegram-аккаунта.
  bot.callbackQuery('la', async (ctx) => {
    const u = await me(ctx);
    const n = await revokeAllSessions(u.id);
    await ctx.answerCallbackQuery({ text: 'Сессии завершены', show_alert: true });
    await ctx.editMessageText(`🚪 Все сессии завершены (${n}). При необходимости войдите заново.`).catch(() => {});
  });

  bot.on('message:contact', async (ctx) => {
    const c = ctx.message.contact;
    if (c.user_id !== ctx.from.id) return ctx.reply('Пожалуйста, отправьте свой собственный номер кнопкой.');
    const u = await me(ctx);
    try {
      await confirmPhoneViaTelegramContact(u.id, c.phone_number.startsWith('+') ? c.phone_number : `+${c.phone_number}`);
    } catch (e) {
      // Номер уже подтверждён другим аккаунтом: аккаунты автоматически не объединяются.
      if (e instanceof IdentityConflictError) return ctx.reply('Этот номер уже привязан к другому аккаунту. Объединение аккаунтов выполняет только поддержка — напишите нам.');
      if (e instanceof InvalidIdentityError) return ctx.reply('Не удалось распознать номер. Отправьте контакт кнопкой ещё раз.');
      throw e;
    }
    await q(`DELETE FROM bot_state WHERE tg_id=$1 AND step='phone'`, [ctx.from.id]);
    await ctx.reply('Спасибо! Теперь нажмите «🚘 Сдать автомобиль».', { reply_markup: mainMenu });
  });

  async function startAdd(ctx: any) {
    const u = await me(ctx);
    if (!u.phone) {       // номер нужен только для размещения: состояние не создаём, кнопка работает без шага
      return ctx.reply('Чтобы разместить автомобиль, поделитесь номером телефона — он будет в ваших объявлениях:',
        { reply_markup: new Keyboard().requestContact('📱 Отправить мой номер').resized().oneTime() });
    }
    if (await activeDraftStep(ctx.from.id)) return ctx.reply('У вас есть незавершённое объявление. Продолжите ввод по последнему вопросу или отправьте /cancel, чтобы начать заново.');
    await setState(ctx.from.id, 'make', { draftId: randomUUID() });
    await ctx.reply('Марка автомобиля? Например: Toyota', { reply_markup: { remove_keyboard: true } });
  }

  async function showMine(ctx: any) {
    const u = await me(ctx);
    await q(`DELETE FROM bot_state WHERE tg_id=$1 AND step='new_price'`, [ctx.from.id]);   // незавершённый ввод цены не должен «поймать» следующее сообщение
    const items = await listByOwner(u.id);
    if (!items.length) return ctx.reply('У вас пока нет объявлений. Нажмите «🚘 Сдать автомобиль».', { reply_markup: mainMenu });
    for (const l of items) await ctx.reply(...(await cardArgs(l)));
  }

  // ---- кнопки владельца ----
  // Показ актуальной карточки: правим сообщение, из которого нажали; если нельзя — присылаем новую (дубликата объявления/поста это не создаёт).
  async function refreshCard(ctx: any, l: any) {
    const c = await ownerCard(l);
    try { await ctx.editMessageText(c.text, { reply_markup: c.reply_markup }); }
    catch (e) { if (!isNotModified(e)) await ctx.reply(c.text, { reply_markup: c.reply_markup }).catch(() => {}); }
  }

  bot.callbackQuery(/^price:(\d+)$/, async (ctx) => {
    const u = await me(ctx);
    const id = Number(ctx.match[1]);
    const l = await getListing(id);
    if (!l || l.owner_id !== u.id || ['archived', 'blocked', 'rejected'].includes(l.status)) return ctx.answerCallbackQuery({ text: 'Объявление недоступно', show_alert: true });
    if (await activeDraftStep(ctx.from.id)) {      // не затираем создаваемое объявление: шаг, данные и фото остаются
      await ctx.answerCallbackQuery();
      return void (await ctx.reply('У вас есть незавершённое объявление.\nЗавершите его создание или отмените ввод (/cancel), прежде чем изменять стоимость другого автомобиля.'));
    }
    await ctx.answerCallbackQuery();
    const prompt = await ctx.reply(
      `💰 Изменение стоимости аренды\n\n🚕 ${brandDisplay(l.make)} ${l.model}, ${l.year}\nТекущая цена: ${l.price_day ? fmt(l.price_day) + ' ₸/сутки' : 'за сутки не указана'}\n\nВведите новую стоимость за сутки.\nНапример: 16000`,
      { reply_markup: new InlineKeyboard().text('❌ Отмена', `pc:${id}`) });
    // Повторное открытие: предыдущий запрос становится неактуальным (его кнопка «Отмена» больше ничего не отменит)
    const prev = await getState(ctx.from.id);
    await setState(ctx.from.id, 'new_price', { id, cardChat: ctx.chat?.id, cardMsg: ctx.callbackQuery.message?.message_id, promptMsg: prompt.message_id });
    if (prev?.step === 'new_price' && prev.data.promptMsg && ctx.chat) await ctx.api.editMessageReplyMarkup(ctx.chat.id, prev.data.promptMsg, { reply_markup: new InlineKeyboard() }).catch(() => {});
  });

  bot.callbackQuery(/^pc:(\d+)$/, async (ctx) => {
    const id = Number(ctx.match[1]);
    // Отмена действует только из актуального запроса цены: связана с id объявления И с сообщением-запросом (promptMsg)
    const claimed = (await q(`DELETE FROM bot_state WHERE tg_id=$1 AND step='new_price' AND (data->>'id')::bigint=$2 AND (data->>'promptMsg')::bigint=$3 RETURNING 1`,
      [ctx.from.id, id, ctx.callbackQuery.message?.message_id ?? 0]))[0];
    if (!claimed) {
      await ctx.answerCallbackQuery({ text: 'Уже неактуально' });
      return void (await ctx.editMessageReplyMarkup({ reply_markup: new InlineKeyboard() }).catch(() => {}));
    }
    await ctx.answerCallbackQuery({ text: 'Отменено' });
    await ctx.editMessageText('Изменение цены отменено.').catch(() => {});
  });

  bot.callbackQuery(/^st:(\d+):(\w+)$/, async (ctx) => {
    const to = ctx.match[2] as (typeof OWNER_STATUSES)[number];
    if (!OWNER_STATUSES.includes(to)) return ctx.answerCallbackQuery({ text: 'Действие недоступно', show_alert: true });
    const u = await me(ctx);
    const r = await changeOwnerStatus(Number(ctx.match[1]), u.id, to);   // владелец, допустимый переход и постановка синхронизации — одна транзакция
    if (r.result === 'notfound') return ctx.answerCallbackQuery({ text: 'Объявление недоступно', show_alert: true });
    if (r.result === 'forbidden') {
      await ctx.answerCallbackQuery({ text: 'Сейчас так изменить статус нельзя', show_alert: true });
      return void (await refreshCard(ctx, r.listing));
    }
    await ctx.answerCallbackQuery({ text: r.result === 'same' ? `Уже установлен статус «${OWNER_STATUS_TITLE[to]}»` : 'Статус обновлён' });
    await refreshCard(ctx, r.listing);
  });

  bot.callbackQuery(/^del:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    await ctx.reply('Удалить объявление?', { reply_markup: new InlineKeyboard().text('Да, удалить', `del_ok:${ctx.match[1]}`).text('Нет', 'noop') });
  });
  bot.callbackQuery('noop', (ctx) => ctx.answerCallbackQuery());
  bot.callbackQuery(/^del_ok:(\d+)$/, async (ctx) => {
    const u = await me(ctx);
    const id = Number(ctx.match[1]);
    if (!(await archiveListing(id, u.id))) return ctx.answerCallbackQuery({ text: 'Не найдено', show_alert: true });
    await ctx.answerCallbackQuery({ text: 'Удалено' });
    await ctx.editMessageText('🗑 Объявление удалено.');
  });

  // ---- модерация в Telegram (только ADMIN_TG_IDS) ----
  // Отмена решения бота-модератора (кнопки в уведомлениях и в /automod): am:ok — отменить отказ и одобрить, am:rv — снять одобренное ботом
  bot.callbackQuery(/^am:(ok|rv):(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCallbackQuery({ text: 'Нет доступа', show_alert: true });
    const id = Number(ctx.match[2]); const admin = await me(ctx);
    try {
      const r = await overrideAutoDecision(id, admin.id, ctx.match[1] === 'ok' ? 'approve' : 'revoke', bot.api);
      await ctx.answerCallbackQuery({ text: 'Готово' });
      await ctx.reply(r.status === 'active' ? `✅ #${id}: отказ бота отменён, объявление опубликовано` : r.status === 'blocked' ? `🚫 #${id}: одобрение бота отменено, объявление заблокировано` : `#${id}: возвращено на модерацию (одобрить не удалось — проверьте фото)`);
    } catch (e) {
      if (!(e instanceof OverrideError)) throw e;
      await ctx.answerCallbackQuery({ text: e.message, show_alert: true });
    }
  });
  // Последние решения бота-модератора с кнопками отмены
  bot.command('automod', async (ctx) => {
    if (!isAdmin(ctx)) return;
    const arg = Number(String(ctx.match ?? '').trim());
    if (Number.isInteger(arg) && arg > 0) {            // /automod 5 — перепроверить объявление правилами (без действий над ним)
      const v = await recheckListing(arg);
      if (!v) return void (await ctx.reply(`#${arg}: не найдено`));
      return void (await ctx.reply(`🤖 #${arg}: ${({ approve: 'одобрил бы', review: 'ручная проверка', reject: 'предлагает отклонить' } as any)[v.decision]}${v.reasons.length ? '\n' + v.reasons.map((x) => `${x.severity === 'warn' ? '⚠️' : '•'} ${x.message}`).join('\n') : ''}\n(пробная проверка, объявление не изменено)`));
    }
    const rows = (await listAutoDecisions(undefined, 10)) as any[];
    if (!rows.length) return void (await ctx.reply('Решений бота-модератора пока нет.'));
    for (const r of rows) {
      const kb = new InlineKeyboard();
      const live = r.mode === 'on' && r.applied && !r.overridden_at;
      if (live && r.decision === 'reject' && r.status === 'rejected') kb.text('✅ Отменить отказ и одобрить', `am:ok:${r.listing_id}`);
      if (live && r.decision === 'approve' && ['active', 'paused', 'rented'].includes(r.status)) kb.text('🚫 Снять с публикации', `am:rv:${r.listing_id}`);
      if (r.status === 'pending') kb.text('✅ Одобрить', `mod_ok:${r.listing_id}`).text('❌ Отклонить', `mod_no:${r.listing_id}`);
      const why = (r.reasons as any[]).map((x) => '• ' + x.message).join('\n').slice(0, 600);
      await ctx.reply(`#${r.listing_id} ${r.title ?? ''}\nБот: ${({ approve: 'одобрить', review: 'ручная проверка', reject: 'отклонить' } as any)[r.decision]}${r.mode === 'shadow' ? ' (пробный режим)' : r.overridden_at ? ' (отменено)' : ''}; сейчас: ${r.status}${why ? '\n' + why : ''}`, kb.inline_keyboard.length ? { reply_markup: kb } : undefined);
    }
  });
  bot.callbackQuery(/^mod_(ok|no):(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCallbackQuery({ text: 'Нет доступа', show_alert: true });
    const id = Number(ctx.match[2]);
    const admin = await me(ctx);
    if (ctx.match[1] === 'ok') {
      let ok: boolean;
      try { ok = await approveListing(id, admin.id, bot.api); }
      catch (e) {
        if (!(e instanceof PhotosUnavailableError)) throw e;
        await ctx.answerCallbackQuery({ text: 'Часть фото недоступна — одобрить нельзя', show_alert: true });
        return void (await ctx.reply(`#${id}: ${e.bad} фото не открываются (повреждены или отсутствуют). Одобрение невозможно — отклоните или попросите владельца загрузить заново.`));
      }
      await ctx.answerCallbackQuery({ text: ok ? 'Одобрено' : 'Уже обработано' });
      return void (await ctx.reply(ok ? `✅ #${id} одобрено и опубликовано` : `#${id}: уже обработано`));
    }
    if (await activeDraftStep(ctx.from.id)) return ctx.answerCallbackQuery({ text: 'Сначала завершите создание своего объявления или отправьте /cancel', show_alert: true });
    await setState(ctx.from.id, 'reject_reason', { id });
    await ctx.answerCallbackQuery();
    await ctx.reply(`Причина отклонения #${id} (напишите текстом, владелец её получит):`);
  });

  const notifyAdmins = (listingId: number) => routeToModeration(bot.api, listingId);

  // ---- кнопки мастера добавления ----
  // Кнопки мастера привязаны к черновику (draftId) и шагу: устаревшая, повторная или параллельная кнопка ничего не меняет.
  const STALE_BTN = 'Эта кнопка уже неактуальна';
  const tryMarkup = async (ctx: any, kb: InlineKeyboard, label: string) => {
    try { await ctx.editMessageReplyMarkup({ reply_markup: kb }); }
    catch (e) { if (!isNotModified(e)) console.error(label, safeErr(e)); }   // выбор уже сохранён; ошибка обновления клавиатуры его не теряет
  };
  // Итог выбора условий после «Дальше» (в памяти процесса, ненадолго): нужен, чтобы запоздавшая правка клавиатуры исправила себя,
  // даже если черновик уже отменён или заменён.
  const finalOpts = new Map<string, { draftId: string; data: Record<string, any>; at: number }>();
  const finalKey = (ctx: any) => `${ctx.chat?.id}:${ctx.callbackQuery?.message?.message_id}`;
  const rememberFinalOpts = (ctx: any, draftId: string, data: Record<string, any>) => {
    const now = Date.now();
    for (const [k, v] of finalOpts) if (now - v.at > 10 * 60_000) finalOpts.delete(k);
    finalOpts.set(finalKey(ctx), { draftId, data: { apps: data.apps, nodp: data.nodp, buyout: data.buyout, delivery: data.delivery }, at: now });
  };
  const ack = (ctx: any, text?: string) => safe('wizard.ack', () => ctx.answerCallbackQuery(text ? { text } : undefined));

  const askGear = (ctx: any, id: string) => ctx.reply('Коробка передач?', { reply_markup: gearKb(id) });
  async function reask(ctx: any, st: { step: string; data: Record<string, any> }) {
    const d = st.data;
    if (!d.draftId) {                      // черновик старой версии без идентификатора
      d.draftId = randomUUID();
      await q(`UPDATE bot_state SET data=jsonb_set(data,'{draftId}',to_jsonb($2::text)) WHERE tg_id=$1 AND data->>'draftId' IS NULL`, [ctx.from.id, d.draftId]);
      d.draftId = (await q(`SELECT data->>'draftId' AS id FROM bot_state WHERE tg_id=$1`, [ctx.from.id]))[0]?.id ?? d.draftId;
    }
    if (st.step === 'city') return ctx.reply('Город?', { reply_markup: cityKb(await q('SELECT slug, name FROM cities ORDER BY id'), d.draftId, d.citySlug) });
    if (st.step === 'gearbox') return askGear(ctx, d.draftId);
    if (st.step === 'fuel') return ctx.reply('Топливо?', { reply_markup: fuelKb(d.draftId) });
    if (st.step === 'opts') return ctx.reply('Отметьте подходящие условия, затем «Дальше»:', { reply_markup: optsKb(d, d.draftId) });
  }

  // Сбой справочника не должен ломать мастер: тогда работаем как раньше, со свободным текстом.
  const safeCatalog = async <T>(f: () => Promise<T>): Promise<T | null> => { try { return await f(); } catch (e) { console.error('catalog', safeErr(e)); return null; } };

  // Кнопки прежней версии (без draftId): ничего не меняют; актуальный вопрос показывается заново с новыми кнопками.
  bot.callbackQuery([/^(gear|city|fuel):[\w.-]+$/, /^opt:(done|nodp|buyout|delivery|app:\w+)$/], async (ctx) => {
    await ack(ctx, 'Кнопка устарела. Показываю актуальный вопрос.');
    const st = await getState(ctx.from.id);
    if (st) await safe('wizard.reask', () => reask(ctx, st));
  });

  // Выбор марки/модели из справочника. 0 = оставить текст пользователя. Переход атомарный (как у остальных кнопок мастера).
  bot.callbackQuery(/^cmk:(\d+):([\w-]{1,50})$/, async (ctx) => {
    const [, idS, draftId] = ctx.match as unknown as [string, string, string];
    const uid = ctx.from.id;
    const mk = idS === '0' ? null : (await q<{ id: number; slug: string; name_en: string }>('SELECT id, slug, name_en FROM car_makes WHERE id=$1 AND is_active', [Number(idS)]))[0];
    if (idS !== '0' && !mk) return void (await ack(ctx, 'Марка не найдена.'));
    const d = await advanceStep(uid, draftId, 'make', 'model', (x) => {
      if (mk) { x.make = mk.name_en; x.makeId = mk.id; x.makeSlug = mk.slug; } else { x.make = x.pendingMake; delete x.makeId; delete x.makeSlug; }
      delete x.pendingMake; delete x.modelId;
    });
    if (!d) return void (await ack(ctx, 'Кнопка устарела.'));
    await ack(ctx);
    await safe('wizard.catalog', async () => { await dropKeyboard(ctx); await ctx.reply('Модель? Например: Camry'); });
  });
  bot.callbackQuery(/^cmo:(\d+):([\w-]{1,50})$/, async (ctx) => {
    const [, idS, draftId] = ctx.match as unknown as [string, string, string];
    const uid = ctx.from.id;
    const row = (await q<{ id: number; name_en: string; make_id: number }>('SELECT id, name_en, make_id FROM car_models WHERE id=$1 AND is_active', [Number(idS)]))[0];
    if (idS !== '0' && !row) return void (await ack(ctx, 'Модель не найдена.'));
    const d = await advanceStep(uid, draftId, 'model', 'year', (x) => {
      if (row && x.makeId === row.make_id) { x.model = row.name_en; x.modelId = row.id; } else { x.model = x.pendingModel; delete x.modelId; }
      delete x.pendingModel;
    });
    if (!d) return void (await ack(ctx, 'Кнопка устарела.'));
    await ack(ctx);
    await safe('wizard.catalog', async () => { await dropKeyboard(ctx); await ctx.reply('Год выпуска? Например: 2021'); });
  });

  bot.callbackQuery(/^(city|gear|fuel):([\w.-]+):([\w-]{1,50})$/, async (ctx) => {
    const [, kind, val, draftId] = ctx.match as unknown as [string, 'city' | 'gear' | 'fuel', string, string];
    const uid = ctx.from.id;
    if (kind === 'city') {
      const city = (await q<{ name: string }>('SELECT name FROM cities WHERE slug=$1', [val]))[0];
      const d = city && await advanceStep(uid, draftId, 'city', 'price_day', (x) => { x.citySlug = val; });
      if (!d) return void (await ack(ctx, STALE_BTN));
      await ack(ctx);
      await tryMarkup(ctx, cityKb(await q('SELECT slug, name FROM cities ORDER BY id'), draftId, val), 'wizard.city.markup');
      return void (await safe('wizard.reply', () => ctx.reply('Цена аренды за сутки (тенге)? Например: 15000. Если только за неделю — 0')));
    }
    if (kind === 'gear') {
      const d = (GEARS as readonly string[]).includes(val) && await advanceStep(uid, draftId, 'gearbox', 'fuel', (x) => { x.gearbox = val === 'none' ? undefined : val; });
      if (!d) return void (await ack(ctx, STALE_BTN));
      await ack(ctx);
      await tryMarkup(ctx, gearKb(draftId, val), 'wizard.gear.markup');
      return void (await safe('wizard.reply', () => ctx.reply('Топливо?', { reply_markup: fuelKb(draftId) })));
    }
    const d = (FUELS as readonly string[]).includes(val) && await advanceStep(uid, draftId, 'fuel', 'terms', (x) => { x.fuel = val === 'none' ? undefined : val; });
    if (!d) return void (await ack(ctx, STALE_BTN));
    await ack(ctx);
    await tryMarkup(ctx, fuelKb(draftId, val), 'wizard.fuel.markup');
    await safe('wizard.reply', () => ctx.reply('Условия автопарка кратко (график, комиссия, ограничения по пробегу). Если нет — отправьте «-»'));
  });

  bot.callbackQuery(/^opt:([\w.]+):([\w-]{1,50})$/, async (ctx) => {
    const [, key, draftId] = ctx.match as unknown as [string, string, string];
    const uid = ctx.from.id;
    if (key === 'done') {
      const d = await advanceStep(uid, draftId, 'opts', 'gearbox', () => {});
      if (!d) return void (await ack(ctx, STALE_BTN));
      await ack(ctx);
      rememberFinalOpts(ctx, draftId, d);
      await tryMarkup(ctx, optsKb(d, draftId, true), 'wizard.opts.markup');   // выбор остаётся видимым, «Дальше» убирается
      return void (await safe('wizard.reply', () => askGear(ctx, draftId)));
    }
    const d = await toggleOpt(uid, draftId, key);
    if (!d) return void (await ack(ctx, STALE_BTN));
    await ack(ctx);
    // Показываем состояние ИЗ БД и перепроверяем после каждой правки: запоздавший (устаревший) ответ Telegram не должен остаться последним.
    // Если шаг уже завершён («Дальше») или черновик сменился — восстанавливаем ФИНАЛЬНУЮ клавиатуру (без «Дальше»), а не активную.
    let shown = JSON.stringify([d.apps, d.nodp, d.buyout, d.delivery]);
    let cur: Record<string, any> = d;
    for (let i = 0; i < 6; i++) {
      await tryMarkup(ctx, optsKb(cur, draftId), 'wizard.opts.markup');
      const st = await getState(uid);
      if (!st || st.data.draftId !== draftId || st.step !== 'opts') {
        const fin = finalOpts.get(finalKey(ctx))?.draftId === draftId ? finalOpts.get(finalKey(ctx))!.data : (st && st.data.draftId === draftId ? st.data : cur);
        await tryMarkup(ctx, optsKb(fin, draftId, true), 'wizard.opts.markup');
        return;
      }
      const now = JSON.stringify([st.data.apps, st.data.nodp, st.data.buyout, st.data.delivery]);
      if (now === shown) return;
      shown = now; cur = st.data;
    }
  });

  // ---- фото ----
  // Переход «фото → предпросмотр» (по кнопке или по тексту «Готово»): согласованно в БД, повтор и устаревшая кнопка ничего не делают.
  async function completePhotos(ctx: any, draftId?: string) {
    const fin = await finishPhotos(ctx.from.id, draftId);
    if (!fin) return;
    if (fin.trimmedTo) await ctx.reply(`📷 В объявление войдут первые ${fin.trimmedTo} фото.`);
    try {
      await ctx.reply('Формирую предпросмотр…', { reply_markup: { remove_keyboard: true } });
      return await showPreview(ctx, fin.data);
    } catch (e) {
      // Telegram не принял предпросмотр: возвращаем шаг «фото» с теми же данными — «Готово» можно нажать снова
      console.error('preview', safeErr(e));
      await q(`UPDATE bot_state SET step='photos' WHERE tg_id=$1 AND step='preview' AND data->>'draftId' IS NOT DISTINCT FROM $2::text`, [ctx.from.id, fin.data.draftId ?? null]);
      return ctx.reply('Не удалось показать предпросмотр. Черновик сохранён — нажмите «✅ Готово» ещё раз.', { reply_markup: photoKb(fin.data.draftId, false) }).catch(() => {});
    }
  }

  bot.callbackQuery(/^ph:(done|skip):([\w-]{1,50})$/, async (ctx) => {
    const [, kind, draftId] = ctx.match as unknown as [string, 'done' | 'skip', string];
    const st = await getState(ctx.from.id);
    if (!st || st.step !== 'photos' || st.data.draftId !== draftId) {
      await ack(ctx, STALE_BTN);
      return void (await safe('photos.keyboard', () => dropKeyboard(ctx)));
    }
    const n = (st.data.photos ?? []).length;
    if (kind === 'skip' && n > 0) {                       // «Пропустить» не должна стереть загруженные фото
      await ack(ctx, `Фотографии уже загружены (${n}). Нажмите «Готово».`);
      return void (await tryMarkup(ctx, photoKb(draftId, false), 'photos.markup'));
    }
    await ack(ctx);
    await safe('photos.keyboard', () => dropKeyboard(ctx));
    await completePhotos(ctx, draftId);
  });

  // Обновление итогового сообщения альбома: текст ВСЕГДА строится из БД; после правки версия перепроверяется, поэтому устаревший
  // ответ параллельного запроса не может остаться последним. Если сообщение нельзя изменить — одно запасное сообщение (без спама).
  // Сообщение стало лишним (отмена, предпросмотр, другой черновик): удаляем именно его, а если нельзя — убираем кнопки.
  async function neutralize(api: any, chatId: number, msgId: number) {
    try { await api.deleteMessage(chatId, msgId); return; }
    catch (e) { console.error('album.delete', safeErr(e)); }
    await safe('album.neutralize', () => api.editMessageReplyMarkup(chatId, msgId, { reply_markup: new InlineKeyboard() }));
  }
  const albumPending = new Set<Promise<void>>();
  /** Для тестов: дождаться отложенных запасных отправок. */
  (bot as any).albumIdle = async () => { while (albumPending.size) await Promise.all([...albumPending]); };

  // Запасное сообщение, если итог нельзя отредактировать: с задержкой «пока поток фото не затих», для актуальной версии.
  // Окно ожидания не блокирует обработку следующих апдейтов (отдельная отложенная задача). После отправки версия перепроверяется:
  // запоздавшее сообщение устаревшей версии удаляется и не подменяет актуальное; если актуальная версия ещё не показана — новая попытка.
  function scheduleAlbumFallback(api: any, chatId: number, uid: number, mg: string, draftId: string | null, rev: number, chain = 0) {
    const retry = (nextRev: number, c: number) => { if (c < 12) scheduleAlbumFallback(api, chatId, uid, mg, draftId, nextRev, c); };
    const job = (async () => {
      await new Promise((r) => setTimeout(r, albumTuning.settleMs));
      const c = await albumCounters(uid, mg);
      if (!c || c.draftId !== draftId || c.step !== 'photos' || c.rev !== rev) return;     // пришли новые фото — ими займётся их обработчик
      if (c.shown >= c.rev) return;
      if (!(await claimAlbumFallback(uid, mg, draftId, rev))) return;                      // занято: по завершении занявший сам перепроверит версию
      let m: { message_id: number };
      try { m = await api.sendMessage(chatId, albumText(c, photoLimit()), { reply_markup: photoKb(draftId ?? '', false) }); }
      catch (e) { console.error('album.fallback', safeErr(e)); await releaseAlbumSend(uid, mg, draftId); if (chain < 2) retry(rev, chain + 1); return; }
      const r = await adoptFallback(uid, mg, { draftId, msg: m.message_id, rev });
      if (r.result === 'gone') return void (await neutralize(api, chatId, m.message_id));        // отмена/предпросмотр/другой черновик
      if (r.result === 'stale') {                                                              // за время отправки версия устарела
        await neutralize(api, chatId, m.message_id);
        if (r.cur && r.cur.shown < r.cur.rev) retry(r.cur.rev, chain + 1);
        return;
      }
      if (r.prevMsg && r.prevMsg !== m.message_id) await safe('album.prev', () => api.deleteMessage(chatId, r.prevMsg!));   // остаётся одно актуальное сообщение
    })().catch((e) => console.error('album.fallback', safeErr(e))).finally(() => { albumPending.delete(job); });
    albumPending.add(job);
  }

  // Обновление итогового сообщения альбома: текст ВСЕГДА строится из БД; после правки версия перепроверяется, поэтому устаревший
  // ответ параллельного запроса не может остаться последним. Кнопки есть только пока черновик на шаге «фото».
  async function syncAlbumMessage(ctx: any, mg: string, draftId: string | null) {
    const chatId = ctx.chat.id, uid = ctx.from.id, lim = photoLimit();
    let wroteKey: string | null = null, lastMsg: number | null = null;
    for (let i = 0; i < 8; i++) {
      const c = await albumCounters(uid, mg);
      if (!c || c.draftId !== draftId || !c.msg) {
        if (lastMsg) await neutralize(ctx.api, chatId, lastMsg);      // черновик отменён/заменён, пока правили: не оставляем живых кнопок
        return;
      }
      const key = `${c.rev}:${c.step}`;
      if (wroteKey === null ? c.shown >= c.rev : key === wroteKey) return;   // свою запись после правки перепроверяем: чужой запрос мог завершиться позже
      lastMsg = c.msg;
      const kb = c.step === 'photos' ? { reply_markup: photoKb(draftId ?? '', false) } : {};
      try { await ctx.api.editMessageText(chatId, c.msg, albumText(c, lim), kb); }
      catch (e) {
        if (!isNotModified(e)) {
          console.error('album.edit', safeErr(e));
          scheduleAlbumFallback(ctx.api, chatId, uid, mg, draftId, c.rev);
          return;
        }
      }
      wroteKey = key;
      await markAlbumShown(uid, mg, c.rev, draftId);
    }
  }

  bot.on('message:photo', async (ctx) => {
    const fileId = ctx.message.photo.at(-1)!.file_id; // самое большое разрешение
    const r = await addDraftPhoto(ctx.from.id, fileId, ctx.message.message_id, ctx.message.media_group_id);
    if (r.kind === 'nostate' || r.kind === 'dup' || r.kind === 'stale') return;
    if (r.kind === 'late') return void (await ctx.reply('Предпросмотр уже сформирован, эта фотография не добавлена. Чтобы изменить фото, отмените предпросмотр и начните заново.'));
    const lim = r.limit, draftId = r.draftId ?? '';
    // После первой фотографии «Пропустить» исчезает и из сообщения-запроса
    if (r.firstPhoto && r.promptMsg) await safe('photos.prompt', () => ctx.api.editMessageReplyMarkup(ctx.chat.id, r.promptMsg!, { reply_markup: photoKb(draftId, false) }));
    if (!r.album) {
      // Статусные сообщения несут ИНЛАЙН-кнопку: их можно редактировать (сообщения с обычной клавиатурой ответа Telegram править не даёт)
      const m = await safe('photos.reply', () => ctx.reply(r.kind === 'full' ? `${photoOverLimitText(lim)}\nНажмите «✅ Готово», чтобы продолжить.` : photoAddedText(r.count, lim), { reply_markup: photoKb(draftId, false) }));
      const sent = (m as any)?.message_id as number | undefined;
      if (sent) {                                      // пока шёл запрос, черновик могли отменить/завершить: лишнее сообщение убираем
        const st = await getState(ctx.from.id);
        if (!st || st.step !== 'photos' || (st.data.draftId ?? '') !== draftId) await neutralize(ctx.api, ctx.chat.id, sent);
      }
      return;
    }
    // Альбом: одно итоговое сообщение; право отправки у одного обработчика (под блокировкой, только пока шаг «фото» этого же черновика)
    const mg = ctx.message.media_group_id!;
    if (await claimAlbumSend(ctx.from.id, mg, r.draftId)) {
      try {
        const c = await albumCounters(ctx.from.id, mg);
        const m = await ctx.reply(albumText(c ?? { count: r.count, ok: r.album.ok, no: r.album.no }, lim), { reply_markup: photoKb(draftId, false) });
        // Запись id — после успешной отправки и только если черновик всё ещё тот же и на шаге «фото»; иначе сообщение нейтрализуется
        const ok = await setAlbumMessage(ctx.from.id, mg, m.message_id, { draftId: r.draftId, shownRev: c?.rev ?? 0 });
        if (!ok) await neutralize(ctx.api, ctx.chat.id, m.message_id);
      } catch (e) { console.error('album.send', safeErr(e)); await releaseAlbumSend(ctx.from.id, mg, r.draftId); }
    }
    await syncAlbumMessage(ctx, mg, r.draftId);
  });

  // ---- предпросмотр и публикация ----
  const draftToListing = async (d: Record<string, any>, phone: string | null, username?: string) => {
    const city = (await q('SELECT name, slug FROM cities WHERE slug=$1', [d.citySlug ?? 'almaty']))[0];
    return {
      id: '—', make: normalizeName(d.make), model: normalizeName(d.model), year: d.year, city: city?.name, city_slug: city?.slug, slug: '',
      price_day: d.priceDay || null, price_week: d.priceWeek || null, price_month: null, deposit: d.deposit ?? 0,
      taxi_apps: d.apps ?? [], no_downpayment: !!d.nodp, buyout: !!d.buyout, delivery: !!d.delivery,
      gearbox: d.gearbox, fuel: d.fuel, mileage_limit_km: null, fleet_terms: d.terms, status: 'draft',
      contact_phone: phone, contact_telegram: username,
    };
  };

  // Кнопки предпросмотра привязаны к draftId (UUID, 36 символов): «pub:ok:<uuid>» = 43 байта < лимита Telegram в 64.
  const PUB_RE = /^pub:(ok|no):([\w-]{1,50})$/;
  const STALE_PREVIEW = 'Этот предпросмотр уже неактуален';
  const dropKeyboard = (ctx: any) => ctx.editMessageReplyMarkup({ reply_markup: new InlineKeyboard() }).catch(() => {});

  async function showPreview(ctx: any, d: Record<string, any>) {
    const u = await me(ctx);
    if (!d.draftId) {   // черновик очень старой версии без идентификатора: присваиваем и сохраняем (только пока он в preview)
      d.draftId = randomUUID();
      await q(`UPDATE bot_state SET data=jsonb_set(data,'{draftId}',to_jsonb($2::text)) WHERE tg_id=$1 AND step='preview' AND data->>'draftId' IS NULL`, [ctx.from.id, d.draftId]);
      d.draftId = (await q(`SELECT data->>'draftId' AS id FROM bot_state WHERE tg_id=$1 AND step='preview'`, [ctx.from.id]))[0]?.id ?? d.draftId;
    }
    const l = await draftToListing(d, u.phone, ctx.from.username);
    const caption = `👀 Предпросмотр:\n\n${listingCaption(l, { forChannel: true })}\n\nНажимая «Отправить», вы соглашаетесь, что кнопки связи с вами будут видны водителям в канале и на сайте.`;
    const kb = new InlineKeyboard().text('✅ Отправить на модерацию', `pub:ok:${d.draftId}`).row().text('❌ Отменить', `pub:no:${d.draftId}`);
    const first = (d.photos ?? [])[0];
    if (first) await ctx.replyWithPhoto(first, { caption, reply_markup: kb });
    else await ctx.reply(caption, { reply_markup: kb });
  }

  // Старые кнопки без draftId (до обновления) ничего не меняют; актуальный предпросмотр показывается заново с новыми кнопками.
  bot.callbackQuery(/^pub:(ok|no)$/, async (ctx) => {
    await ctx.answerCallbackQuery({ text: STALE_PREVIEW });
    await dropKeyboard(ctx);
    const cur = (await q(`SELECT data FROM bot_state WHERE tg_id=$1 AND step='preview'`, [ctx.from.id]))[0];
    if (cur) await showPreview(ctx, cur.data).catch((e) => console.error('preview', e));
  });

  bot.callbackQuery(/^pub:no:/, async (ctx) => {
    const m = PUB_RE.exec(ctx.callbackQuery.data);
    // Атомарно: тот же пользователь, шаг preview и тот же draftId. Иначе — устаревшая кнопка, ничего не удаляется.
    const claimed = m && (await q(`DELETE FROM bot_state WHERE tg_id=$1 AND step='preview' AND data->>'draftId'=$2 RETURNING 1`, [ctx.from.id, m[2]]))[0];
    if (!claimed) { await ctx.answerCallbackQuery({ text: STALE_PREVIEW }); return void (await dropKeyboard(ctx)); }
    await ctx.answerCallbackQuery();
    await dropKeyboard(ctx);
    await ctx.reply('Отменено.', { reply_markup: mainMenu });
  });

  // Публикация разделена на независимые этапы: 1) сохранение объявления (БД, атомарно с «забиранием» черновика),
  // 2) снятие кнопок, 3) подтверждение владельцу, 4) уведомление администраторов. Сбой этапов 2–4 не откатывает этап 1
  // и не мешает остальным. В журнал пишутся только тип и код ошибки — без текста, токенов и персональных данных.
  const safeErr = (e: any) => [e?.name, e?.code, e?.error_code].filter(Boolean).join(':') || 'error';
  const safe = async <T>(label: string, fn: () => Promise<T>): Promise<T | undefined> => { try { return await fn(); } catch (e) { console.error(label, safeErr(e)); return undefined; } };

  bot.callbackQuery(/^terms:ok:[\w-]{1,50}$/, async (ctx) => {
    try {
      const uid = (await me(ctx)).id;
      await withTx((tx) => recordTermsConsent(tx, uid));
      await safe('terms.ack', () => ctx.answerCallbackQuery({ text: 'Правила приняты' }));
      await safe('terms.keyboard', () => dropKeyboard(ctx));
      await safe('terms.reply', () => ctx.reply('Спасибо. Теперь нажмите «Отправить на модерацию» под предпросмотром ещё раз.'));
    } catch (e) { console.error('terms.accept', safeErr(e)); await safe('terms.ack', () => ctx.answerCallbackQuery({ text: 'Не удалось сохранить. Повторите.' })); }
  });

  bot.callbackQuery(/^pub:ok:/, async (ctx) => {
    const m = PUB_RE.exec(ctx.callbackQuery.data);
    const stale = async () => { await safe('publish.ack', () => ctx.answerCallbackQuery({ text: STALE_PREVIEW })); await safe('publish.keyboard', () => dropKeyboard(ctx)); };
    let d: Record<string, any> | undefined, u: any;
    try {
      // До сохранения черновик НЕ удаляется: любой сбой здесь оставляет его на месте.
      d = m ? (await q(`SELECT data FROM bot_state WHERE tg_id=$1 AND step='preview' AND data->>'draftId'=$2`, [ctx.from.id, m[2]]))[0]?.data : undefined;
      if (!d) return void (await stale());
      await safe('publish.ack', () => ctx.answerCallbackQuery());   // ошибка подтверждения callback не прерывает сохранение
      u = (await q('SELECT id, phone FROM users WHERE id=$1', [(await me(ctx)).id]))[0];   // актуальные данные владельца
      if (!u) throw new Error('owner missing');
      if (process.env.BOT_REQUIRE_TERMS !== '0' && !(await hasAcceptedTerms(u.id))) {   // '0' — только для тестов, не связанных с согласием
             // согласие с правилами обязательно во всех каналах размещения (на сайте — флажок)
        const base = config.siteUrl.replace(/\/$/, '');
        const kb = new InlineKeyboard().url('Правила сервиса', `${base}/terms/`).url('Конфиденциальность', `${base}/privacy/`).row().text('✅ Принимаю правила', `terms:ok:${m![2]}`);
        return void (await safe('publish.terms', () => ctx.reply('Чтобы разместить объявление, примите правила сервиса и политику конфиденциальности. Нажмите «Принимаю», затем снова «Отправить на модерацию».', { reply_markup: kb })));
      }
    } catch (e) {
      console.error('publish.prepare', safeErr(e));
      return void (await safe('publish.reply', () => ctx.reply('Не удалось сохранить объявление. Нажмите «Отправить на модерацию» ещё раз.')));
    }
    const draft = d;
    const draftId = m![2];
    const photoIds: string[] = (draft.photos ?? []).slice(0, photoLimit());   // черновик старой версии с >лимита фото не должен застревать на PhotoLimitError
    let res: { id: number; created: boolean };
    try {
      res = await createCarListingEx(u.id, {
        make: draft.make, model: draft.model, makeId: draft.makeId, modelId: draft.modelId, year: draft.year, citySlug: draft.citySlug ?? 'almaty',
        priceDay: draft.priceDay || undefined, priceWeek: draft.priceWeek || undefined, deposit: draft.deposit ?? 0,
        gearbox: draft.gearbox, fuel: draft.fuel, taxiApps: draft.apps ?? [], noDownpayment: !!draft.nodp, buyout: !!draft.buyout,
        delivery: !!draft.delivery, fleetTerms: draft.terms, contactPhone: u.phone ?? undefined, contactTelegram: ctx.from.username,
      }, {
        source: 'bot', photoFileIds: photoIds,
        idempotencyKey: `bot:${draftId}`,      // вторая линия защиты от дубликата
        // Черновик удаляется в той же транзакции, что и создание: при сбое откатывается всё и черновик остаётся; параллельное нажатие проиграет claim
        claim: async (tx) => (await tx.query(`DELETE FROM bot_state WHERE tg_id=$1 AND step='preview' AND data->>'draftId'=$2`, [ctx.from.id, draftId])).rowCount === 1,
      });
    } catch (e) {
      if (e instanceof ClaimLostError) return void (await stale());      // уже обработано другим нажатием/отменено
      console.error('publish.save', safeErr(e));
      return void (await safe('publish.reply', () => ctx.reply('Не удалось сохранить объявление. Нажмите «Отправить на модерацию» ещё раз.')));
    }
    // Объявление сохранено. Дальше — только уведомления; черновик не восстанавливается ни при каких ошибках.
    const { id, created } = res;
    await safe('publish.keyboard', () => dropKeyboard(ctx));
    await safe('publish.reply', () => ctx.reply(created
      ? `⏳ Объявление #${id} отправлено на модерацию. Мы сообщим, когда оно будет опубликовано.`
      : `Объявление #${id} уже отправлено на модерацию.`, { reply_markup: mainMenu }));
    if (created) await safe('publish.notifyAdmins', () => notifyAdmins(id));
  });

  // ---- текстовые шаги мастера ----
  bot.on('message:text', async (ctx) => {
    const text = ctx.message.text.trim();
    const st = await getState(ctx.from.id);
    if (st && ctx.chat.type === 'private' && await calcText(ctx, st)) return;     // ответ в калькуляторе
    if (!st) {
      if (ctx.chat.type !== 'private') return;
      return ctx.reply('Не понял вас. Выберите действие в меню или отправьте /start.', { reply_markup: mainMenu });
    }
    const d = st.data;
    if (!d.draftId) d.draftId = randomUUID();     // черновик старой версии без идентификатора
    const next = async (step: string, prompt: string, extra?: any) => { await setState(ctx.from.id, step, d); await ctx.reply(prompt, extra); };

    switch (st.step) {
      case 'make': {
        delete d.makeId; delete d.modelId; delete d.makeSlug;
        const ex = await safeCatalog(() => resolveMakeText(text));
        if (ex) { d.make = ex.name_en; d.makeId = ex.id; d.makeSlug = ex.slug; return next('model', 'Модель? Например: Camry'); }
        const hits = (await safeCatalog(() => searchCatalog({ q: text, kind: 'make', limit: 5 })))?.makes ?? [];
        if (hits.length) {
          d.pendingMake = text; await setState(ctx.from.id, 'make', d);
          const kb = new InlineKeyboard();
          for (const h of hits) kb.text(h.name_ru && h.name_ru !== h.name_en ? `${h.name_en} / ${h.name_ru}` : h.name_en, `cmk:${h.id}:${d.draftId}`).row();
          kb.text(`Оставить «${text.slice(0, 30)}»`, `cmk:0:${d.draftId}`);
          return ctx.reply('Выберите марку из списка или оставьте как написали:', { reply_markup: kb });
        }
        d.make = text; return next('model', 'Модель? Например: Camry');
      }
      case 'model': {
        delete d.modelId;
        if (d.makeSlug) {
          const ex = d.makeId ? await safeCatalog(() => resolveModelText(d.makeId, text)) : null;
          if (ex) { d.model = ex.name_en; d.modelId = ex.id; return next('year', 'Год выпуска? Например: 2021'); }
          const hits = (await safeCatalog(() => searchCatalog({ q: text, kind: 'model', makeSlug: d.makeSlug, limit: 5 })))?.models ?? [];
          if (hits.length) {
            d.pendingModel = text; await setState(ctx.from.id, 'model', d);
            const kb = new InlineKeyboard();
            for (const h of hits) kb.text(h.name_ru && h.name_ru !== h.name_en ? `${h.name_en} / ${h.name_ru}` : h.name_en, `cmo:${h.id}:${d.draftId}`).row();
            kb.text(`Оставить «${text.slice(0, 30)}»`, `cmo:0:${d.draftId}`);
            return ctx.reply('Выберите модель из списка или оставьте как написали:', { reply_markup: kb });
          }
        }
        d.model = text; return next('year', 'Год выпуска? Например: 2021');
      }
      case 'year': {
        const y = Number(text);
        if (!Number.isInteger(y) || y < 1990 || y > new Date().getFullYear() + 1) return ctx.reply('Введите год цифрами, например 2021');
        d.year = y;
        const cities = await q<{ slug: string; name: string }>('SELECT slug, name FROM cities ORDER BY id');
        return next('city', 'Город?', { reply_markup: cityKb(cities, d.draftId) });
      }
      case 'price_day': {
        const n = parseMoney(text);
        if (n === null) return ctx.reply('Введите сумму цифрами, например 15000 (или 0, если только за неделю)');
        d.priceDay = n;
        return next('price_week', 'Цена аренды за неделю (тенге)? Если не сдаёте на неделю — 0');
      }
      case 'price_week': {
        const n = parseMoney(text);
        if (n === null) return ctx.reply('Введите сумму цифрами или 0');
        if (!n && !d.priceDay) return ctx.reply('Нужна хотя бы одна цена: за сутки или за неделю.');
        d.priceWeek = n;
        return next('deposit', 'Размер залога (тенге)? Если без залога — 0');
      }
      case 'deposit': {
        const n = parseMoney(text);
        if (n === null) return ctx.reply('Введите сумму цифрами или 0');
        d.deposit = n; d.apps = d.apps ?? [];
        return next('opts', 'Отметьте подходящие условия, затем «Дальше»:', { reply_markup: optsKb(d, d.draftId) });
      }
      case 'terms': {
        if (text !== '-') d.terms = text.slice(0, 500);
        d.photoFrom = ctx.message.message_id;            // граница этапа: фото, отправленные раньше этого сообщения, к новому объявлению не относятся
        delete d.photos; delete d.photoMsgs; delete d.photoMgs; delete d.albums; delete d.photoPrompt;
        await setState(ctx.from.id, 'photos', d);
        const m = await ctx.reply(photoPromptText(), { reply_markup: photoKb(d.draftId, true) });
        // запоминаем сообщение-запрос: после первой фотографии из него убирается «Пропустить»
        await q(`UPDATE bot_state SET data=jsonb_set(data,'{photoPrompt}',to_jsonb($2::bigint)) WHERE tg_id=$1 AND step='photos' AND data->>'draftId'=$3`, [ctx.from.id, m.message_id, d.draftId]);
        return;
      }
      case 'photos': {
        if (SKIP_LABELS.has(text) && (d.photos ?? []).length > 0)      // устаревшая кнопка «Пропустить» не должна стереть загруженные фото
          return ctx.reply(`Фотографии уже загружены (${d.photos.length}). Нажмите «✅ Готово», чтобы продолжить.`, { reply_markup: photoKb(d.draftId, false) });
        if (text === '✅ Готово' || SKIP_LABELS.has(text)) return completePhotos(ctx);
        return ctx.reply('Отправьте фото или нажмите «✅ Готово».');
      }
      case 'preview':
        // «Готово»/«Пропустить» после перехода — повтор, дубль не создаём; любой другой текст повторно показывает актуальный предпросмотр
        if (text === '✅ Готово' || SKIP_LABELS.has(text)) return ctx.reply('Предпросмотр уже сформирован. Нажмите «✅ Отправить на модерацию» или «❌ Отменить» под ним.');
        return showPreview(ctx, d);
      case 'new_price': {
        // Ввод привязан к конкретному запросу (объявление + сообщение-запрос). Ответ на другое сообщение — неоднозначен: отклоняем.
        const replyTo = ctx.message.reply_to_message?.message_id;
        if (replyTo && d.promptMsg && replyTo !== d.promptMsg) return ctx.reply('Этот запрос цены устарел. Нажмите «💰 Изменить цену» у нужного автомобиля и введите сумму снова.');
        const n = parseMoney(text);
        if (!n || n <= 0 || n > 10_000_000) return ctx.reply(n && n > 10_000_000 ? 'Слишком большая сумма. Введите цену за сутки до 10 000 000, например 16000' : 'Введите сумму цифрами, например 16000');
        const u = await me(ctx);
        // Атомарно «забираем» ровно тот запрос, который был актуален при чтении: если за это время открыт другой — ничего не применяем и не трогаем новый запрос.
        const sd = await claimPriceInput(ctx.from.id, Number(d.id), Number(d.promptMsg ?? 0));
        if (!sd) return ctx.reply('Запрос цены изменился. Нажмите «💰 Изменить цену» у нужного автомобиля и введите сумму снова.');
        let r;
        try { r = await changePrice(sd.id, u.id, n); }
        catch (e) {
          console.error('changePrice', e);
          // вернуть ввод, только если за это время не открыт другой (новое состояние не затираем)
          await restorePriceInput(ctx.from.id, sd);
          return ctx.reply('Не удалось изменить цену. Отправьте сумму ещё раз.'); }
        if (sd.promptMsg) await ctx.api.editMessageReplyMarkup(ctx.chat.id, sd.promptMsg, { reply_markup: new InlineKeyboard() }).catch(() => {});
        if (!r) return ctx.reply('Объявление не найдено или недоступно.', { reply_markup: mainMenu });
        if (!r.changed) return ctx.reply(`Цена уже ${fmt(n)} ₸/сутки — без изменений.`, { reply_markup: mainMenu });
        // Исходная карточка управления обновляется (статус и клавиатура актуальные); если её нельзя править — присылаем новую.
        const c = await ownerCard(r.listing);
        let edited = false;
        if (sd.cardChat && sd.cardMsg) edited = await ctx.api.editMessageText(sd.cardChat, sd.cardMsg, c.text, { reply_markup: c.reply_markup }).then(() => true, () => false);
        if (!edited) await ctx.reply(c.text, { reply_markup: c.reply_markup });
        return ctx.reply(`✅ Цена обновлена: ${fmt(n)} ₸/сутки\n🚕 ${brandDisplay(r.listing.make)} ${r.listing.model}, ${r.listing.year}`, { reply_markup: mainMenu });
      }
      case 'reject_reason': {
        if (!isAdmin(ctx)) return;
        const admin = await me(ctx);
        await clearState(ctx.from.id);
        const ok = await rejectListing(d.id, admin.id, text, bot.api);
        return ctx.reply(ok ? `❌ #${d.id} отклонено.` : `#${d.id}: уже обработано`);
      }
    }
  });

  return bot;
}
