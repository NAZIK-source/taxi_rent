// Диалоги главного меню: каталог, кабинет, канал, сообщества, помощь и два калькулятора.
// Калькулятор хранит прогресс в bot_state под шагом «calc:<вид>» — такое состояние не считается черновиком объявления
// (см. activeDraftStep), а при незавершённом объявлении калькулятор не запускается, чтобы не затереть его ввод.
// Регистрация и телефон не нужны: аккаунт создаёт общее промежуточное звено бота, как и для остальных функций.
import { randomBytes } from 'node:crypto';
import { InlineKeyboard, type Bot, type Keyboard } from 'grammy';
import { q } from '../db.js';
import { config } from '../config.js';
import { CalcKind, driverText, money, ownerText, parseAmount, stepsOf, type DriverInput, type OwnerInput } from '../services/calculators.js';
import { type BotLinks, LEGACY, MENU, cabinetUrl, catalogUrl, helpText } from './menu.js';

type St = { step: string; data: Record<string, any> };
export const isCalcStep = (step: string) => step.startsWith('calc:');
const getSt = async (id: number): Promise<St | null> => (await q('SELECT step, data FROM bot_state WHERE tg_id=$1', [id]))[0] ?? null;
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
    await ctx.reply('Клуб владельцев: обмен опытом по сдаче автомобилей, условия, договоры, надёжные арендаторы. Вступление — по заявке, её рассматривает администрация группы.', { reply_markup: urlRow(new InlineKeyboard(), '🔒 Войти в клуб', links.ownersClub) });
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
  // Каждый расчёт — отдельная сессия: bot_state(step='calc:<вид>', data={sid, idx, vals}). Кнопки и ответы привязаны к sid и номеру шага,
  // а ВСЕ записи — атомарные условные UPDATE/DELETE по (tg_id, step, sid, idx): запоздавшее действие не затронет ни новый расчёт,
  // ни черновик объявления, ни любое другое состояние (условие просто не совпадёт и строка не изменится).
  const newSid = () => randomBytes(4).toString('hex');
  const calcMenu = async (ctx: any) => {
    if (!priv(ctx)) return;
    const kb = new InlineKeyboard().text('🚕 Чистый заработок водителя', 'cl:n:d').row().text('🚘 Доходность арендодателя', 'cl:n:o');
    await ctx.reply('🧮 Калькуляторы TaxiRent. Регистрация не нужна: ответьте на несколько вопросов — получите расчёт на месяц (30 дней).', { reply_markup: kb });
  };
  bot.hears(MENU.calc, calcMenu);
  bot.command('calc', calcMenu);

  const skipLabel = (s: { def?: number; unit: string }) =>
    `Пропустить (${s.unit === 'percent' ? `${s.def}%` : s.unit === 'money' ? money(s.def!) : `${s.def}`})`;
  const ask = async (ctx: any, kind: CalcKind, sid: string, idx: number) => {
    const steps = stepsOf(kind), s = steps[idx];
    const kb = new InlineKeyboard();
    if (s.def !== undefined) kb.text(skipLabel(s), `cl:s:${code(kind)}:${sid}:${idx}`).row();
    kb.text('❌ Отмена', `cl:x:${sid}`);
    await ctx.reply(`Шаг ${idx + 1} из ${steps.length}. ${s.prompt}`, { reply_markup: kb });
  };

  /** Начать новый расчёт: создаёт сессию или заменяет ТОЛЬКО чужую расчётную (calc:*); любое другое состояние остаётся нетронутым. */
  async function startCalc(ctx: any, kind: CalcKind, onlyIfFree = false) {
    const sid = newSid();
    const data = JSON.stringify({ sid, idx: 0, vals: [] });
    const sql = onlyIfFree
      ? `INSERT INTO bot_state (tg_id, step, data) VALUES ($1,$2,$3::jsonb) ON CONFLICT (tg_id) DO NOTHING RETURNING 1`
      : `INSERT INTO bot_state (tg_id, step, data) VALUES ($1,$2,$3::jsonb)
         ON CONFLICT (tg_id) DO UPDATE SET step=$2, data=$3::jsonb, updated_at=now() WHERE bot_state.step LIKE 'calc:%' RETURNING 1`;
    const ok = (await q(sql, [ctx.from.id, `calc:${kind}`, data]))[0];
    if (!ok) return ctx.reply('Сначала завершите текущее действие или отправьте /cancel, потом откройте калькулятор.');
    await ask(ctx, kind, sid, 0);
  }

  async function finish(ctx: any, kind: CalcKind, vals: number[]) {
    const o: any = Object.fromEntries(stepsOf(kind).map((s, i) => [s.key, vals[i]]));
    const kb = new InlineKeyboard();
    if (kind === 'driver') urlRow(kb, '🔎 Найти автомобиль', catalogUrl());
    else kb.text('🚘 Сдать автомобиль', 'cl:add').row();
    kb.text('🔁 Пересчитать', `cl:r:${code(kind)}`).row();
    urlRow(kb, '👤 Личный кабинет', cabinetUrl());
    urlRow(kb, '📢 Канал TaxiRent', links.channel);
    if (kind === 'driver') urlRow(kb, '💬 Чат водителей', links.driversChat);
    else urlRow(kb, '🔒 Клуб владельцев', links.ownersClub);
    await ctx.reply(kind === 'driver' ? driverText(o as DriverInput) : ownerText(o as OwnerInput), { reply_markup: kb });
  }

  /**
   * Принять значение шага. true — значение принято именно этой сессией на этом шаге (условный UPDATE/DELETE сработал);
   * false — состояние уже другое (сессия закончена/заменена, шаг пройден, начато объявление): ничего не изменено.
   */
  async function advance(ctx: any, kind: CalcKind, sid: string, idx: number, vals: number[], value: number): Promise<boolean> {
    const nv = [...vals]; nv[idx] = value;
    const step = `calc:${kind}`;
    if (idx + 1 >= stepsOf(kind).length) {
      const done = (await q(`DELETE FROM bot_state WHERE tg_id=$1 AND step=$2 AND data->>'sid'=$3 AND (data->>'idx')::int=$4 RETURNING 1`, [ctx.from.id, step, sid, idx]))[0];
      if (!done) return false;
      await finish(ctx, kind, nv);
      return true;
    }
    const upd = (await q(
      `UPDATE bot_state SET data=$5::jsonb, updated_at=now() WHERE tg_id=$1 AND step=$2 AND data->>'sid'=$3 AND (data->>'idx')::int=$4 RETURNING 1`,
      [ctx.from.id, step, sid, idx, JSON.stringify({ sid, idx: idx + 1, vals: nv })]))[0];
    if (!upd) return false;
    await ask(ctx, kind, sid, idx + 1);
    return true;
  }

  const dropKb = (ctx: any) => ctx.editMessageReplyMarkup({ reply_markup: new InlineKeyboard() }).catch(() => {});
  const stale = (ctx: any) => ctx.answerCallbackQuery({ text: 'Это сообщение устарело — начните расчёт заново: /calc' }).catch(() => {});
  const ack = (ctx: any) => ctx.answerCallbackQuery().catch(() => {});
  const priv_cb = (ctx: any) => ctx.chat?.type === 'private';

  bot.callbackQuery(/^cl:n:([do])$/, async (ctx) => { if (!priv_cb(ctx)) return stale(ctx); await ack(ctx); await startCalc(ctx, L[ctx.match[1]]); });
  // «Пересчитать» из результата: стартует, только если сейчас нет никакого состояния — чужой расчёт или черновик не затрагивается.
  bot.callbackQuery(/^cl:r:([do])$/, async (ctx) => {
    if (!priv_cb(ctx)) return stale(ctx);
    await ack(ctx); await dropKb(ctx);
    await startCalc(ctx, L[ctx.match[1]], true);
  });
  bot.callbackQuery(/^cl:s:([do]):([0-9a-f]{8}):(\d{1,2})$/, async (ctx) => {
    if (!priv_cb(ctx)) return stale(ctx);
    const kind = L[ctx.match[1]], sid = ctx.match[2], idx = Number(ctx.match[3]);
    const def = stepsOf(kind)[idx]?.def;
    const st = await getSt(ctx.from.id);
    if (def === undefined || !st || st.step !== `calc:${kind}` || st.data.sid !== sid || st.data.idx !== idx) return stale(ctx);
    if (!(await advance(ctx, kind, sid, idx, st.data.vals ?? [], def))) return stale(ctx);
    await ack(ctx); await dropKb(ctx);
  });
  bot.callbackQuery(/^cl:x:([0-9a-f]{8})$/, async (ctx) => {
    if (!priv_cb(ctx)) return stale(ctx);
    const gone = (await q(`DELETE FROM bot_state WHERE tg_id=$1 AND step LIKE 'calc:%' AND data->>'sid'=$2 RETURNING 1`, [ctx.from.id, ctx.match[1]]))[0];
    if (!gone) return stale(ctx);
    await ack(ctx); await dropKb(ctx);
    await ctx.reply('Расчёт отменён.', { reply_markup: menu() });
  });
  bot.callbackQuery('cl:add', async (ctx) => { if (!priv_cb(ctx)) return stale(ctx); await ack(ctx); await deps.startAdd(ctx); });

  /** Текстовый ответ в состоянии «calc:*». true — сообщение обработано. */
  return async function calcText(ctx: any, st: St): Promise<boolean> {
    if (!isCalcStep(st.step)) return false;
    const kind: CalcKind = st.step === 'calc:owner' ? 'owner' : 'driver';
    const steps = stepsOf(kind), idx = Number(st.data.idx ?? 0), sid = String(st.data.sid ?? ''), s = steps[idx];
    if (!s || !sid) {                                        // повреждённое состояние: убираем только его самого
      await q(`DELETE FROM bot_state WHERE tg_id=$1 AND step=$2 AND data=$3::jsonb`, [ctx.from.id, st.step, JSON.stringify(st.data)]);
      await ctx.reply('Расчёт сброшен. Откройте калькулятор заново: /calc', { reply_markup: menu() }); return true;
    }
    const n = parseAmount(ctx.message.text, s);
    if (n === null) {
      const range = s.unit === 'money' ? `от ${money(s.min)} до ${money(s.max)}` : s.unit === 'percent' ? `от ${s.min} до ${s.max}%` : `целое от ${s.min} до ${s.max}`;
      await ctx.reply(`Нужно число ${range}. Только цифры${s.unit === 'money' ? ' (можно «35к», «9 млн»)' : s.unit === 'percent' ? ' (можно «15%»)' : ', без единиц'}. Попробуйте ещё раз или нажмите «Отмена».`);
      return true;
    }
    if (!(await advance(ctx, kind, sid, idx, st.data.vals ?? [], n))) await ctx.reply('Этот расчёт уже изменился или завершён. Начните заново: /calc');
    return true;
  };
}
