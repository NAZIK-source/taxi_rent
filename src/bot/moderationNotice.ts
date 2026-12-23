import { InlineKeyboard, type InputFile, type Api } from 'grammy';
import { q } from '../db.js';
import { config } from '../config.js';
import { getListing } from '../services/listings.js';
import { listAdminTelegramIds } from '../services/adminAuth.js';
import { listingCaption } from '../services/channel.js';
import { photoStorage } from '../services/photoStorage.js';
import { storedPhotoForTelegram } from '../services/telegramPhoto.js';

const safeErr = (e: any) => [e?.name, e?.code, e?.error_code].filter(Boolean).join(':') || 'error';

/**
 * Уведомление модераторов о новом объявлении (бот и сайт). Модератор должен увидеть ВСЕ фотографии: Telegram-фото — по file_id, фото с сайта —
 * байтами с диска (после проверки хэша). Одно фото — вместе с подписью и кнопками; несколько — альбомом, затем сообщением с подписью и кнопками.
 * Недоступное для просмотра фото не скрывается: в подписи указано, сколько фото модератор увидеть не смог (одобрить такое объявление нельзя — approveListing).
 */
export async function notifyAdmins(api: Api, listingId: number, edited = false, note?: string): Promise<void> {
  const l = await getListing(listingId);                                   // только такси; спецтехника — отдельной подписью
  const body = l ? listingCaption(l) : await specialCaption(listingId);
  if (!body) return;
  const rows = await q<{ tg_file_id: string | null; storage_key: string | null; sha256: string | null; bytes: number | null }>(
    'SELECT tg_file_id, storage_key, sha256, bytes FROM photos WHERE listing_id=$1 ORDER BY position, id', [listingId]);
  const media: (string | InputFile)[] = [];
  const storage = photoStorage();
  for (const r of rows) {
    if (r.tg_file_id) { media.push(r.tg_file_id); continue; }
    const f = await storedPhotoForTelegram(storage, r);                       // JPEG из проверенного файла; null — фото недоступно (будет отмечено в подписи)
    if (f) media.push(f);
  }
  const missing = rows.length - media.length;
  const kb = new InlineKeyboard().text('✅ Одобрить', `mod_ok:${listingId}`).text('❌ Отклонить', `mod_no:${listingId}`);
  const caption = `${edited ? '✏️ Правка объявления на модерации' : '🆕 На модерацию'} #${listingId}\n\n${body}${note ? '\n\n' + note.slice(0, 600) : ''}${rows.length > 1 ? `\n\n📷 Фото: ${rows.length}` : ''}${missing ? `\n⚠️ Не удалось показать фото: ${missing} из ${rows.length}. Одобрить нельзя, пока они недоступны.` : ''}`;
  for (const adminId of await listAdminTelegramIds()) {
    try {
      if (media.length >= 2) {
        await api.sendMediaGroup(adminId, media.map((m) => ({ type: 'photo' as const, media: m })));
        await api.sendMessage(adminId, caption, { reply_markup: kb });
      } else if (media.length === 1 && caption.length <= 1000) await api.sendPhoto(adminId, media[0], { caption, reply_markup: kb });
      else if (media.length === 1) { await api.sendPhoto(adminId, media[0]); await api.sendMessage(adminId, caption, { reply_markup: kb }); }     // подпись к фото ≤ 1024 знаков: длинный текст (с пометками бота) — отдельным сообщением
      else await api.sendMessage(adminId, caption, { reply_markup: kb });
    } catch (e) { console.error('notifyAdmins', safeErr(e)); }
  }
}

/** Подпись для спецтехники: только админам, в канал и поиск бота она не попадает. */
export async function specialCaption(listingId: number): Promise<string | null> {
  const r = (await q<any>(
    `SELECT l.title, l.description, l.fleet_terms, l.price_hour, l.price_shift, l.price_day, l.price_trip, l.with_driver, l.delivery, l.contact_phone, c.name AS category, ci.name AS city
       FROM listings l JOIN categories c ON c.id=l.category_id JOIN cities ci ON ci.id=l.city_id WHERE l.id=$1 AND l.section='special'`, [listingId]))[0];
  if (!r) return null;
  const prices = ([[r.price_hour, 'час'], [r.price_shift, 'смена'], [r.price_day, 'сутки'], [r.price_trip, 'рейс']] as const).filter(([v]) => v).map(([v, u]) => `${v} ₸/${u}`).join(' · ');
  return [`🚜 Спецтехника: ${r.category}`, r.title, `📍 ${r.city}`, `💰 ${prices}`, `${r.with_driver ? 'С оператором' : 'Без оператора'}${r.delivery ? ', доставка' : ''}`,
    r.contact_phone && `📞 ${r.contact_phone}`, r.fleet_terms && `Условия: ${String(r.fleet_terms).slice(0, 150)}`, r.description && String(r.description).slice(0, 300),
    config.specialPublic ? null : 'ℹ️ Раздел закрыт: после одобрения объявление пока не видно на сайте.'].filter(Boolean).join('\n');
}

/** Короткое уведомление админам о решении бота-модератора (режим on): кнопка отмены решения. Решение уже применено. */
export async function notifyAutoDecision(api: Api, listingId: number, decision: 'approve' | 'reject', reasons: string[]): Promise<void> {
  const t = (await q<{ title: string }>('SELECT title FROM listings WHERE id=$1', [listingId]))[0]?.title ?? '';
  const kb = new InlineKeyboard();
  if (decision === 'approve') kb.text('🚫 Отменить: снять с публикации', `am:rv:${listingId}`);
  else kb.text('✅ Отменить отказ и одобрить', `am:ok:${listingId}`);
  const text = decision === 'approve' ? `🤖 Бот одобрил #${listingId} ${t}${reasons.length ? '\n' + reasons.map((r) => '⚠️ ' + r).join('\n').slice(0, 800) : ''}` : `🤖 Бот отклонил #${listingId} ${t}\n${reasons.map((r) => '• ' + r).join('\n').slice(0, 800)}`;
  for (const adminId of await listAdminTelegramIds()) await api.sendMessage(adminId, text, { reply_markup: kb }).catch((e) => console.error('notifyAutoDecision', safeErr(e)));
}
