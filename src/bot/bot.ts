import { randomUUID } from 'node:crypto';
import { Bot, InlineKeyboard, Keyboard } from 'grammy';
import { isPublicHttps, config } from '../config.js';
import { q } from '../db.js';
import {
  archiveListing, brandDisplay, changeOwnerStatus, changePrice, ClaimLostError, createCarListingEx, getListing, listByOwner, normalizeName, OWNER_STATUSES,
  TAXI_APPS, TAXI_APP_LABEL, upsertTelegramUser,
} from '../services/listings.js';
import { channelPostUrl, fmt, listingCaption, listingUrl } from '../services/channel.js';
import { enqueueChannelSync } from '../services/channelQueue.js';
import { approveListing, rejectListing } from '../services/moderation.js';
import { listAdminTelegramIds } from '../services/adminAuth.js';
import { confirmPhoneViaTelegramContact, findUserByIdentity } from '../services/authIdentities.js';
import { IdentityConflictError, InvalidIdentityError } from '../services/authErrors.js';
import { challengeForStart, confirmChallengeByBot, START_TOKEN_RE } from '../services/telegramLogin.js';
import { startMessage } from './authNotice.js';
import { revokeAllSessions } from '../services/sessions.js';
import { throttleHit } from '../services/throttle.js';
import { photoLimit } from '../services/photoLimit.js';
import { addDraftPhoto, albumCounters, finishPhotos, setAlbumMessage } from '../services/draftPhotos.js';
import { activeDraftStep, claimPriceInput, restorePriceInput } from '../services/botState.js';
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

const mainMenu = new Keyboard().text('➕ Добавить авто').text('📋 Мои объявления').resized();

const optsKb = (d: Record<string, any>) => {
  const kb = new InlineKeyboard();
  for (const a of TAXI_APPS) kb.text(`${d.apps?.includes(a) ? '✅' : '⬜'} ${TAXI_APP_LABEL[a]}`, `opt:app:${a}`).row();
  kb.text(`${d.nodp ? '✅' : '⬜'} Без первоначального взноса`, 'opt:nodp').row();
  kb.text(`${d.buyout ? '✅' : '⬜'} Возможен выкуп`, 'opt:buyout').row();
  kb.text(`${d.delivery ? '✅' : '⬜'} Есть доставка`, 'opt:delivery').row();
  return kb.text('Дальше ➡️', 'opt:done');
};

/** Статус в карточке владельца — явно, словами. */
const OWNER_STATUS_TITLE: Record<string, string> = {
  active: '🟢 Свободна', rented: '🔴 Занята', paused: '⏸ На паузе', pending: '🕓 На модерации', rejected: '❌ Отклонено', blocked: '⛔ Заблокировано',
};

/**
 * Клавиатура владельца: только доступные переходы из текущего статуса (выбранный статус кнопкой не дублируется).
 * active: Занята, Пауза · rented: Свободна, Пауза · paused: Возобновить публикацию, Занята.
 */
export const ownerKeyboard = (l: any, post?: { message_id: number } | null) => {
  const kb = new InlineKeyboard();
  const st = (to: string, label: string) => kb.text(label, `st:${l.id}:${to}`);
  if (l.status === 'active') { st('rented', '🔴 Занята'); st('paused', '⏸ Пауза'); kb.row(); }
  else if (l.status === 'rented') { st('active', '🟢 Свободна'); st('paused', '⏸ Пауза'); kb.row(); }
  else if (l.status === 'paused') { st('active', '🟢 Возобновить публикацию'); st('rented', '🔴 Занята'); kb.row(); }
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
    if (!user.phone) {
      await setState(ctx.from!.id, 'phone');
      return ctx.reply(
        'Добро пожаловать в TaxiRent! Здесь водители находят авто в аренду под такси, а владельцы бесплатно размещают объявления.\n\nПоделитесь номером телефона — он будет в ваших объявлениях:',
        { reply_markup: new Keyboard().requestContact('📱 Отправить мой номер').resized().oneTime() },
      );
    }
    await ctx.reply('Выберите действие:', { reply_markup: mainMenu });
  });
  bot.command('cancel', async (ctx) => { await clearState(ctx.from!.id); await ctx.reply('Отменено.', { reply_markup: mainMenu }); });
  bot.command('add', (ctx) => startAdd(ctx));
  bot.command('my', (ctx) => showMine(ctx));
  bot.hears('➕ Добавить авто', (ctx) => startAdd(ctx));
  bot.hears('📋 Мои объявления', (ctx) => showMine(ctx));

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
    if (r === 'confirmed' && purpose === 'login') await upsertTelegramUser({ id: ctx.from.id, username: ctx.from.username, name: [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(' ') });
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
    await ctx.reply('Спасибо! Теперь можно добавлять автомобили.', { reply_markup: mainMenu });
  });

  async function startAdd(ctx: any) {
    const u = await me(ctx);
    if (!u.phone) return ctx.reply('Сначала отправьте номер телефона: /start');
    if (await activeDraftStep(ctx.from.id)) return ctx.reply('У вас есть незавершённое объявление. Продолжите ввод по последнему вопросу или отправьте /cancel, чтобы начать заново.');
    await setState(ctx.from.id, 'make', { draftId: randomUUID() });
    await ctx.reply('Марка автомобиля? Например: Toyota', { reply_markup: { remove_keyboard: true } });
  }

  async function showMine(ctx: any) {
    const u = await me(ctx);
    await q(`DELETE FROM bot_state WHERE tg_id=$1 AND step='new_price'`, [ctx.from.id]);   // незавершённый ввод цены не должен «поймать» следующее сообщение
    const items = await listByOwner(u.id);
    if (!items.length) return ctx.reply('У вас пока нет объявлений. Нажмите «➕ Добавить авто».', { reply_markup: mainMenu });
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
    await enqueueChannelSync(id);
    await ctx.answerCallbackQuery({ text: 'Удалено' });
    await ctx.editMessageText('🗑 Объявление удалено.');
  });

  // ---- модерация в Telegram (только ADMIN_TG_IDS) ----
  bot.callbackQuery(/^mod_(ok|no):(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCallbackQuery({ text: 'Нет доступа', show_alert: true });
    const id = Number(ctx.match[2]);
    const admin = await me(ctx);
    if (ctx.match[1] === 'ok') {
      const ok = await approveListing(id, admin.id, bot.api);
      await ctx.answerCallbackQuery({ text: ok ? 'Одобрено' : 'Уже обработано' });
      return void (await ctx.reply(ok ? `✅ #${id} одобрено и опубликовано` : `#${id}: уже обработано`));
    }
    if (await activeDraftStep(ctx.from.id)) return ctx.answerCallbackQuery({ text: 'Сначала завершите создание своего объявления или отправьте /cancel', show_alert: true });
    await setState(ctx.from.id, 'reject_reason', { id });
    await ctx.answerCallbackQuery();
    await ctx.reply(`Причина отклонения #${id} (напишите текстом, владелец её получит):`);
  });

  async function notifyAdmins(listingId: number) {
    const l = await getListing(listingId);
    if (!l) return;
    const photo = (await q<{ tg_file_id: string }>('SELECT tg_file_id FROM photos WHERE listing_id=$1 ORDER BY position LIMIT 1', [listingId]))[0];
    const kb = new InlineKeyboard().text('✅ Одобрить', `mod_ok:${listingId}`).text('❌ Отклонить', `mod_no:${listingId}`);
    const caption = `🆕 На модерацию #${listingId}\n\n${listingCaption(l)}`;
    for (const adminId of await listAdminTelegramIds()) {
      const send = photo ? bot.api.sendPhoto(adminId, photo.tg_file_id, { caption, reply_markup: kb }) : bot.api.sendMessage(adminId, caption, { reply_markup: kb });
      await send.catch((e) => console.error('notifyAdmins', safeErr(e)));
    }
  }

  // ---- кнопки мастера добавления ----
  bot.callbackQuery(/^(gear|city|fuel):(.+)$/, async (ctx) => {
    const st = await getState(ctx.from.id);
    await ctx.answerCallbackQuery();
    if (!st) return;
    const [kind, val] = [ctx.match[1], ctx.match[2]];
    const d = st.data;
    if (kind === 'city' && st.step === 'city') {
      d.citySlug = val;
      await setState(ctx.from.id, 'price_day', d);
      return ctx.reply('Цена аренды за сутки (тенге)? Например: 15000. Если только за неделю — 0');
    }
    if (kind === 'gear' && st.step === 'gearbox') {
      d.gearbox = val === 'none' ? undefined : val;
      await setState(ctx.from.id, 'fuel', d);
      return ctx.reply('Топливо?', {
        reply_markup: new InlineKeyboard().text('Газ', 'fuel:gas').text('Бензин', 'fuel:petrol').text('Гибрид', 'fuel:hybrid').row().text('Пропустить', 'fuel:none'),
      });
    }
    if (kind === 'fuel' && st.step === 'fuel') {
      d.fuel = val === 'none' ? undefined : val;
      await setState(ctx.from.id, 'terms', d);
      return ctx.reply('Условия автопарка кратко (график, комиссия, ограничения по пробегу). Если нет — отправьте «-»');
    }
  });

  bot.callbackQuery(/^opt:(.+)$/, async (ctx) => {
    const st = await getState(ctx.from.id);
    if (!st || st.step !== 'opts') return ctx.answerCallbackQuery();
    const d = st.data;
    const key = ctx.match[1];
    if (key === 'done') {
      await ctx.answerCallbackQuery();
      await setState(ctx.from.id, 'gearbox', d);
      return ctx.reply('Коробка передач?', {
        reply_markup: new InlineKeyboard().text('Автомат', 'gear:auto').text('Механика', 'gear:manual').row().text('Пропустить', 'gear:none'),
      });
    }
    if (key.startsWith('app:')) {
      const a = key.slice(4);
      const apps: string[] = d.apps ?? [];
      d.apps = apps.includes(a) ? apps.filter((x) => x !== a) : [...apps, a];
    } else if (key === 'nodp' || key === 'buyout' || key === 'delivery') d[key] = !d[key];
    await setState(ctx.from.id, 'opts', d);
    await ctx.answerCallbackQuery();
    await ctx.editMessageReplyMarkup({ reply_markup: optsKb(d) }).catch(() => {});
  });

  // ---- фото ----
  bot.on('message:photo', async (ctx) => {
    const fileId = ctx.message.photo.at(-1)!.file_id; // самое большое разрешение
    const r = await addDraftPhoto(ctx.from.id, fileId, ctx.message.message_id, ctx.message.media_group_id);
    if (r.kind === 'nostate' || r.kind === 'dup') return;
    if (r.kind === 'late') return void (await ctx.reply('Предпросмотр уже сформирован, эта фотография не добавлена. Чтобы изменить фото, отмените предпросмотр и начните заново.'));
    const doneKb = new Keyboard().text('✅ Готово').resized();           // после первой фотографии «Пропустить» убирается
    const lim = r.limit;
    if (!r.album) {
      return ctx.reply(r.kind === 'full' ? `${photoOverLimitText(lim)}\nНажмите «✅ Готово», чтобы продолжить.` : photoAddedText(r.count, lim), { reply_markup: doneKb });
    }
    // Альбом: одно служебное сообщение на весь альбом, дальше оно только редактируется по актуальным счётчикам.
    const mg = ctx.message.media_group_id!;
    if (r.album.first) {
      const m = await ctx.reply(albumText({ count: r.count, ok: r.album.ok, no: r.album.no }, lim), { reply_markup: doneKb });
      const cur = await setAlbumMessage(ctx.from.id, mg, m.message_id);
      if (cur && (cur.ok !== r.album.ok || cur.no !== r.album.no || cur.count !== r.count)) await ctx.api.editMessageText(ctx.chat.id, m.message_id, albumText(cur, lim)).catch(() => {});
      return;
    }
    const cur = await albumCounters(ctx.from.id, mg);
    if (cur?.msg) await ctx.api.editMessageText(ctx.chat.id, cur.msg, albumText(cur, lim)).catch(() => {});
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
  const safe = async (label: string, fn: () => Promise<unknown>) => { try { await fn(); } catch (e) { console.error(label, safeErr(e)); } };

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
        make: draft.make, model: draft.model, year: draft.year, citySlug: draft.citySlug ?? 'almaty',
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
    if (!st) {
      if (ctx.chat.type !== 'private') return;
      return ctx.reply('Не понял вас. Выберите действие в меню или отправьте /start.', { reply_markup: mainMenu });
    }
    const d = st.data;
    const next = async (step: string, prompt: string, extra?: any) => { await setState(ctx.from.id, step, d); await ctx.reply(prompt, extra); };

    switch (st.step) {
      case 'make': d.make = text; return next('model', 'Модель? Например: Camry');
      case 'model': d.model = text; return next('year', 'Год выпуска? Например: 2021');
      case 'year': {
        const y = Number(text);
        if (!Number.isInteger(y) || y < 1990 || y > new Date().getFullYear() + 1) return ctx.reply('Введите год цифрами, например 2021');
        d.year = y;
        const cities = await q<{ slug: string; name: string }>('SELECT slug, name FROM cities ORDER BY id');
        const kb = new InlineKeyboard();
        cities.forEach((c) => kb.text(c.name, `city:${c.slug}`).row());
        return next('city', 'Город?', { reply_markup: kb });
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
        return next('opts', 'Отметьте подходящие условия, затем «Дальше»:', { reply_markup: optsKb(d) });
      }
      case 'terms': {
        if (text !== '-') d.terms = text.slice(0, 500);
        return next('photos', photoPromptText(), {
          reply_markup: new Keyboard().text('✅ Готово').text(SKIP_LABEL).resized(),
        });
      }
      case 'photos': {
        if (SKIP_LABELS.has(text) && (d.photos ?? []).length > 0)      // устаревшая кнопка «Пропустить» не должна стереть загруженные фото
          return ctx.reply(`Фотографии уже загружены (${d.photos.length}). Нажмите «✅ Готово», чтобы продолжить.`, { reply_markup: new Keyboard().text('✅ Готово').resized() });
        if (text === '✅ Готово' || SKIP_LABELS.has(text)) {
          // Согласованный переход photos → preview в БД (актуальные фото, без потерь); повторное «Готово» ничего не делает
          const fin = await finishPhotos(ctx.from.id);
          if (!fin) return;
          if (fin.trimmedTo) await ctx.reply(`📷 В объявление войдут первые ${fin.trimmedTo} фото.`);
          try {
            await ctx.reply('Формирую предпросмотр…', { reply_markup: { remove_keyboard: true } });
            return await showPreview(ctx, fin.data);
          } catch (e) {
            // Telegram не принял предпросмотр: возвращаем шаг «фото» с теми же данными — «Готово» можно нажать снова
            console.error('preview', e);
            await q(`UPDATE bot_state SET step='photos' WHERE tg_id=$1 AND step='preview' AND data->>'draftId' IS NOT DISTINCT FROM $2::text`, [ctx.from.id, fin.data.draftId ?? null]);
            return ctx.reply('Не удалось показать предпросмотр. Черновик сохранён — нажмите «✅ Готово» ещё раз.', { reply_markup: new Keyboard().text('✅ Готово').resized() }).catch(() => {});
          }
        }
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
