import { q } from '../db.js';

/** Состояния, не являющиеся созданием объявления: их можно заменять новым действием. */
const NOT_A_DRAFT = new Set(['new_price', 'reject_reason', 'phone']);

/** Есть ли у пользователя незавершённое создание объявления (шаги мастера, фото, предпросмотр). */
export async function activeDraftStep(tgId: number): Promise<string | null> {
  const r = (await q<{ step: string }>('SELECT step FROM bot_state WHERE tg_id=$1', [tgId]))[0];
  return r && !NOT_A_DRAFT.has(r.step) && !r.step.startsWith('calc:') ? r.step : null;     // калькулятор — не черновик объявления
}

/**
 * Атомарно «забрать» ввод цены именно для того запроса, на который он рассчитан (объявление + сообщение-запрос).
 * Если состояние за это время сменилось (открыт другой запрос), не забирается ничего — более новый запрос остаётся нетронутым.
 */
export async function claimPriceInput(tgId: number, listingId: number, promptMsg: number): Promise<Record<string, any> | null> {
  const r = (await q(
    `DELETE FROM bot_state WHERE tg_id=$1 AND step='new_price' AND (data->>'id')::bigint=$2 AND (data->>'promptMsg')::bigint=$3 RETURNING data`,
    [tgId, listingId, promptMsg]))[0];
  return r?.data ?? null;
}

/** Вернуть ввод цены после сбоя — только если за это время не появилось другое состояние. */
export async function restorePriceInput(tgId: number, data: Record<string, any>) {
  await q(`INSERT INTO bot_state (tg_id, step, data) VALUES ($1,'new_price',$2) ON CONFLICT (tg_id) DO NOTHING`, [tgId, data]);
}
