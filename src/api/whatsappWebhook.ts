import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { config } from '../config.js';
import { withTx } from '../db.js';
import { saveIncoming, saveStatus, sha256 } from '../services/whatsapp.js';

const MAX_BODY = 3 * 1024 * 1024;   // Meta присылает пакеты до 3 МБ

const safeEqual = (a: string, b: string) => timingSafeEqual(Buffer.from(sha256(a)), Buffer.from(sha256(b)));

export function validSignature(raw: Buffer, header: unknown, appSecret: string): boolean {
  if (typeof header !== 'string') return false;
  return safeEqual(header, 'sha256=' + createHmac('sha256', appSecret).update(raw).digest('hex'));
}

/**
 * События пакета с ключами. Общего id у доставки Meta нет: сообщения различаются по id, статусы — по id+status, прочее — по содержимому.
 * Хранится только хэш: в wamid закодирован номер телефона.
 */
export function events(body: any, phoneNumberId: string): { key: string; message?: any; status?: any }[] {
  const out = new Map<string, { key: string; message?: any; status?: any }>();
  const add = (raw: string, e: object = {}) => { const key = sha256(raw); out.set(key, { key, ...e }); };
  for (const entry of Array.isArray(body?.entry) ? body.entry : []) {
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      const v = change?.value;
      const messages = (Array.isArray(v?.messages) ? v.messages : []).filter((m: any) => m?.id);
      const statuses = (Array.isArray(v?.statuses) ? v.statuses : []).filter((s: any) => s?.id);
      const foreign = !!phoneNumberId && !!v?.metadata?.phone_number_id && v.metadata.phone_number_id !== phoneNumberId;   // чужой номер не сохраняем
      for (const m of messages) add(`m:${m.id}`, foreign ? {} : { message: m });
      for (const s of statuses) add(`s:${s.id}:${s.status}`, foreign ? {} : { status: s });
      if (!messages.length && !statuses.length) add(`c:${entry.id}:${entry.time ?? ''}:${JSON.stringify(change)}`);
    }
  }
  return [...out.values()].sort((a, b) => a.key.localeCompare(b.key));   // порядок важен: параллельные повторы не блокируют друг друга крест-накрест
}

/**
 * Приём webhook WhatsApp Business: проверка подлинности, сохранение входящих и статусов. Сам ничего не отправляет.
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

    const list = events(body, config.whatsappPhoneNumberId);
    // Отметка и сохранение — в одной транзакции: ошибка БД даст 500, и Meta повторит доставку.
    const fresh = list.length ? await withTx(async (tx) => {
      const r = await tx.query('INSERT INTO whatsapp_webhook_events (key) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING RETURNING key', [list.map((e) => e.key)]);
      const added = new Set(r.rows.map((x) => x.key));
      for (const e of list) {
        if (!added.has(e.key)) continue;
        if (e.message) await saveIncoming(tx, e.message);
        if (e.status) await saveStatus(tx, e.status);
      }
      return added.size;
    }) : 0;
    console.log(`whatsapp webhook: новых ${fresh}, повторов ${list.length - fresh}`);
    return reply.code(200).send();
  });
}
