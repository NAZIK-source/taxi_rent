import { InlineKeyboard } from 'grammy';
import { TAXI_APPS, TAXI_APP_LABEL } from '../services/listings.js';

/**
 * Кнопки мастера. Выбранная кнопка — нативный стиль Bot API (style: 'success', зелёная) И галочка ✅ в тексте,
 * поэтому выбор виден и в клиентах без поддержки цвета. Невыбранные множественного выбора — с ⬜.
 */
type Btn = { text: string; callback_data: string; style?: 'success' };
export const pickBtn = (label: string, data: string, selected: boolean): Btn =>
  selected ? { text: `✅ ${label}`, callback_data: data, style: 'success' } : { text: label, callback_data: data };
export const toggleBtn = (label: string, data: string, on: boolean): Btn =>
  on ? { text: `✅ ${label}`, callback_data: data, style: 'success' } : { text: `⬜ ${label}`, callback_data: data };

export const cityKb = (cities: { slug: string; name: string }[], draftId: string, selected?: string) => {
  const kb = new InlineKeyboard();
  for (const c of cities) kb.add(pickBtn(c.name, `city:${c.slug}:${draftId}`, c.slug === selected)).row();
  return kb;
};
export const GEARS = ['auto', 'manual', 'none'] as const;
export const FUELS = ['gas', 'petrol', 'hybrid', 'none'] as const;
export const gearKb = (draftId: string, selected?: string) => new InlineKeyboard()
  .add(pickBtn('Автомат', `gear:auto:${draftId}`, selected === 'auto'), pickBtn('Механика', `gear:manual:${draftId}`, selected === 'manual')).row()
  .add(pickBtn('Пропустить', `gear:none:${draftId}`, selected === 'none'));
export const fuelKb = (draftId: string, selected?: string) => new InlineKeyboard()
  .add(pickBtn('Газ', `fuel:gas:${draftId}`, selected === 'gas'), pickBtn('Бензин', `fuel:petrol:${draftId}`, selected === 'petrol'), pickBtn('Гибрид', `fuel:hybrid:${draftId}`, selected === 'hybrid')).row()
  .add(pickBtn('Пропустить', `fuel:none:${draftId}`, selected === 'none'));

/** Условия аренды. После «Дальше» (final) кнопка «Дальше» убирается, а сделанный выбор остаётся видимым в истории. */
export const optsKb = (d: Record<string, any>, draftId: string, final = false) => {
  const kb = new InlineKeyboard();
  for (const a of TAXI_APPS) kb.add(toggleBtn(TAXI_APP_LABEL[a], `opt:app.${a}:${draftId}`, !!d.apps?.includes(a))).row();
  kb.add(toggleBtn('Без первоначального взноса', `opt:nodp:${draftId}`, !!d.nodp)).row();
  kb.add(toggleBtn('Возможен выкуп', `opt:buyout:${draftId}`, !!d.buyout)).row();
  kb.add(toggleBtn('Есть доставка', `opt:delivery:${draftId}`, !!d.delivery)).row();
  return final ? kb : kb.text('Дальше ➡️', `opt:done:${draftId}`);
};

/** Кнопки этапа фото (инлайн: сообщения можно редактировать, в отличие от сообщений с обычной клавиатурой ответа). */
export const photoKb = (draftId: string, withSkip: boolean) => {
  const kb = new InlineKeyboard().text('✅ Готово', `ph:done:${draftId}`);
  return withSkip ? kb.text('Пропустить', `ph:skip:${draftId}`) : kb;
};
