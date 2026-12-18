import { pool, q } from '../src/db.js';
import { migrate } from '../src/migrate.js';
import { upsertTelegramUser } from '../src/services/listings.js';
import { createAdminToken } from '../src/services/adminAuth.js';

/** Применяет миграции и очищает все данные (кроме справочников cities/categories). Только для *_test базы. */
export async function resetDb() {
  await migrate();
  const tables = await q<{ tablename: string }>(
    `SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename NOT IN ('schema_migrations','categories','cities','car_makes','car_models','car_search_terms')`,
  );
  await pool.query(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`);
}

export const car = (o: object = {}) => ({ make: 'toyota', model: 'camry', year: 2021, priceDay: 25000, deposit: 50000, ...o });

export async function makeAdmin(tgId = 700001) {
  const u = await upsertTelegramUser({ id: tgId, username: 'adm' + tgId, name: 'Admin' });
  await q(`UPDATE users SET role='admin' WHERE id=$1`, [u.id]);
  const { token } = await createAdminToken(u.id, 'test');
  return { user: u, token, headers: { authorization: `Bearer ${token}` } };
}

/** Заглушка Telegram Api: пишет вызовы, умеет падать по сценарию. Реальная сеть не используется. */
export function fakeApi() {
  const calls: { method: string; args: any[] }[] = [];
  let mid = 100;
  const state: { fail: null | (() => unknown) } = { fail: null };
  const handler = (method: string) => async (...args: any[]) => {
    calls.push({ method, args });
    if (state.fail) throw state.fail();
    return { message_id: ++mid, chat: { id: -1001234 } };
  };
  const api = new Proxy({}, { get: (_t, m: string) => handler(m) }) as any;
  return { api, calls, state };
}

/** callback_data кнопок предпросмотра для текущего черновика пользователя: pub:ok:<draftId> / pub:no:<draftId>. */
export async function pubData(tgId: number, kind: 'ok' | 'no' = 'ok'): Promise<string> {
  const r = (await q(`SELECT data->>'draftId' AS id FROM bot_state WHERE tg_id=$1`, [tgId]))[0];
  return `pub:${kind}:${r?.id}`;
}

/** Данные кнопки мастера вместе с draftId текущего черновика пользователя (кнопки привязаны к черновику). */
export async function wizData(tgId: number, data: string): Promise<string> {
  const r = (await q<{ id: string }>(`SELECT data->>'draftId' AS id FROM bot_state WHERE tg_id=$1`, [tgId]))[0];
  return `${data}:${r?.id}`;
}
