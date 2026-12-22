import { InlineKeyboard, type InputFile, type Api } from 'grammy';
import { q } from '../db.js';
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
  const l = await getListing(listingId);
  if (!l) return;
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
  const caption = `${edited ? '✏️ Правка объявления на модерации' : '🆕 На модерацию'} #${listingId}\n\n${listingCaption(l)}${note ? '\n\n' + note.slice(0, 600) : ''}${rows.length > 1 ? `\n\n📷 Фото: ${rows.length}` : ''}${missing ? `\n⚠️ Не удалось показать фото: ${missing} из ${rows.length}. Одобрить нельзя, пока они недоступны.` : ''}`;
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
