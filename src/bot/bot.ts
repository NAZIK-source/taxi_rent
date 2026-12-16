import { Bot, InlineKeyboard, Keyboard } from 'grammy';
import { q } from '../db.js';
import { config } from '../config.js';
import {
  addPhoto, archiveListing, createCarListing, getListing, listByOwner, setStatus, setUserPhone,
  updatePrice, upsertTelegramUser, OWNER_STATUSES,
} from '../services/listings.js';
import { listingCaption, syncChannel } from '../services/channel.js';

type State = { step: string; data: Record<string, any> };

async function getState(tgId: number): Promise<State | null> {
  const r = (await q('SELECT step, data FROM bot_state WHERE tg_id=$1', [tgId]))[0];
  return r ?? null;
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

export function createBot(token: string) {
  const bot = new Bot(token);

  bot.catch((err) => console.error('bot error', err.error));

  bot.command('start', async (ctx) => {
    const from = ctx.from!;
    const user = await upsertTelegramUser({ id: from.id, username: from.username, name: [from.first_name, from.last_name].filter(Boolean).join(' ') });
    await clearState(from.id);
    if (!user.phone) {
      await setState(from.id, 'phone');
      return ctx.reply(
        'Добро пожаловать в RentHub! Здесь вы разместите свои авто для аренды.\n\nПоделитесь номером телефона — он будет в объявлениях:',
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

  async function me(ctx: any) {
    const f = ctx.from!;
    return upsertTelegramUser({ id: f.id, username: f.username, name: f.first_name });
  }

  async function startAdd(ctx: any) {
    const u = await me(ctx);
    if (!u.phone) return ctx.reply('Сначала отправьте номер телефона: /start');
    await setState(ctx.from.id, 'make', {});
    await ctx.reply('Марка автомобиля? Например: Toyota', { reply_markup: { remove_keyboard: true } });
  }

  async function showMine(ctx: any) {
    const u = await me(ctx);
    const items = await listByOwner(u.id);
    if (!items.length) return ctx.reply('У вас пока нет объявлений. Нажмите «➕ Добавить авто».', { reply_markup: mainMenu });
    for (const l of items) {
      await ctx.reply(`${listingCaption(l)}\n\n👁 Просмотров: ${l.views}`, { reply_markup: ownerKeyboard(l.id) });
    }
  }

  const ownerKeyboard = (id: number) =>
    new InlineKeyboard()
      .text('💰 Цена', `price:${id}`).text('🟢 Свободна', `st:${id}:active`).row()
      .text('🔴 Занята', `st:${id}:rented`).text('⏸ Пауза', `st:${id}:paused`).row()
      .text('🗑 Удалить', `del:${id}`);

  // ---- кнопки владельца ----
  bot.callbackQuery(/^price:(\d+)$/, async (ctx) => {
    await setState(ctx.from.id, 'new_price', { id: Number(ctx.match[1]) });
    await ctx.answerCallbackQuery();
    await ctx.reply('Новая цена за сутки (тенге):');
  });

  bot.callbackQuery(/^st:(\d+):(\w+)$/, async (ctx) => {
    const status = ctx.match[2] as (typeof OWNER_STATUSES)[number];
    if (!OWNER_STATUSES.includes(status)) return ctx.answerCallbackQuery();
    const u = await me(ctx);
    const id = Number(ctx.match[1]);
    if (!(await setStatus(id, u.id, status))) return ctx.answerCallbackQuery({ text: 'Объявление не найдено', show_alert: true });
    await syncChannel(bot.api, id);
    await refreshCard(ctx, id);
    await ctx.answerCallbackQuery({ text: 'Статус обновлён' });
  });

  bot.callbackQuery(/^del:(\d+)$/, async (ctx) => {
    const id = Number(ctx.match[1]);
    await ctx.answerCallbackQuery();
    await ctx.reply('Удалить объявление?', { reply_markup: new InlineKeyboard().text('Да, удалить', `del_ok:${id}`).text('Нет', 'noop') });
  });
  bot.callbackQuery('noop', (ctx) => ctx.answerCallbackQuery());
  bot.callbackQuery(/^del_ok:(\d+)$/, async (ctx) => {
    const u = await me(ctx);
    const id = Number(ctx.match[1]);
    if (!(await archiveListing(id, u.id))) return ctx.answerCallbackQuery({ text: 'Не найдено', show_alert: true });
    await syncChannel(bot.api, id);
    await ctx.answerCallbackQuery({ text: 'Удалено' });
    await ctx.editMessageText('🗑 Объявление удалено.');
  });

  async function refreshCard(ctx: any, id: number) {
    const l = await getListing(id);
    if (l) await ctx.editMessageText(`${listingCaption(l)}\n\n👁 Просмотров: ${l.views}`, { reply_markup: ownerKeyboard(id) }).catch(() => {});
  }

  bot.callbackQuery(/^(gear|city):(.+)$/, async (ctx) => {
    const st = await getState(ctx.from.id);
    await ctx.answerCallbackQuery();
    if (!st) return;
    if (ctx.match[1] === 'city' && st.step === 'city') {
      st.data.citySlug = ctx.match[2];
      await setState(ctx.from.id, 'price', st.data);
      return ctx.reply('Цена аренды за сутки (тенге)? Например: 25000');
    }
    if (ctx.match[1] === 'gear' && st.step === 'gearbox') {
      st.data.gearbox = ctx.match[2] === 'none' ? undefined : ctx.match[2];
      await setState(ctx.from.id, 'photos', st.data);
      return ctx.reply('Отправьте фото автомобиля (можно несколько). Когда закончите — нажмите «Готово».', {
        reply_markup: new Keyboard().text('✅ Готово').text('Без фото').resized(),
      });
    }
  });

  // ---- контакт ----
  bot.on('message:contact', async (ctx) => {
    const c = ctx.message.contact;
    if (c.user_id !== ctx.from.id) return ctx.reply('Пожалуйста, отправьте свой собственный номер кнопкой.');
    const u = await me(ctx);
    await setUserPhone(u.id, c.phone_number.startsWith('+') ? c.phone_number : `+${c.phone_number}`);
    await clearState(ctx.from.id);
    await ctx.reply('Спасибо! Теперь можно добавлять автомобили.', { reply_markup: mainMenu });
  });

  // ---- фото ----
  bot.on('message:photo', async (ctx) => {
    const st = await getState(ctx.from.id);
    if (!st || st.step !== 'photos') return;
    const photos: string[] = st.data.photos ?? [];
    if (photos.length >= 8) return ctx.reply('Максимум 8 фото. Нажмите «Готово».');
    photos.push(ctx.message.photo.at(-1)!.file_id); // самое большое разрешение
    st.data.photos = photos;
    await setState(ctx.from.id, 'photos', st.data);
    await ctx.reply(`Фото принято (${photos.length}). Ещё фото или «✅ Готово».`);
  });

  // ---- текстовые шаги мастера ----
  bot.on('message:text', async (ctx) => {
    const text = ctx.message.text.trim();
    const st = await getState(ctx.from.id);
    if (!st) return;
    const d = st.data;
    const next = async (step: string, prompt: string, extra?: any) => { await setState(ctx.from.id, step, d); await ctx.reply(prompt, extra); };

    switch (st.step) {
      case 'make': d.make = text; return next('model', 'Модель? Например: Camry');
      case 'model': d.model = text; return next('year', 'Год выпуска? Например: 2021');
      case 'year': {
        const y = Number(text);
        if (!Number.isInteger(y) || y < 1980 || y > new Date().getFullYear() + 1) return ctx.reply('Введите год цифрами, например 2021');
        d.year = y;
        const cities = await q<{ slug: string; name: string }>('SELECT slug, name FROM cities ORDER BY id');
        const kb = new InlineKeyboard();
        cities.forEach((c) => kb.text(c.name, `city:${c.slug}`).row());
        return next('city', 'Город?', { reply_markup: kb });
      }
      case 'price': {
        const n = parseMoney(text);
        if (!n || n <= 0) return ctx.reply('Введите сумму цифрами, например 25000');
        d.priceDay = n; return next('deposit', 'Размер залога (тенге)? Если без залога — 0');
      }
      case 'deposit': {
        const n = parseMoney(text);
        if (n === null) return ctx.reply('Введите сумму цифрами или 0');
        d.deposit = n;
        return next('gearbox', 'Коробка передач?', {
          reply_markup: new InlineKeyboard().text('Автомат', 'gear:auto').text('Механика', 'gear:manual').row().text('Пропустить', 'gear:none'),
        });
      }
      case 'photos': {
        if (text === '✅ Готово' || text === 'Без фото') return finishAdd(ctx, d);
        return ctx.reply('Отправьте фото или нажмите «✅ Готово».');
      }
      case 'new_price': {
        const n = parseMoney(text);
        if (!n || n <= 0) return ctx.reply('Введите сумму цифрами, например 25000');
        const u = await me(ctx);
        if (!(await updatePrice(d.id, u.id, n))) { await clearState(ctx.from.id); return ctx.reply('Объявление не найдено.'); }
        await clearState(ctx.from.id);
        await syncChannel(bot.api, d.id);
        return ctx.reply(`Цена обновлена: ${n.toLocaleString('ru-RU')} ₸/сутки`, { reply_markup: mainMenu });
      }
    }
  });

  async function finishAdd(ctx: any, d: Record<string, any>) {
    const u = await me(ctx);
    try {
      const id = await createCarListing(u.id, {
        make: d.make, model: d.model, year: d.year, citySlug: d.citySlug ?? 'almaty',
        priceDay: d.priceDay, deposit: d.deposit ?? 0, gearbox: d.gearbox,
        contactPhone: u.phone ?? undefined, contactTelegram: ctx.from.username,
      });
      for (const f of d.photos ?? []) await addPhoto(id, f);
      await clearState(ctx.from.id);
      await syncChannel(bot.api, id);
      await ctx.reply(`✅ Объявление опубликовано!\n${config.siteUrl}/cars/${id}`, { reply_markup: mainMenu });
    } catch (e) {
      console.error('finishAdd', e);
      await ctx.reply('Не удалось сохранить объявление. Проверьте данные и попробуйте /add ещё раз.');
    }
  }

  return bot;
}
