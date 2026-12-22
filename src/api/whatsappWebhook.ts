import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { withTx } from '../db.js';

const MAX_BODY = 3 * 1024 * 1024;   // Meta присылает пакеты до 3 МБ

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const safeEqual = (a: string, b: string) => timingSafeEqual(Buffer.from(sha256(a)), Buffer.from(sha256(b)));

export function validSignature(raw: Buffer, header: unknown, appSecret: string): boolean {
  if (typeof header !== 'string') return false;
  return safeEqual(header, 'sha256=' + createHmac('sha256', appSecret).update(raw).digest('hex'));
}

/**
 * Ключи событий пакета. Общего id у доставки Meta нет: сообщения различаются по id, статусы — по id+status, прочее — по содержимому.
 * Хранится только хэш: в wamid закодирован номер телефона.
 */
export function eventKeys(body: any): string[] {
  const keys: string[] = [];
  for (const entry of Array.isArray(body?.entry) ? body.entry : []) {
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      const v = change?.value;
      const own = [
        ...(Array.isArray(v?.messages) ? v.messages : []).filter((m: any) => m?.id).map((m: any) => `m:${m.id}`),
        ...(Array.isArray(v?.statuses) ? v.statuses : []).filter((s: any) => s?.id).map((s: any) => `s:${s.id}:${s.status}`),
      ];
      keys.push(...(own.length ? own : [`c:${entry.id}:${entry.time ?? ''}:${JSON.stringify(change)}`]));
    }
  }
  return [...new Set(keys.map(sha256))].sort();   // порядок важен: параллельные повторы не блокируют друг друга крест-накрест
}

/**
 * Приём webhook WhatsApp Business. Пока только проверяет подлинность и отмечает события: прикладной обработки нет.
 * Будущую обработку выполнять внутри той же транзакции и только для новых ключей.
 * В журнал не пишутся тело запроса, номера, токены и подписи.
 */
export async function whatsappWebhook(app: FastifyInstance, opts: { appSecret: string; verifyToken: string }) {
  app.removeAllContentTypeParsers();   // подпись считается по исходным байтам
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
  const limit = { rateLimit: { max: 1200, timeWindow: '1 minute' } };

  app.get('/api/webhooks/whatsapp', { config: limit }, async (req, reply) => {
    const x = req.query as Record<string, unknown>;
    const token = x['hub.verify_token'], challenge = x['hub.challenge'];
    if (x['hub.mode'] !== 'subscribe' || typeof token !== 'string' || typeof challenge !== 'string' || !safeEqual(token, opts.verifyToken)) {
      return reply.code(403).send();
    }
    return reply.type('text/plain').send(challenge);
  });

  app.post('/api/webhooks/whatsapp', { config: limit, bodyLimit: MAX_BODY }, async (req, reply) => {
    const raw = req.body;
    if (!Buffer.isBuffer(raw) || !validSignature(raw, req.headers['x-hub-signature-256'], opts.appSecret)) return reply.code(401).send();
    let body: any;
    try { body = JSON.parse(raw.toString('utf8')); } catch { return reply.code(400).send(); }
    if (body?.object !== 'whatsapp_business_account') return reply.code(404).send();

    const keys = eventKeys(body);
    // Ошибка БД даст 500, и Meta повторит доставку.
    const fresh = keys.length ? await withTx(async (tx) =>
      (await tx.query('INSERT INTO whatsapp_webhook_events (key) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING RETURNING 1', [keys])).rowCount ?? 0) : 0;
    console.log(`whatsapp webhook: новых ${fresh}, повторов ${keys.length - fresh}`);
    return reply.code(200).send();
  });
}
