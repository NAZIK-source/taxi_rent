import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { authNow } from './clock.js';

/**
 * Проверка подписанных данных Telegram (чистые функции, без БД и сети).
 *  - Login Widget: hash = HMAC_SHA256(key = SHA256(bot_token), data_check_string)
 *  - Mini App initData: hash = HMAC_SHA256(key = HMAC_SHA256("WebAppData", bot_token), data_check_string)
 * data_check_string — все поля, кроме hash, отсортированные по имени, «ключ=значение» через \n.
 * Любая неудача возвращает только reason для тестов; наружу (клиенту) причина не отдаётся.
 */
export const WIDGET_MAX_AGE_SEC = 5 * 60;
export const MINIAPP_MAX_AGE_SEC = 15 * 60;
export const FUTURE_SKEW_SEC = 60;
/** Не больше 32 полей (initData растёт: signature, chat_instance, chat_type, start_param, receiver, chat, can_send_after, chat_join_request_query_id…); общий размер строки initData — до 8192 символов. */
export const MAX_FIELDS = 32;                      // включая hash
export const MAX_INIT_DATA_BYTES = 8192;
const MAX_VALUE = 2048;

export type TgProfile = { id: number; username: string | null; name: string | null };
export type VerifiedPayload = { kind: 'widget' | 'miniapp'; tg: TgProfile; authDate: number; hash: string; replayKey: string };
export type VerifyResult = { ok: true; payload: VerifiedPayload } | { ok: false; reason: 'bad_format' | 'bad_hash' | 'stale' | 'future' | 'no_token' };

const HEX64 = /^[0-9a-f]{64}$/i;
const fail = (reason: Exclude<VerifyResult, { ok: true }>['reason']): VerifyResult => ({ ok: false, reason });

function sameHash(a: string, b: string): boolean {
  if (!HEX64.test(a) || !HEX64.test(b)) return false;
  return timingSafeEqual(Buffer.from(a.toLowerCase(), 'hex'), Buffer.from(b.toLowerCase(), 'hex'));
}
const dataCheckString = (f: Map<string, string>) => [...f.entries()].filter(([k]) => k !== 'hash').sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join('\n');
const cleanName = (s: unknown) => (typeof s === 'string' ? s.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 100) : '');
const cleanUsername = (s: unknown) => (typeof s === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(s) ? s : null);

function checkAge(authDateRaw: string | undefined, maxAge: number, now: Date): { ok: true; authDate: number } | { ok: false; reason: 'bad_format' | 'stale' | 'future' } {
  if (!authDateRaw || !/^[0-9]{1,12}$/.test(authDateRaw)) return { ok: false, reason: 'bad_format' };
  const authDate = Number(authDateRaw);
  const age = Math.floor(now.getTime() / 1000) - authDate;
  if (age > maxAge) return { ok: false, reason: 'stale' };
  if (age < -FUTURE_SKEW_SEC) return { ok: false, reason: 'future' };
  return { ok: true, authDate };
}
const replayKeyOf = (kind: string, dcs: string) => createHash('sha256').update(kind + '\n' + dcs).digest('hex');

/** Login Widget: плоский объект полей (id, first_name, last_name, username, photo_url, auth_date, hash, …). */
export function verifyWidget(fields: Record<string, unknown>, botToken: string, now: Date = authNow()): VerifyResult {
  if (!botToken) return fail('no_token');
  const entries = Object.entries(fields ?? {});
  if (!entries.length || entries.length > MAX_FIELDS) return fail('bad_format');
  const m = new Map<string, string>();
  for (const [k, v] of entries) {
    if (!/^[a-z_]{1,32}$/.test(k) || (typeof v !== 'string' && typeof v !== 'number') || String(v).length > MAX_VALUE) return fail('bad_format');
    m.set(k, String(v));
  }
  const hash = m.get('hash');
  if (!hash || !HEX64.test(hash)) return fail('bad_format');
  const dcs = dataCheckString(m);
  const expected = createHmac('sha256', createHash('sha256').update(botToken).digest()).update(dcs).digest('hex');
  if (!sameHash(expected, hash)) return fail('bad_hash');
  const id = m.get('id');
  if (!id || !/^[1-9][0-9]{0,15}$/.test(id) || !Number.isSafeInteger(Number(id))) return fail('bad_format');     // ≤ 2^53: id хранится как number
  const age = checkAge(m.get('auth_date'), WIDGET_MAX_AGE_SEC, now);
  if (!age.ok) return fail(age.reason);
  const name = [cleanName(m.get('first_name')), cleanName(m.get('last_name'))].filter(Boolean).join(' ');
  return { ok: true, payload: { kind: 'widget', tg: { id: Number(id), username: cleanUsername(m.get('username')), name: name || null }, authDate: age.authDate, hash: hash.toLowerCase(), replayKey: replayKeyOf('widget', dcs) } };
}

/** Mini App: строка initData (query-string) из Telegram.WebApp.initData. */
export function verifyMiniApp(initData: unknown, botToken: string, now: Date = authNow()): VerifyResult {
  if (!botToken) return fail('no_token');
  if (typeof initData !== 'string' || !initData || Buffer.byteLength(initData, 'utf8') > MAX_INIT_DATA_BYTES) return fail('bad_format');
  const m = new Map<string, string>();
  let params: URLSearchParams;
  try { params = new URLSearchParams(initData); } catch { return fail('bad_format'); }
  for (const [k, v] of params) {
    if (m.has(k) || m.size >= MAX_FIELDS) return fail('bad_format');   // повторяющиеся поля — неоднозначная подпись
    m.set(k, v);
  }
  const hash = m.get('hash');
  if (!hash || !HEX64.test(hash)) return fail('bad_format');
  const dcs = dataCheckString(m);
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  if (!sameHash(createHmac('sha256', secret).update(dcs).digest('hex'), hash)) return fail('bad_hash');
  let u: any;
  try { u = JSON.parse(m.get('user') ?? ''); } catch { return fail('bad_format'); }
  if (!u || typeof u !== 'object' || !Number.isSafeInteger(u.id) || u.id <= 0) return fail('bad_format');
  const age = checkAge(m.get('auth_date'), MINIAPP_MAX_AGE_SEC, now);
  if (!age.ok) return fail(age.reason);
  const name = [cleanName(u.first_name), cleanName(u.last_name)].filter(Boolean).join(' ');
  return { ok: true, payload: { kind: 'miniapp', tg: { id: u.id, username: cleanUsername(u.username), name: name || null }, authDate: age.authDate, hash: hash.toLowerCase(), replayKey: replayKeyOf('miniapp', dcs) } };
}
