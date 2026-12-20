// Поиск автомобилей в боте (кнопка «🔎 Найти автомобиль», /search). Регистрация не нужна.
// Фильтры живут в callback_data (см. services/botSearch.ts), bot_state не используется: поиск не может затронуть
// черновик объявления, калькулятор или вход. Кнопки «устаревают» безопасно — каждая повторяет запрос по своим фильтрам.
// Свободного текстового ввода нет вообще (всё выбирается кнопками): нечего экранировать и нечем внедрять разметку;
// сообщения уходят без parse_mode, значения (названия, описание владельца) выводятся как обычный текст.
import { GrammyError, InlineKeyboard, type Bot, type InputFile } from 'grammy';
import { config, isPublicHttps } from '../config.js';
import { getContactLink, getListing, getPhoto } from '../services/listings.js';
import { listingCaption, listingUrl } from '../services/channel.js';
import { photoStorage } from '../services/photoStorage.js';
import { storedPhotoForTelegram } from '../services/telegramPhoto.js';
import { throttleHit } from '../services/throttle.js';
import {
  cityOptions, decodeFilters, EMPTY_F, encodeFilters, F_PATTERN, type Filters, GEARBOX_LABEL, makeOptions, modelOptions,
  PRICE_BUCKETS, type Resolved, resolveFilters, runSearch,
} from '../services/botSearch.js';
import { MENU, catalogUrl } from './menu.js';

const PAGE = 8;                       // кнопок выбора на странице (по 2 в ряд)
const MAX_RESULT_INDEX = 9999;
const CARD_CAPTION_MAX = 900;         // лимит подписи к фото у Telegram — 1024; запас под заголовок «Вариант N из M»
const priv = (ctx: any) => ctx.chat?.type === 'private';
const viewer = (ctx: any): number | null => ctx.dbUser?.id ?? null;
const notModified = (e: unknown) => e instanceof GrammyError && /message is not modified/i.test(e.description);

type View = { kind: 'text'; text: string; kb: InlineKeyboard } | { kind: 'photo'; media: string | InputFile; caption: string; kb: InlineKeyboard; fallbackText: string };

export function registerBotSearch(bot: Bot<any>) {
  const siteBtn = (kb: InlineKeyboard) => { if (isPublicHttps(config.siteUrl)) kb.url('🌐 Каталог на сайте', catalogUrl()).row(); return kb; };

  // ---- вывод: правим сообщение на месте, а если тип не совпал (фото ↔ текст) или правка невозможна — заменяем новым ----
  async function show(ctx: any, v: View) {
    const chatId = ctx.chat.id;
    const cur = ctx.callbackQuery?.message as any;
    const curIsPhoto = !!cur?.photo;
    const send = async () => {
      if (v.kind === 'text') return ctx.api.sendMessage(chatId, v.text, { reply_markup: v.kb });
      try { return await ctx.api.sendPhoto(chatId, v.media, { caption: v.caption, reply_markup: v.kb }); }
      catch (e) {                                          // фото не принято Telegram (устаревший file_id и т.п.) — показываем карточку текстом
        if (!(e instanceof GrammyError) || e.error_code >= 500) throw e;
        return ctx.api.sendMessage(chatId, v.fallbackText, { reply_markup: v.kb });
      }
    };
    if (!cur) return send();
    try {
      if (v.kind === 'text' && !curIsPhoto) { await ctx.api.editMessageText(chatId, cur.message_id, v.text, { reply_markup: v.kb }); return; }
      if (v.kind === 'photo' && curIsPhoto) { await ctx.api.editMessageMedia(chatId, cur.message_id, { type: 'photo', media: v.media, caption: v.caption }, { reply_markup: v.kb }); return; }
    } catch (e) {
      if (notModified(e)) return;
      // иная причина (сообщение удалено, фото не принято) — ниже отправим новое
    }
    await ctx.api.deleteMessage(chatId, cur.message_id).catch(() => {});
    return send();
  }

  // ---- «Главная» поиска: текущие фильтры и кнопки ----
  const line = (name: string, val?: string) => `${name}: ${val ?? 'любой'}`;
  async function hub(ctx: any, r: Resolved, note = '') {
    const f = r.f, code = encodeFilters(f);
    const total = (await runSearch(r, viewer(ctx), 0, 1)).total;
    const text = [
      '🔎 Поиск автомобиля',
      note,
      '',
      `📍 ${line('Город', r.city?.name)}`,
      `🚘 ${line('Марка', r.make?.name)}`,
      ...(r.make ? [`🚙 ${line('Модель', r.model?.name)}`] : []),
      `💰 Аренда в сутки: ${f.price !== undefined ? PRICE_BUCKETS[f.price].label : 'любая'}`,
      `⚙️ ${line('Коробка', f.gb ? GEARBOX_LABEL[f.gb] : undefined)}`,
      '',
      total ? `Подходит автомобилей: ${total}` : 'Подходящих автомобилей пока нет — измените условия.',
      'Любой фильтр можно пропустить: просто не выбирайте его.',
    ].filter((x, i) => x !== '' || i > 0).join('\n').replace(/\n{3,}/g, '\n\n');
    const kb = new InlineKeyboard()
      .text(`📍 Город`, `sr:l:c:${code}:0`).text('🚘 Марка', `sr:l:m:${code}:0`).row();
    if (r.make) kb.text('🚙 Модель', `sr:l:o:${code}:0`);
    kb.text('💰 Цена', `sr:l:p:${code}:0`).text('⚙️ Коробка', `sr:l:g:${code}:0`).row();
    kb.text(total ? `🔍 Показать (${total})` : '🔍 Показать', `sr:r:${code}:0`).row();
    kb.text('🔄 Сбросить', `sr:h:${EMPTY_F}`).row();
    siteBtn(kb);
    return show(ctx, { kind: 'text', text, kb });
  }

  // ---- выбор значения: списки со страницами ----
  type Opt = { id: number | string; label: string };
  async function options(kind: string, r: Resolved): Promise<{ title: string; opts: Opt[]; anyLabel: string } | null> {
    if (kind === 'c') return { title: '📍 Выберите город', anyLabel: 'Любой город', opts: (await cityOptions()).map((c) => ({ id: c.id, label: c.name })) };
    if (kind === 'm') return { title: '🚘 Выберите марку', anyLabel: 'Любая марка', opts: (await makeOptions()).map((m) => ({ id: m.id, label: m.name })) };
    if (kind === 'o') return r.make ? { title: `🚙 ${r.make.name}: выберите модель`, anyLabel: 'Любая модель', opts: (await modelOptions(r.make.id)).map((m) => ({ id: m.id, label: m.name })) } : null;
    if (kind === 'p') return { title: '💰 Аренда в сутки', anyLabel: 'Любая цена', opts: PRICE_BUCKETS.map((b, i) => ({ id: i, label: b.label })) };
    if (kind === 'g') return { title: '⚙️ Коробка передач', anyLabel: 'Любая коробка', opts: [{ id: 'a', label: 'Автомат' }, { id: 'm', label: 'Механика' }] };
    return null;
  }
  const shortLabel = (s: string) => (s.length > 28 ? s.slice(0, 27) + '…' : s);

  async function pick(ctx: any, kind: string, r: Resolved, page: number) {
    const o = await options(kind, r);
    if (!o) return hub(ctx, r, '⚠️ Сначала выберите марку.');
    const code = encodeFilters(r.f);
    const pages = Math.max(1, Math.ceil(o.opts.length / PAGE));
    const pg = Math.min(Math.max(0, page), pages - 1);
    const kb = new InlineKeyboard();
    kb.text(`✔ ${o.anyLabel}`, `sr:s:${kind}:${code}:`).row();
    const slice = o.opts.slice(pg * PAGE, pg * PAGE + PAGE);
    slice.forEach((x, i) => { kb.text(shortLabel(x.label), `sr:s:${kind}:${code}:${x.id}`); if (i % 2 === 1) kb.row(); });
    if (slice.length % 2 === 1) kb.row();
    if (pages > 1) {
      if (pg > 0) kb.text('◀', `sr:l:${kind}:${code}:${pg - 1}`);
      kb.text(`${pg + 1}/${pages}`, 'sr:nop');
      if (pg < pages - 1) kb.text('▶', `sr:l:${kind}:${code}:${pg + 1}`);
      kb.row();
    }
    kb.text('‹ Назад', `sr:h:${code}`);
    const empty = o.opts.length === 0 ? '\n\nВ справочнике пока нет вариантов.' : '';
    return show(ctx, { kind: 'text', text: o.title + empty, kb });
  }

  async function applyChoice(kind: string, base: Filters, val: string): Promise<Filters | null> {
    const f: Filters = { ...base };
    if (kind === 'c') { if (val) { if (!/^\d{1,6}$/.test(val)) return null; f.city = Number(val); } else delete f.city; }
    else if (kind === 'm') { delete f.model; if (val) { if (!/^\d{1,6}$/.test(val)) return null; f.make = Number(val); } else delete f.make; }   // смена марки сбрасывает модель
    else if (kind === 'o') { if (val) { if (!/^\d{1,7}$/.test(val)) return null; f.model = Number(val); } else delete f.model; }
    else if (kind === 'p') { if (val) { if (!/^\d$/.test(val) || Number(val) >= PRICE_BUCKETS.length) return null; f.price = Number(val); } else delete f.price; }
    else if (kind === 'g') { if (val) { if (val !== 'a' && val !== 'm') return null; f.gb = val === 'a' ? 'auto' : 'manual'; } else delete f.gb; }
    else return null;
    return f;
  }

  // ---- результаты: одна карточка, «Назад/Далее» ----
  async function noResults(ctx: any, r: Resolved) {
    const code = encodeFilters(r.f);
    const kb = new InlineKeyboard();
    const rm: [string, Filters][] = [];
    const drop = (label: string, key: keyof Filters) => { const f = { ...r.f }; delete f[key]; if (key === 'make') delete f.model; rm.push([label, f]); };
    if (r.city) drop(`✖ Убрать город: ${r.city.name}`, 'city');
    if (r.model) drop(`✖ Убрать модель: ${r.model.name}`, 'model');
    if (r.make) drop(`✖ Убрать марку: ${r.make.name}`, 'make');
    if (r.f.price !== undefined) drop('✖ Убрать цену', 'price');
    if (r.f.gb) drop('✖ Убрать коробку', 'gb');
    for (const [label, f] of rm) kb.text(shortLabel(label), `sr:h:${encodeFilters(f)}`).row();
    kb.text('🔧 Изменить условия', `sr:h:${code}`).row();
    if (rm.length) kb.text('🔄 Сбросить поиск', `sr:h:${EMPTY_F}`).row();
    siteBtn(kb);
    const any = rm.length > 0;
    return show(ctx, { kind: 'text', text: any ? '😕 По вашим условиям автомобилей не найдено.\nПопробуйте убрать часть условий или посмотрите каталог на сайте.' : '😕 Пока нет опубликованных объявлений.\nЗагляните позже или посмотрите каталог на сайте.', kb });
  }

  async function card(ctx: any, r: Resolved, n: number) {
    const code = encodeFilters(r.f);
    let { total, items } = await runSearch(r, viewer(ctx), n, 1);
    if (!total) return noResults(ctx, r);
    if (!items.length) {                                       // список сократился: показываем последний
      n = total - 1;
      ({ total, items } = await runSearch(r, viewer(ctx), n, 1));
      if (!items.length) return noResults(ctx, r);
    }
    const l = items[0];
    const kb = new InlineKeyboard();
    if (n > 0) kb.text('◀ Назад', `sr:r:${code}:${n - 1}`);
    kb.text(`${n + 1}/${total}`, 'sr:nop');
    if (n + 1 < total) kb.text('Далее ▶', `sr:r:${code}:${n + 1}`);
    kb.row();
    if (isPublicHttps(config.siteUrl)) kb.url('🌐 Открыть объявление', listingUrl(l));
    kb.text('📞 Связаться', `sr:t:${Number(l.id)}`).row();
    kb.text('🔧 Фильтры', `sr:h:${code}`).text('🔄 Сбросить', `sr:h:${EMPTY_F}`);
    const head = `🔎 Вариант ${n + 1} из ${total}\n`;
    const caption = head + listingCaption(l, { forChannel: true, noStatus: true, maxLen: CARD_CAPTION_MAX });
    const text = head + listingCaption(l, { forChannel: true, noStatus: true, maxLen: 3500 });
    const photoId = Array.isArray(l.photo_ids) && l.photo_ids.length ? Number(l.photo_ids[0]) : null;
    const p = photoId ? await getPhoto(photoId) : null;           // фото отдаётся только у опубликованного объявления
    const media = p ? (p.tg_file_id ?? (p.storage_key ? await storedPhotoForTelegram(photoStorage(), p) : null)) : null;
    if (media) return show(ctx, { kind: 'photo', media, caption, kb, fallbackText: text });
    return show(ctx, { kind: 'text', text, kb });
  }

  // ---- связь с владельцем: по явной кнопке, через общий getContactLink (лимиты/блокировки/статистика) ----
  async function contact(ctx: any, id: number) {
    if ((await throttleHit(`srct:${ctx.from.id}`, 10 * 60_000)) > 20) return ctx.answerCallbackQuery({ text: 'Слишком часто. Попробуйте через несколько минут.', show_alert: true }).catch(() => {});
    const l = await getListing(id);
    if (!l || l.status !== 'active' || config.seoExcludeListingIds.includes(id)) return ctx.answerCallbackQuery({ text: 'Объявление уже недоступно. Нажмите «Фильтры» или «Сбросить» и найдите другое.', show_alert: true }).catch(() => {});
    const tg = await getContactLink(id, { kind: 'telegram' }, viewer(ctx));
    const wa = await getContactLink(id, { kind: 'whatsapp' }, viewer(ctx));
    if (!tg && !wa) return ctx.answerCallbackQuery({ text: 'Контакты владельца недоступны. Откройте объявление на сайте.', show_alert: true }).catch(() => {});
    await ctx.answerCallbackQuery().catch(() => {});
    const kb = new InlineKeyboard();
    if (tg) kb.url('✈️ Telegram', tg.url);
    if (wa) kb.url('💬 WhatsApp', wa.url);
    kb.row();
    if (isPublicHttps(config.siteUrl)) kb.url('🌐 Объявление на сайте', listingUrl(l));
    await ctx.api.sendMessage(ctx.chat.id, `📞 Связь с владельцем: ${String(l.title ?? '').slice(0, 80)} (#${Number(l.id)}).\nНапишите, что нашли объявление в TaxiRent.`, { reply_markup: kb });
  }

  // ---- вход ----
  const start = async (ctx: any) => {
    if (!priv(ctx)) return;
    const r = await resolveFilters({});
    await hub(ctx, r);
  };
  bot.hears(MENU.find, start);
  bot.command('search', start);

  // ---- кнопки ----
  const parse = async (ctx: any, code: string) => {
    const f = decodeFilters(code);
    if (!f) { await ctx.answerCallbackQuery({ text: 'Кнопка устарела — откройте поиск заново.' }).catch(() => {}); return null; }
    const r = await resolveFilters(f);
    return r;
  };
  const guard = async (ctx: any) => {
    if (priv(ctx)) return true;
    await ctx.answerCallbackQuery({ text: 'Поиск работает в личных сообщениях бота.' }).catch(() => {});
    return false;
  };

  bot.callbackQuery('sr:nop', (ctx) => ctx.answerCallbackQuery().catch(() => {}));
  bot.callbackQuery(new RegExp(`^sr:h:${F_PATTERN}$`), async (ctx) => {
    if (!(await guard(ctx))) return;
    const r = await parse(ctx, ctx.match[1]); if (!r) return;
    await ctx.answerCallbackQuery().catch(() => {});
    await hub(ctx, r, r.dropped ? '⚠️ Часть условий устарела и снята.' : '');
  });
  bot.callbackQuery(new RegExp(`^sr:l:([cmopg]):${F_PATTERN}:(\\d{1,3})$`), async (ctx) => {
    if (!(await guard(ctx))) return;
    const r = await parse(ctx, ctx.match[2]); if (!r) return;
    await ctx.answerCallbackQuery().catch(() => {});
    await pick(ctx, ctx.match[1], r, Number(ctx.match[3]));
  });
  bot.callbackQuery(new RegExp(`^sr:s:([cmopg]):${F_PATTERN}:(\\d{0,7}|[am])$`), async (ctx) => {
    if (!(await guard(ctx))) return;
    const r = await parse(ctx, ctx.match[2]); if (!r) return;
    const f = await applyChoice(ctx.match[1], r.f, ctx.match[3]);
    if (!f) return ctx.answerCallbackQuery({ text: 'Кнопка устарела — откройте поиск заново.' }).catch(() => {});
    await ctx.answerCallbackQuery().catch(() => {});
    const r2 = await resolveFilters(f);                                    // выбранное значение сверяется со справочником (в т.ч. модель ↔ марка)
    await hub(ctx, r2, r2.dropped ? '⚠️ Выбранное значение недоступно — условие снято.' : '');
  });
  bot.callbackQuery(new RegExp(`^sr:r:${F_PATTERN}:(\\d{1,4})$`), async (ctx) => {
    if (!(await guard(ctx))) return;
    const r = await parse(ctx, ctx.match[1]); if (!r) return;
    await ctx.answerCallbackQuery().catch(() => {});
    await card(ctx, r, Math.min(Number(ctx.match[2]), MAX_RESULT_INDEX));
  });
  bot.callbackQuery(/^sr:t:(\d{1,10})$/, async (ctx) => {
    if (!(await guard(ctx))) return;
    await contact(ctx, Number(ctx.match[1]));
  });
  // Любая другая кнопка «sr:…» (старый формат, повреждённая) — вежливый ответ вместо «вечной загрузки».
  bot.callbackQuery(/^sr:/, (ctx) => ctx.answerCallbackQuery({ text: 'Кнопка устарела — откройте поиск заново: /search' }).catch(() => {}));
}

