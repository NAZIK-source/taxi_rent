type Db = { query: (text: string, params?: unknown[]) => Promise<unknown> };

/** Запись в audit_log. Вызывается в ТОЙ ЖЕ транзакции, что и изменение; actorId = null только для системных действий (CLI/старт). */
export function writeAudit(db: Db, actorId: number | null, action: string, entity: string, entityId: number | null, details: object = {}) {
  return db.query('INSERT INTO audit_log (actor_id, action, entity, entity_id, details) VALUES ($1,$2,$3,$4,$5)', [actorId, action, entity, entityId, details]);
}
