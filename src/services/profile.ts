import { q, withTx } from '../db.js';
import { writeAudit } from './audit.js';
import { applyAvatarChange, AvatarError, parseAvatarChange } from './avatar.js';

export type ProfileType = 'private' | 'company';
export type Profile = { type: ProfileType; name: string | null; company_name: string | null; public_name: string | null };

/** Тип профиля выводится без новой колонки: компания ⇔ задан users.fleet_name (бренд). name — имя человека / контактного лица. */
export function profileOf(u: { name: string | null; fleet_name: string | null }): Profile {
  const name = (u.name ?? '').trim() || null;
  const company = (u.fleet_name ?? '').trim() || null;
  return {
    type: company ? 'company' : 'private', name, company_name: company,
    // то же правило, что в публичных объявлениях (SELECT_LISTING.owner_name): бренд, иначе первое слово имени
    public_name: company ?? (name ? name.split(' ')[0] || null : null),
  };
}

export class ProfileError extends Error { constructor(public field: 'name' | 'company_name' | 'type' | 'avatar', message: string) { super(message); } }

const SPAM = /(whats\s*app|ватсап|вацап|viber|вайбер|telegram|телеграм|instagram|инстаграм|звон(и|ите)|пишите|скидк|акци[яи]|дешев|недорог|бесплатн|заказыв|купи[тм]?е?\b|продаж|подписывайся|казино|ставки)/i;
const URLISH = /(https?:|www\.|t\.me|@|[\p{L}\d]\.(kz|com|ru|org|net|info|me|io|biz|su|рф|ua|uz)\b)/iu;

/** Имя/название для публичного показа: без ссылок, телефонов, HTML и рекламы. Возвращает очищенную строку или бросает ProfileError. */
export function cleanLabel(raw: unknown, field: 'name' | 'company_name', opts: { required: boolean }): string | null {
  const title = field === 'name' ? 'Имя' : 'Название';
  if (raw == null || raw === '') { if (opts.required) throw new ProfileError(field, `${title}: заполните поле`); return null; }
  if (typeof raw !== 'string') throw new ProfileError(field, `${title}: некорректное значение`);
  const v = raw.normalize('NFC').replace(/\s+/g, ' ').trim();
  if (/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060\ufeff]/.test(v)) throw new ProfileError(field, `${title}: недопустимые символы`);   // управляющие и скрытые символы не вычищаем молча, а отклоняем
  if (!v) { if (opts.required) throw new ProfileError(field, `${title}: заполните поле`); return null; }
  if (v.length < 2) throw new ProfileError(field, `${title}: минимум 2 символа`);
  if (v.length > 60) throw new ProfileError(field, `${title}: не длиннее 60 символов`);
  if (/[<>`{}\[\]\\|^~]/.test(v)) throw new ProfileError(field, `${title}: недопустимые символы`);
  if (URLISH.test(v)) throw new ProfileError(field, `${title}: без ссылок, адресов и контактов`);
  if ((v.match(/\d/g) ?? []).length >= 6 || /\+\d/.test(v)) throw new ProfileError(field, `${title}: без телефонов`);
  if (SPAM.test(v)) throw new ProfileError(field, `${title}: без рекламных слов и призывов`);
  if (!/^[\p{L}\p{N} \-.,'’"«»&()_/!№]+$/u.test(v)) throw new ProfileError(field, `${title}: допустимы буквы, цифры и простая пунктуация`);
  if (!/\p{L}/u.test(v)) throw new ProfileError(field, `${title}: нужны буквы`);
  if (/(.)\1{4,}/u.test(v)) throw new ProfileError(field, `${title}: слишком много повторов`);
  if (v.length >= 8 && v === v.toUpperCase() && /\p{Lu}/u.test(v) && v.replace(/[^\p{L}]/gu, '').length >= 8 && field === 'name') throw new ProfileError(field, `${title}: не пишите заглавными буквами`);
  return v;
}

export async function getProfile(userId: number): Promise<Profile | null> {
  const u = (await q<{ name: string | null; fleet_name: string | null }>('SELECT name, fleet_name FROM users WHERE id=$1', [userId]))[0];
  return u ? profileOf(u) : null;
}

/**
 * Меняет ТОЛЬКО users.name и users.fleet_name текущего пользователя. Роли, Telegram-привязка, телефон и владельцы объявлений не затрагиваются.
 * private: name обязательно, fleet_name сбрасывается. company: company_name обязательно, name (контактное лицо) — по желанию.
 */
export async function updateProfile(userId: number, input: { type?: unknown; name?: unknown; company_name?: unknown; avatar?: unknown }): Promise<Profile> {
  if (input.type !== 'private' && input.type !== 'company') throw new ProfileError('type', 'Выберите тип профиля');
  const isCompany = input.type === 'company';
  // Старый профиль без имени: имя не обязательно, если меняется только фото (см. проверку в транзакции). Во всех остальных случаях правила прежние.
  const blankName = !isCompany && (input.name == null || (typeof input.name === 'string' && input.name.trim() === ''));
  const name = blankName ? null : cleanLabel(input.name, 'name', { required: !isCompany });
  const company = isCompany ? cleanLabel(input.company_name, 'company_name', { required: true }) : null;
  // Фото проверяется и перекодируется ДО транзакции: при любой ошибке (имя или фото) не сохраняется ничего, прежний аватар остаётся.
  let change; try { change = await parseAvatarChange(input.avatar); } catch (e) { if (e instanceof AvatarError) throw new ProfileError('avatar', e.message); throw e; }
  return withTx(async (tx) => {
    const cur = (await tx.query('SELECT name, fleet_name FROM users WHERE id=$1 FOR UPDATE', [userId])).rows[0];
    if (!cur) throw new ProfileError('type', 'Пользователь не найден');
    if (blankName && !(change.kind !== 'keep' && !(cur.name ?? '').trim() && !(cur.fleet_name ?? '').trim())) throw new ProfileError('name', 'Имя: заполните поле');
    const avatarChanged = await applyAvatarChange(tx, userId, change);
    if (cur.name === name && cur.fleet_name === company) {                              // текст не менялся
      if (avatarChanged) await writeAudit(tx, userId, 'profile.avatar', 'user', userId, { action: change.kind });
      return profileOf(cur);
    }
    await tx.query('UPDATE users SET name=$2, fleet_name=$3 WHERE id=$1', [userId, name, company]);
    await writeAudit(tx, userId, 'profile.update', 'user', userId, { type: input.type, ...(avatarChanged ? { avatar: change.kind } : {}) });
    return profileOf({ name, fleet_name: company });
  });
}
