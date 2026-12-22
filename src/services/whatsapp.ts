import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { config } from '../config.js';
import { q, withTx, type Tx } from '../db.js';
import { writeAudit } from './audit.js';

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const derive = (label: string) => createHmac('sha256', config.whatsappDataKey).update(label).digest();

export function seal(text: string): Buffer {
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', derive('enc'), iv);
  const data = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), data]);
}
export function open(box: Buffer): string {
  const d = createDecipheriv('aes-256-gcm', derive('enc'), box.subarray(0, 12));
  d.setAuthTag(box.subarray(12, 28));
  return Buffer.concat([d.update(box.subarray(28)), d.final()]).toString('utf8');
}
export const contactKey = (phone: string) => createHmac('sha256', derive('contact')).update(phone).digest('hex');

/** Входящее сообщение. Вложения не скачиваются: сохраняются тип и подпись. */
export async function saveIncoming(tx: Tx, m: any) {
  const phone = String(m.from ?? '');
  if (!/^\d{5,20}$/.test(phone)) return;
  const kind = String(m.type ?? 'unknown').slice(0, 30);
  const text = String(m.text?.body ?? m.button?.text ?? m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? m[kind]?.caption ?? '').slice(0, 4096);
  const at = Number(m.timestamp) > 0 ? new Date(Number(m.timestamp) * 1000) : new Date();
  await tx.query(
    `INSERT INTO whatsapp_messages (contact, phone_enc, direction, kind, body_enc, wamid_hash, status, created_at)
     VALUES ($1,$2,'in',$3,$4,$5,'received',LEAST($6::timestamptz, now()))`,
    [contactKey(phone), seal(phone), kind, seal(text), sha256(String(m.id)), at]);
}

/** Статус доставки нашего ответа; назад не откатывается (события приходят не по порядку). */
export async function saveStatus(tx: Tx, s: any) {
  if (!['sent', 'delivered', 'read', 'failed'].includes(s.status)) return;
  await tx.query(
    `UPDATE whatsapp_messages SET status=$2 WHERE wamid_hash=$1 AND direction='out'
       AND array_position(ARRAY['unknown','sent','failed','delivered','read'], status) < array_position(ARRAY['unknown','sent','failed','delivered','read'], $2::text)`,
    [sha256(String(s.id)), s.status]);
}

const view = (r: any) => ({ id: Number(r.id), direction: r.direction, kind: r.kind, text: open(r.body_enc), status: r.status, createdAt: r.created_at, sentAt: r.sent_at });

export async function listChats(limit = 50) {
  const rows = await q(
    `SELECT * FROM (SELECT DISTINCT ON (contact) *, (SELECT max(created_at) FROM whatsapp_messages i WHERE i.contact=m.contact AND i.direction='in') AS last_in
       FROM whatsapp_messages m ORDER BY contact, id DESC) t ORDER BY id DESC LIMIT $1`, [limit]);
  return rows.map((r) => ({ contact: r.contact, phone: open(r.phone_enc), lastInboundAt: r.last_in, last: view(r) }));
}

/** Переписка с одним клиентом; сам факт просмотра пишется в audit_log. */
export async function readChat(contact: string, adminId: number) {
  return withTx(async (tx) => {
    const rows = (await tx.query('SELECT * FROM (SELECT * FROM whatsapp_messages WHERE contact=$1 ORDER BY id DESC LIMIT 200) t ORDER BY id', [contact])).rows;
    if (!rows.length) return null;
    const ref = contact.slice(0, 12);
    const seen = await tx.query(`SELECT 1 FROM audit_log WHERE actor_id=$1 AND action='whatsapp_read' AND details->>'contact'=$2 AND created_at > now() - interval '10 minutes' LIMIT 1`, [adminId, ref]);
    if (!seen.rowCount) await writeAudit(tx, adminId, 'whatsapp_read', 'whatsapp_chat', null, { contact: ref });
    const win = await tx.query(`SELECT 1 FROM whatsapp_messages WHERE contact=$1 AND direction='in' AND created_at > now() - interval '24 hours' LIMIT 1`, [contact]);
    return { phone: open(rows[0].phone_enc), canReply: !!win.rowCount, sendEnabled: config.whatsappSendEnabled, messages: rows.map(view) };
  });
}

/** Черновик ответа. Ничего не отправляет. */
export async function createDraft(contact: string, text: string, adminId: number): Promise<number | null> {
  return withTx(async (tx) => {
    const last = (await tx.query('SELECT phone_enc FROM whatsapp_messages WHERE contact=$1 ORDER BY id DESC LIMIT 1', [contact])).rows[0];
    if (!last) return null;
    const id = Number((await tx.query(
      `INSERT INTO whatsapp_messages (contact, phone_enc, direction, kind, body_enc, status, created_by) VALUES ($1,$2,'out','text',$3,'draft',$4) RETURNING id`,
      [contact, last.phone_enc, seal(text), adminId])).rows[0].id);
    await writeAudit(tx, adminId, 'whatsapp_draft', 'whatsapp_message', id);
    return id;
  });
}

export async function cancelDraft(id: number, adminId: number): Promise<boolean> {
  return withTx(async (tx) => {
    const ok = !!(await tx.query(`UPDATE whatsapp_messages SET status='cancelled' WHERE id=$1 AND status='draft' RETURNING 1`, [id])).rowCount;
    if (ok) await writeAudit(tx, adminId, 'whatsapp_cancel', 'whatsapp_message', id);
    return ok;
  });
}

export type SendResult = 'sent' | 'disabled' | 'not_draft' | 'unresolved' | 'window_closed' | 'rejected' | 'unknown';

/**
 * Отправка по явному подтверждению администратора; других вызовов нет — автоответов не существует.
 * Свободный текст разрешён только 24 часа после последнего входящего. При неясном исходе повторной отправки нет (статус unknown).
 */
export async function sendDraft(id: number, adminId: number, http: typeof fetch = fetch): Promise<SendResult> {
  if (!config.whatsappSendEnabled) return 'disabled';
  const claim = await withTx(async (tx) => {
    const m = (await tx.query(`SELECT * FROM whatsapp_messages WHERE id=$1 AND status='draft' FOR UPDATE`, [id])).rows[0];
    if (!m) return 'not_draft' as const;
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [m.contact]);   // отправки одному клиенту — по очереди
    // Пока исход прошлой отправки неизвестен, новые в этот чат запрещены: иначе клиент может получить ответ дважды.
    const pend = await tx.query(`SELECT 1 FROM whatsapp_messages WHERE contact=$1 AND status IN ('sending','unknown') LIMIT 1`, [m.contact]);
    if (pend.rowCount) return 'unresolved' as const;
    const open24 = await tx.query(`SELECT 1 FROM whatsapp_messages WHERE contact=$1 AND direction='in' AND created_at > now() - interval '24 hours' LIMIT 1`, [m.contact]);
    if (!open24.rowCount) return 'window_closed' as const;
    await tx.query(`UPDATE whatsapp_messages SET status='sending', sent_by=$2, sent_at=now() WHERE id=$1`, [id, adminId]);
    await writeAudit(tx, adminId, 'whatsapp_send', 'whatsapp_message', id);
    return { to: open(m.phone_enc), text: open(m.body_enc) };
  });
  if (typeof claim === 'string') return claim;

  let result: SendResult = 'unknown', wamid: string | null = null;
  try {
    const res = await http(`https://graph.facebook.com/${config.whatsappApiVersion}/${config.whatsappPhoneNumberId}/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${config.whatsappAccessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', to: claim.to, type: 'text', text: { body: claim.text } }),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) { wamid = ((await res.json()) as any)?.messages?.[0]?.id ?? null; if (wamid) result = 'sent'; }
    else {
      if (res.status < 500) result = 'rejected';
      console.error(`whatsapp send: http=${res.status}`);
    }
  } catch { console.error('whatsapp send: нет ответа'); }
  await q('UPDATE whatsapp_messages SET status=$2, wamid_hash=$3 WHERE id=$1 AND status=\'sending\'', [id, result === 'rejected' ? 'failed' : result, wamid ? sha256(wamid) : null]);
  return result;
}

/** Ручное решение по отправке с неизвестным исходом (администратор проверил в WhatsApp). Само ничего не отправляет. */
export async function resolveUnknown(id: number, delivered: boolean, adminId: number): Promise<boolean> {
  return withTx(async (tx) => {
    const ok = !!(await tx.query(
      `UPDATE whatsapp_messages SET status=$2 WHERE id=$1 AND (status='unknown' OR (status='sending' AND sent_at < now() - interval '1 minute')) RETURNING 1`,
      [id, delivered ? 'sent' : 'failed'])).rowCount;
    if (ok) await writeAudit(tx, adminId, 'whatsapp_resolve', 'whatsapp_message', id, { delivered });
    return ok;
  });
}
