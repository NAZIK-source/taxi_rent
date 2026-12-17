import { withTx } from '../db.js';
import { TAXI_APPS } from './listings.js';

/**
 * Атомарный шаг мастера: переход from → to выполняется только если у пользователя именно этот черновик (draftId) и именно этот шаг.
 * Устаревшая, повторная или параллельная кнопка ничего не находит и ничего не меняет.
 */
export async function advanceStep(tgId: number, draftId: string, from: string, to: string, mutate: (d: Record<string, any>) => void): Promise<Record<string, any> | null> {
  return withTx(async (tx) => {
    const row = (await tx.query(`SELECT step, data FROM bot_state WHERE tg_id=$1 FOR UPDATE`, [tgId])).rows[0];
    if (!row || row.step !== from || (row.data.draftId ?? null) !== draftId) return null;
    const d = row.data as Record<string, any>;
    mutate(d);
    await tx.query(`UPDATE bot_state SET step=$2, data=$3, updated_at=now() WHERE tg_id=$1`, [tgId, to, d]);
    return d;
  });
}

export const OPT_FLAGS = ['nodp', 'buyout', 'delivery'] as const;

/** Переключение условия аренды под блокировкой строки: два быстрых нажатия = два переключения, без потерянных обновлений. */
export async function toggleOpt(tgId: number, draftId: string, key: string): Promise<Record<string, any> | null> {
  const isApp = key.startsWith('app.') && (TAXI_APPS as readonly string[]).includes(key.slice(4));
  const isFlag = (OPT_FLAGS as readonly string[]).includes(key);
  if (!isApp && !isFlag) return null;
  return advanceStep(tgId, draftId, 'opts', 'opts', (d) => {
    if (isApp) { const a = key.slice(4); const apps: string[] = d.apps ?? []; d.apps = apps.includes(a) ? apps.filter((x) => x !== a) : [...apps, a]; }
    else d[key] = !d[key];
  });
}
