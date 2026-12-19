import { q, withTx } from '../db.js';
import { writeAudit } from './audit.js';
import { normalizeUid } from './authIdentities.js';
import { InvalidIdentityError } from './authErrors.js';

/**
 * Обязательный контактный телефон при НОВОЙ регистрации на сайте (через Telegram или email). Номер вводится вручную, владение им не подтверждается:
 * он хранится отдельно (user_contacts), не попадает в users.phone (его берёт бот для объявления), в auth_identities, в публичный API и канал,
 * не используется для входа, восстановления, поиска аккаунта и не блокирует чужой номер. Существующие пользователи не ограничиваются.
 */
export class ContactError extends Error { constructor(message: string) { super(message); this.name = 'ContactError'; } }
export class NotPendingError extends Error { constructor() { super('Регистрация уже завершена'); this.name = 'NotPendingError'; } }

/** Нормализация по правилам проекта (normalizeUid('phone')) с типичными казахстанскими записями: +7 700 123 45 67, 8 700 123-45-67, 7001234567. */
export function normalizeContactPhone(raw: unknown): string {
  if (typeof raw !== 'string') throw new ContactError('Введите контактный телефон');
  const s = raw.normalize('NFC').trim();
  if (!s) throw new ContactError('Введите контактный телефон');
  if (s.length > 40 || !/^\+?[\d\s\-().]+$/.test(s)) throw new ContactError('Телефон: только цифры, пробелы и знак +');
  let d = s.replace(/\D/g, '');
  if (!s.startsWith('+')) { if (d.length === 11 && d[0] === '8') d = '7' + d.slice(1); else if (d.length === 10 && d[0] === '7') d = '7' + d; }
  if (d.startsWith('7')) { if (d.length !== 11) throw new ContactError('Номер +7 должен содержать 10 цифр после кода страны'); if (d[1] === '0' || d[1] === '1' || d[1] === '2') throw new ContactError('Проверьте номер: например, +7 700 123 45 67'); }
  try { return normalizeUid('phone', '+' + d); } catch (e) { if (e instanceof InvalidIdentityError) throw new ContactError('Проверьте номер: например, +7 700 123 45 67'); throw e; }
}

/** Регистрация не завершена: строка web_registrations без completed_at и нет собственного контакта, полученного через бота (его повторно не запрашиваем). */
export async function registrationPending(userId: number): Promise<boolean> {
  return (await q('SELECT 1 FROM web_registrations w JOIN users u ON u.id=w.user_id WHERE w.user_id=$1 AND w.completed_at IS NULL AND u.phone IS NULL', [userId])).length > 0;
}

export async function completeRegistration(userId: number, rawPhone: unknown): Promise<void> {
  const phone = normalizeContactPhone(rawPhone);
  await withTx(async (tx) => {
    const w = (await tx.query('SELECT w.completed_at, u.phone FROM web_registrations w JOIN users u ON u.id=w.user_id WHERE w.user_id=$1 FOR UPDATE OF w', [userId])).rows[0];
    if (!w || w.completed_at) throw new NotPendingError();
    if (!w.phone) await tx.query(`INSERT INTO user_contacts (user_id, phone) VALUES ($1,$2) ON CONFLICT (user_id) DO UPDATE SET phone=EXCLUDED.phone`, [userId, phone]);
    await tx.query('UPDATE web_registrations SET completed_at=now() WHERE user_id=$1', [userId]);
    await writeAudit(tx, userId, 'registration.complete', 'user', userId, {});      // номер в журнал не пишется
  });
}

export async function contactPhoneOf(userId: number): Promise<string | null> {
  const r = (await q<{ p: string | null }>(`SELECT COALESCE(u.phone, c.phone) AS p FROM users u LEFT JOIN user_contacts c ON c.user_id=u.id WHERE u.id=$1`, [userId]))[0];
  return r?.p ?? null;
}

export class PhoneFromBotError extends Error { constructor() { super('Номер получен из Telegram и здесь не меняется'); this.name = 'PhoneFromBotError'; } }
/** Смена контактного номера аккаунта (форма размещения): только если номер не получен из Telegram (users.phone) и регистрация завершена. Номер вводится вручную, владение им не подтверждается. */
export async function setContactPhone(userId: number, rawPhone: unknown): Promise<string> {
  const phone = normalizeContactPhone(rawPhone);
  await withTx(async (tx) => {
    const u = (await tx.query('SELECT u.phone, (SELECT 1 FROM web_registrations w WHERE w.user_id=u.id AND w.completed_at IS NULL) AS pending FROM users u WHERE u.id=$1 FOR UPDATE OF u', [userId])).rows[0];
    if (!u) throw new NotPendingError();
    if (u.phone) throw new PhoneFromBotError();
    if (u.pending) throw new NotPendingError();                                      // сначала обязательный контакт при регистрации (completeRegistration)
    await tx.query(`INSERT INTO user_contacts (user_id, phone) VALUES ($1,$2) ON CONFLICT (user_id) DO UPDATE SET phone=EXCLUDED.phone`, [userId, phone]);
    await writeAudit(tx, userId, 'contact.update', 'user', userId, {});              // номер в журнал не пишется
  });
  return phone;
}
/** Сравнение подтверждённого пользователем номера с контактом аккаунта: оба приводятся к виду проекта (8 700… = +7 700…), сравниваются цифры. */
export function samePhone(input: string | null | undefined, current: string | null | undefined): boolean {
  if (!input || !current) return false;
  try { return normalizeContactPhone(input).replace(/\D/g, '') === normalizeContactPhone(current).replace(/\D/g, ''); } catch { return false; }
}
