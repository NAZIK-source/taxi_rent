import { pool, q } from '../src/db.js';
import { migrate } from '../src/migrate.js';

/** Применяет миграции и очищает все данные (кроме справочников cities/categories). Только для *_test базы. */
export async function resetDb() {
  await migrate();
  const tables = await q<{ tablename: string }>(
    `SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename NOT IN ('schema_migrations','categories','cities')`,
  );
  await pool.query(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`);
}
