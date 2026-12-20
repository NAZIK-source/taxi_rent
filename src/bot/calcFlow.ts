// Диалоги главного меню: каталог, кабинет, канал, сообщества, помощь и два калькулятора.
// Калькулятор хранит прогресс в bot_state под шагом «calc:<вид>» — такое состояние не считается черновиком объявления
// (см. activeDraftStep), а при незавершённом объявлении калькулятор не запускается, чтобы не затереть его ввод.
// Регистрация и телефон не нужны: аккаунт создаёт общее промежуточное звено бота, как и для остальных функций.
import { InlineKeyboard, type Bot, type Keyboard } from 'grammy';
import { q } from '../db.js';
import { config } from '../config.js';
import { CalcKind, driverText, money, ownerText, parseAmount, stepsOf, type DriverInput, type OwnerInput } from '../services/calculators.js';
import { type BotLinks, LEGACY, MENU, cabinetUrl, catalogUrl, helpText } from './menu.js';

type St = { step: string; data: Record<string, any> };
export const isCalcStep = (step: string) => step.startsWith('calc:');
const getSt = async (id: number): Promise<St | null> => (await q('SELECT step, data FROM bot_state WHERE tg_id=$1', [id]))[0] ?? null;
const putSt = (id: number, step: string, data: Record<string, any>) =>
  q(`INSERT INTO bot_state (tg_id, step, data) VALUES ($1,$2,$3) ON CONFLICT (tg_id) DO UPDATE SET step=$2, data=$3, updated_at=now()`, [id, step, data]);
const L: Record<string, CalcKind> = { d: 'driver', o: 'owner' };
const code = (k: CalcKind) => (k === 'driver' ? 'd' : 'o');
const priv = (ctx: any) => ctx.chat?.type === 'private';
const isHttps = (u: string) => /^https:\/\//.test(u);
/** Telegram отвергает http/localhost в url-кнопках — тогда ссылка уходит текстом. */
const urlRow = (kb: InlineKeyboard, label: string, url?: string) => { if (url && isHttps(url)) kb.url(label, url).row(); return kb; };

type Deps = {
  links: BotLinks;
  getMenu: () => Keyboard;
  startAdd: (ctx: any) => Promise<unknown>;
  showMine: (ctx: any) => Promise<unknown>;
};

export function registerBotMenu(bot: Bot<any>, deps: Deps) {
  const { links } = deps;
  const menu = () => deps.getMenu();

  // ---- ссылки ----
  bot.hears([MENU.add, LEGACY.add], (ctx) => priv(ctx) ? deps.startAdd(ctx) : undefined);
  bot.hears([MENU.mine, LEGACY.mine], (ctx) => priv(ctx) ? deps.showMine(ctx) : undefined);

  bot.hears(MENU.find, async (ctx) => {
    if (!priv(ctx)) return;
    const kb = urlRow(new InlineKeyboard(), '🔎 Открыть каталог', catalogUrl());
    await ctx.reply(isHttps(catalogUrl()) ? 'Каталог автомобилей TaxiRent: фильтры по городу, цене, топливу и коробке. Поиск прямо в боте появится позже.' : `Каталог: ${catalogUrl()}`, { reply_markup: kb });
  });
  bot.hears(MENU.cabinet, async (ctx) => {
    if (!priv(ctx)) return;
    const kb = urlRow(new InlineKeyboard(), '👤 Открыть кабинет', cabinetUrl());
    await ctx.reply('Личный кабинет — на сайте, аккаунт тот же, что и в боте. При входе выберите «Войти через Telegram».', { reply_markup: kb });
  });
  bot.hears(MENU.channel, async (ctx) => {
    if (!priv(ctx)) return;
    if (!links.channel) return ctx.reply('Канал скоро появится.');
    await ctx.reply('Новые автомобили, расчёты и советы для таксистов — в канале TaxiRent.', { reply_markup: urlRow(new InlineKeyboard(), '📢 Открыть канал', links.channel) });
  });
  bot.hears(MENU.drivers, async (ctx) => {
    if (!priv(ctx)) return;
    if (!links.driversChat) return ctx.reply('Чат водителей скоро откроется.');
    await ctx.reply('Чат водителей: вопросы по аренде, работе в такси и советы коллег. Соблюдайте правила чата.', { reply_markup: urlRow(new InlineKeyboard(), '💬 Войти в чат', links.driversChat) });
  });
  async function club(ctx: any) {
    if (!links.ownersClub) return ctx.reply('Клуб владельцев скоро откроется.');
    const has = ctx.dbUser?.id && (await q('SELECT 1 FROM listings WHERE owner_id=$1 LIMIT 1', [ctx.dbUser.id]))[0];
    if (!has) return ctx.reply('🔒 Клуб владельцев — для тех, кто сдаёт автомобили. Разместите объявление, и ссылка станет доступна.', { reply_markup: new InlineKeyboard().text('🚘 Сдать автомобиль', 'cl:add') });
    await ctx.reply('Клуб владельцев: обмен опытом по сдаче автомобилей, условия, договоры, надёжные арендаторы.', { reply_markup: urlRow(new InlineKeyboard(), '🔒 Войти в клуб', links.ownersClub) });
  }
  bot.hears(MENU.club, async (ctx) => { if (priv(ctx)) await club(ctx); });

  const help = async (ctx: any) => {
    if (!priv(ctx)) return;
    const kb = new InlineKeyboard();
    urlRow(kb, '💬 Написать в поддержку', links.support);
    urlRow(kb, 'Правила сервиса', `${config.siteUrl}/terms/`);
    urlRow(kb, 'Политика конфиденциальности', `${config.siteUrl}/privacy/`);
    await ctx.reply(helpText(links), { reply_markup: kb });
  };
  bot.hears(MENU.help, help);
  bot.command('help', help);

  // ---- калькуляторы ----
  const calcMenu = async (ctx: any) => {
    if (!priv(ctx)) return;
    const kb = new InlineKeyboard().text('🚕 Чистый заработок водителя', 'cl:n:d').row().text('🚘 Доходность арендодателя', 'cl:n:o');
    await ctx.reply('🧮 Калькуляторы TaxiRent. Регистрация не нужна: ответьте на несколько вопросов — получите расчёт на месяц.', { reply_markup: kb });
  };
  bot.hears(MENU.calc, calcMenu);
  bot.command('calc', calcMenu);

  const ask = async (ctx: any, kind: CalcKind, idx: number) => {
    const steps = stepsOf(kind), s = steps[idx];
    const kb = new InlineKeyboard();
    if (s.def !== undefined) kb.text(`Пропустить (${s.def < 0 ? 'как рабочие дни' : s.unit === 'percent' ? `${s.def}%` : s.unit === 'money' ? money(s.def) : `${s.def}`})`, `cl:s:${code(kind)}:${idx}`).row();
    kb.text('❌ Отмена', 'cl:x');
    await ctx.reply(`Шаг ${idx + 1} из ${steps.length}. ${s.prompt}`, { reply_markup: kb });
  };

  async function startCalc(ctx: any, kind: CalcKind) {
    const st = await getSt(ctx.from.id);
    if (st && !isCalcStep(st.step) && !['phone', 'new_price'].includes(st.step)) {
      return ctx.reply('Сначала завершите текущее действие или отправьте /cancel, потом откройте калькулятор.');
    }
    await putSt(ctx.from.id, `calc:${kind}`, { idx: 0, vals: [] });
    await ask(ctx, kind, 0);
  }

  async function finish(ctx: any, kind: CalcKind, vals: number[]) {
    await q('DELETE FROM bot_state WHERE tg_id=$1 AND step LIKE $2', [ctx.from.id, 'calc:%']);
    const o: any = Object.fromEntries(stepsOf(kind).map((s, i) => [s.key, vals[i]]));
    const kb = new InlineKeyboard();
    if (kind === 'driver') {
      urlRow(kb, '🔎 Найти автомобиль', catalogUrl());
      kb.text('🔁 Пересчитать', 'cl:n:d').row();
    } else {
      kb.text('🚘 Сдать автомобиль', 'cl:add').row().text('🔁 Пересчитать', 'cl:n:o').row();
    }
    urlRow(kb, '👤 Личный кабинет', cabinetUrl());
    urlRow(kb, '📢 Канал TaxiRent', links.channel);
    if (kind === 'driver') urlRow(kb, '💬 Чат водителей', links.driversChat);
    else if (links.ownersClub) kb.text('🔒 Клуб владельцев', 'cl:club').row();
    await ctx.reply(kind === 'driver' ? driverText(o as DriverInput) : ownerText(o as OwnerInput), { reply_markup: kb });
  }

  async function advance(ctx: any, kind: CalcKind, idx: number, vals: number[], value: number) {
    vals[idx] = value;
    const next = idx + 1;
    if (next >= stepsOf(kind).length) return finish(ctx, kind, vals);
    await putSt(ctx.from.id, `calc:${kind}`, { idx: next, vals });
    await ask(ctx, kind, next);
  }

  const dropKb = (ctx: any) => ctx.editMessageReplyMarkup({ reply_markup: new InlineKeyboard() }).catch(() => {});
  const stale = (ctx: any) => ctx.answerCallbackQuery({ text: 'Это сообщение устарело — начните расчёт заново: /calc' }).catch(() => {});

  bot.callbackQuery(/^cl:n:([do])$/, async (ctx) => { await ctx.answerCallbackQuery().catch(() => {}); if (priv(ctx)) await startCalc(ctx, L[ctx.match[1]]); });
  bot.callbackQuery(/^cl:s:([do]):(\d{1,2})$/, async (ctx) => {
    const kind = L[ctx.match[1]], idx = Number(ctx.match[2]);
    const st = await getSt(ctx.from.id);
    if (!st || st.step !== `calc:${kind}` || st.data.idx !== idx) return stale(ctx);
    const def = stepsOf(kind)[idx]?.def;
    if (def === undefined) return stale(ctx);
    await ctx.answerCallbackQuery().catch(() => {}); await dropKb(ctx);
    await advance(ctx, kind, idx, st.data.vals ?? [], def);
  });
  bot.callbackQuery('cl:x', async (ctx) => {
    const st = await getSt(ctx.from.id);
    if (!st || !isCalcStep(st.step)) return stale(ctx);
    await q('DELETE FROM bot_state WHERE tg_id=$1 AND step LIKE $2', [ctx.from.id, 'calc:%']);
    await ctx.answerCallbackQuery().catch(() => {}); await dropKb(ctx);
    await ctx.reply('Расчёт отменён.', { reply_markup: menu() });
  });
  bot.callbackQuery('cl:add', async (ctx) => { await ctx.answerCallbackQuery().catch(() => {}); if (priv(ctx)) await deps.startAdd(ctx); });
  bot.callbackQuery('cl:club', async (ctx) => { await ctx.answerCallbackQuery().catch(() => {}); if (priv(ctx)) await club(ctx); });

  /** Текстовый ответ в состоянии «calc:*». true — сообщение обработано. */
  return async function calcText(ctx: any, st: St): Promise<boolean> {
    if (!isCalcStep(st.step)) return false;
    const kind: CalcKind = st.step === 'calc:owner' ? 'owner' : 'driver';
    const steps = stepsOf(kind), idx = Number(st.data.idx ?? 0), s = steps[idx];
    if (!s) { await q('DELETE FROM bot_state WHERE tg_id=$1', [ctx.from.id]); await ctx.reply('Расчёт сброшен. Откройте калькулятор заново: /calc', { reply_markup: menu() }); return true; }
    const n = parseAmount(ctx.message.text, s);
    if (n === null) {
      const range = s.unit === 'money' ? `от ${money(s.min)} до ${money(s.max)}` : s.unit === 'percent' ? `от ${s.min} до ${s.max}%` : `от ${s.min} до ${s.max}`;
      await ctx.reply(`Нужно число ${range}. Примеры: 35000, 35к, 12,5. Попробуйте ещё раз или нажмите «Отмена».`);
      return true;
    }
    await advance(ctx, kind, idx, st.data.vals ?? [], n);
    return true;
  };
}

