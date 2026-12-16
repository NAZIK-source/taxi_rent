import pg from 'pg';
import { config } from './config.js';

// bigint (int8) приходит строкой — переводим в number: наши id и tg_id < 2^53.
pg.types.setTypeParser(20, (v) => Number(v));

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: 10,
  statement_timeout: 15_000,                 // зависший запрос не держит соединение вечно
  idle_in_transaction_session_timeout: 30_000,
});

// Без этого обработчика обрыв соединения в простое роняет весь процесс.
pool.on('error', (err) => console.error('pg pool error:', err.message));

export async function q<T extends pg.QueryResultRow = any>(
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  return (await pool.query<T>(text, params)).rows;
}

export type Tx = pg.PoolClient;

/** Выполняет fn в транзакции; при ошибке откатывает. */
export async function withTx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await fn(client);
    await client.query('COMMIT');
    return r;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}
