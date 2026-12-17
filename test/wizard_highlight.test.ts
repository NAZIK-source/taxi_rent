import './env.js';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { pool, q } from '../src/db.js';
import { createBot } from '../src/bot/bot.js';
import { resetDb } from './helpers.js';
import { cityKb, gearKb, fuelKb, optsKb, pickBtn, toggleBtn } from '../src/bot/wizardKb.js';

let mid = 100, uid = 1, failMarkup = false, delayMarkup = 0;
/** Управляемый барьер: подходящий вызов API замораживается до release(); применённая клавиатура сообщения хранится в `shownKb` (что видит пользователь). */
let gate: ((method: string, payload: any) => Promise<void> | null) | null = null;
const shownKb = new Map<string, any>();
function barrier(match: (method: string, payload: any) => boolean) {
  let release!: () => void, reachedRes!: () => void; let used = false;
  const released = new Promise<void>((r) => { release = r; }); const reached = new Promise<void>((r) => { reachedRes = r; });
  gate = (m, p) => { if (used || !match(m, p)) return null; used = true; reachedRes(); return released; };
  return { reached, release };
}
const calls: { method: string; payload: any }[] = [];
const bot = createBot('123456:FAKE_TOKEN_FOR_TESTS');
(bot as any).botInfo = { id: 1, is_bot: true, first_name: 'T', username: 'tr_bot', can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false };
bot.api.config.use(async (_p, method, payload: any) => {
  calls.push({ method, payload });
  const g = gate?.(method, payload); if (g) await g;
  if (method === 'editMessageReplyMarkup') {
    if (delayMarkup) await new Promise((r) => setTimeout(r, delayMarkup));
    if (failMarkup) return { ok: false, error_code: 400, description: 'Bad Request: message is not modified' } as any;
    shownKb.set(`${payload.chat_id}:${payload.message_id}`, payload.reply_markup);
  }
  if (method.startsWith('send')) return { ok: true, result: { message_id: ++mid, chat: { id: payload.chat_id, type: 'private' }, date: 0 } } as any;
  return { ok: true, result: true } as any;
});
const from = (id: number) => ({ id, is_bot: false, first_name: 'U' + id });
const chat = (id: number) => ({ id, type: 'private' as const, first_name: 'U' });
const text = (id: number, t: string) => ({ update_id: uid++, message: { message_id: uid + 5000, date: 0, chat: chat(id), from: from(id), text: t } });
const cb = (id: number, data: string) => ({ update_id: uid++, callback_query: { id: String(uid), from: from(id), chat_instance: 'c', data, message: { message_id: 7, date: 0, chat: chat(id), text: 'x' } } });
const send = (u: any) => bot.handleUpdate(u);
const st = async (id: number) => (await q(`SELECT step, data FROM bot_state WHERE tg_id=$1`, [id]))[0];
const draftOf = async (id: number) => (await st(id)).data.draftId as string;
const btns = (m: any) => (m.payload.reply_markup.inline_keyboard as any[]).flat();
const lastMarkup = () => calls.filter((c) => c.method === 'editMessageReplyMarkup').at(-1)!;
const lastSendKb = () => calls.filter((c) => c.method === 'sendMessage' && c.payload.reply_markup?.inline_keyboard).at(-1)!;
let N = 930000;
async function at(step: string, extra: object = {}) {
  const id = ++N;
  await q(`INSERT INTO bot_state (tg_id, step, data) VALUES ($1,$2,$3)`, [id, step, { make: 'Toyota', model: 'Camry', year: 2020, draftId: 'dr-' + id, ...extra }]);
  calls.length = 0; failMarkup = false; delayMarkup = 0; gate = null; shownKb.clear();
  return id;
}
before(async () => { await resetDb(); });
after(async () => { await q(`DELETE FROM bot_state WHERE tg_id > 930000`); await pool.end(); });

test('построение кнопок: выбранная — зелёный style:success и ✅; в клиенте без цвета ✅ остаётся; невыбранная в мультивыборе — ⬜', () => {
  assert.deepEqual(pickBtn('Алматы', 'city:almaty:D', true), { text: '✅ Алматы', callback_data: 'city:almaty:D', style: 'success' });
  assert.deepEqual(pickBtn('Алматы', 'city:almaty:D', false), { text: 'Алматы', callback_data: 'city:almaty:D' });
  assert.deepEqual(toggleBtn('Есть доставка', 'opt:delivery:D', false), { text: '⬜ Есть доставка', callback_data: 'opt:delivery:D' });
  assert.equal(toggleBtn('Есть доставка', 'opt:delivery:D', true).style, 'success');
  const k = gearKb('D', 'none').inline_keyboard.flat();
  assert.deepEqual(k.map((b: any) => [b.text, b.style]), [['Автомат', undefined], ['Механика', undefined], ['✅ Пропустить', 'success']]);
  assert.equal(fuelKb('D', 'gas').inline_keyboard.flat().filter((b: any) => b.style).length, 1);
  assert.equal(cityKb([{ slug: 'a', name: 'A' }, { slug: 'b', name: 'B' }], 'D', 'b').inline_keyboard.flat().filter((b: any) => b.text.startsWith('✅')).length, 1);
});

test('город: выбор → кнопка зелёная с ✅ (правится исходная клавиатура), переход дальше, повторное нажатие ничего не ломает', async () => {
  const id = await at('city'); const d = await draftOf(id);
  await send(cb(id, `city:almaty:${d}`));
  assert.equal((await st(id)).step, 'price_day'); assert.equal((await st(id)).data.citySlug, 'almaty');
  const mk = lastMarkup(); const sel = (mk.payload.reply_markup.inline_keyboard as any[]).flat().filter((b) => b.style === 'success');
  assert.deepEqual(sel.map((b) => b.text), ['✅ Алматы']);
  await send(cb(id, `city:astana:${d}`));                        // шаг уже пройден → не меняет выбор
  assert.equal((await st(id)).data.citySlug, 'almaty');
});

test('коробка и топливо: выбор, «Пропустить» тоже подсвечивается; следующий вопрос задаётся новой кнопкой', async () => {
  const id = await at('gearbox'); const d = await draftOf(id);
  await send(cb(id, `gear:none:${d}`));
  assert.equal((await st(id)).step, 'fuel'); assert.equal((await st(id)).data.gearbox, undefined);
  assert.deepEqual((lastMarkup().payload.reply_markup.inline_keyboard as any[]).flat().filter((b) => b.style).map((b) => b.text), ['✅ Пропустить']);
  await send(cb(id, `fuel:gas:${d}`));
  assert.equal((await st(id)).step, 'terms'); assert.equal((await st(id)).data.fuel, 'gas');
  assert.deepEqual((lastMarkup().payload.reply_markup.inline_keyboard as any[]).flat().filter((b) => b.style).map((b) => b.text), ['✅ Газ']);
});

test('условия аренды: мультивыбор включается/снимается повторным нажатием; ✅/⬜; после «Дальше» выбор остаётся без кнопки «Дальше»', async () => {
  const id = await at('opts'); const d = await draftOf(id);
  await send(cb(id, `opt:nodp:${d}`)); await send(cb(id, `opt:app.yandex_go:${d}`)); await send(cb(id, `opt:delivery:${d}`));
  const labels = (m: any) => (m.payload.reply_markup.inline_keyboard as any[]).flat().map((b) => b.text);
  assert.ok(labels(lastMarkup()).includes('✅ Без первоначального взноса') && labels(lastMarkup()).includes('⬜ Возможен выкуп') && labels(lastMarkup()).includes('✅ Есть доставка'));
  await send(cb(id, `opt:delivery:${d}`));                       // повторное нажатие снимает
  assert.ok(labels(lastMarkup()).includes('⬜ Есть доставка'));
  assert.equal((await st(id)).data.delivery, false);
  const before = calls.filter((c) => c.method === 'sendMessage').length;
  await send(cb(id, `opt:done:${d}`));
  assert.equal((await st(id)).step, 'gearbox');
  const fin = labels(calls.filter((c) => c.method === 'editMessageReplyMarkup').at(-1)!);
  assert.ok(fin.includes('✅ Без первоначального взноса') && !fin.includes('Дальше ➡️'));
  assert.equal(calls.filter((c) => c.method === 'sendMessage').length - before, 1, 'без лишних сообщений: только следующий вопрос');
});

test('устаревшие кнопки: другой черновик, чужой шаг, старый формат — ничего не меняют', async () => {
  const id = await at('city'); const d = await draftOf(id);
  await send(cb(id, `gear:auto:${d}`));                          // не тот шаг
  await send(cb(id, `city:almaty:OTHER`));                       // не тот черновик
  assert.equal((await st(id)).step, 'city'); assert.equal((await st(id)).data.citySlug, undefined);
  await send(cb(id, 'city:almaty'));                             // старый формат → переспрашивает с новыми кнопками
  assert.equal((await st(id)).step, 'city');
  assert.ok(btns(lastSendKb()).every((b: any) => b.callback_data.endsWith(':' + d)));
  // «тот же шаг, но новый черновик»: кнопка старого черновика не действует на новый
  await q(`UPDATE bot_state SET data = jsonb_set(data,'{draftId}','"dr-new"') WHERE tg_id=$1`, [id]);
  await send(cb(id, `city:almaty:${d}`));
  assert.equal((await st(id)).step, 'city');
  await send(cb(id, `city:almaty:dr-new`));
  assert.equal((await st(id)).step, 'price_day');
  // неизвестное значение
  const id2 = await at('gearbox'); await send(cb(id2, `gear:turbo:${await draftOf(id2)}`));
  assert.equal((await st(id2)).step, 'gearbox');
});

test('двойное и параллельное нажатие: город — один переход; переключатели — без потерянных обновлений', async () => {
  const id = await at('city'); const d = await draftOf(id);
  await Promise.all([1, 2, 3, 4, 5].map(() => send(cb(id, `city:almaty:${d}`))));
  assert.equal(calls.filter((c) => c.method === 'sendMessage' && /Цена аренды/.test(c.payload.text)).length, 1, 'вопрос о цене задан один раз');
  const id2 = await at('opts'); const d2 = await draftOf(id2);
  await Promise.all([`nodp`, `buyout`, `delivery`, `app.indrive`].map((k) => send(cb(id2, `opt:${k}:${d2}`))));
  const s = (await st(id2)).data;
  assert.deepEqual([s.nodp, s.buyout, s.delivery, s.apps], [true, true, true, ['indrive']]);
  await Promise.all([1, 2].map(() => send(cb(id2, `opt:delivery:${d2}`))));
  assert.equal((await st(id2)).data.delivery, true, 'два параллельных нажатия = два переключения, ни одно не потеряно');
});

test('ошибки Telegram при обновлении клавиатуры: выбор не теряется, мастер идёт дальше', async () => {
  const id = await at('city'); const d = await draftOf(id);
  failMarkup = true;
  await send(cb(id, `city:almaty:${d}`));
  assert.equal((await st(id)).step, 'price_day'); assert.equal((await st(id)).data.citySlug, 'almaty');
  const id2 = await at('opts'); const d2 = await draftOf(id2);
  failMarkup = true;
  await send(cb(id2, `opt:buyout:${d2}`));
  assert.equal((await st(id2)).data.buyout, true);
  await send(cb(id2, `opt:done:${d2}`));
  assert.equal((await st(id2)).step, 'gearbox');
});

test('параллельные переключения при задержках Telegram: итоговая клавиатура соответствует состоянию в БД', async () => {
  const id = await at('opts'); const d = await draftOf(id);
  delayMarkup = 15;
  await Promise.all(['nodp', 'buyout', 'delivery'].map((k) => send(cb(id, `opt:${k}:${d}`))));
  const fin = (lastMarkup().payload.reply_markup.inline_keyboard as any[]).flat().map((b) => b.text);
  assert.ok(fin.includes('✅ Без первоначального взноса') && fin.includes('✅ Возможен выкуп') && fin.includes('✅ Есть доставка'));
});

const shownLabels = (id: number) => ((shownKb.get(`${id}:7`)?.inline_keyboard ?? []) as any[]).flat().map((b: any) => b.text);

test('P4: запоздавшая правка клавиатуры после «Дальше» не возвращает «Дальше» и устаревший выбор', async () => {
  const id = await at('opts'); const d = await draftOf(id);
  const b = barrier((m, p) => m === 'editMessageReplyMarkup');
  const slow = send(cb(id, `opt:nodp:${d}`));                      // его правка клавиатуры застряла в сети
  await b.reached;
  await send(cb(id, `opt:delivery:${d}`));                         // «Есть доставка»
  await send(cb(id, `opt:done:${d}`));                             // «Дальше»: итоговая клавиатура показана
  assert.ok(shownLabels(id).includes('✅ Есть доставка') && !shownLabels(id).includes('Дальше ➡️'));
  b.release(); await slow;                                         // застрявшая правка приходит ПОСЛЕ
  const l = shownLabels(id);
  assert.equal((await st(id)).step, 'gearbox'); assert.equal((await st(id)).data.delivery, true);
  assert.ok(l.includes('✅ Есть доставка') && l.includes('✅ Без первоначального взноса'), `экран: ${JSON.stringify(l)}`);
  assert.ok(!l.includes('Дальше ➡️'), 'кнопка «Дальше» не вернулась');
});

test('P4: то же, если черновик отменён/заменён до завершения запоздавшей правки; быстрые повторные нажатия', async () => {
  const id = await at('opts'); const d = await draftOf(id);
  const b = barrier((m, p) => m === 'editMessageReplyMarkup');
  const slow = send(cb(id, `opt:buyout:${d}`));
  await b.reached;
  await send(cb(id, `opt:buyout:${d}`)); await send(cb(id, `opt:app.indrive:${d}`)); await send(cb(id, `opt:app.indrive:${d}`)); await send(cb(id, `opt:nodp:${d}`));
  await send(cb(id, `opt:done:${d}`));
  await q(`DELETE FROM bot_state WHERE tg_id=$1`, [id]);          // /cancel
  b.release(); await slow;
  const l = shownLabels(id);
  assert.deepEqual(l.filter((x) => x.startsWith('✅')), ['✅ Без первоначального взноса'], `экран: ${JSON.stringify(l)}`);   // выбран только он; повторные нажатия сняли остальное
  assert.ok(!l.includes('Дальше ➡️'));
});
