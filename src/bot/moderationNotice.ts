import { InlineKeyboard, InputFile, type Api } from 'grammy';
import { q } from '../db.js';
import { getListing } from '../services/listings.js';
import { listAdminTelegramIds } from '../services/adminAuth.js';
import { listingCaption } from '../services/channel.js';
import { matchesStored } from '../services/photoIntegrity.js';
import { photoStorage } from '../services/photoStorage.js';

const safeErr = (e: any) => [e?.name, e?.code, e?.error_code].filter(Boolean).join(':') || 'error';

/**
 * Уведомление модераторов о новом объявлении (бот и сайт). Фото из Telegram — по file_id; фото, загруженное через сайт, —
 * байтами с диска (после проверки хэша); нет доступного фото — текстом. Ошибки отправки не прерывают работу.
 */
export async function notifyAdmins(api: Api, listingId: number): Promise<void> {
  const l = await getListing(listingId);
  if (!l) return;
  const photo = (await q<{ tg_file_id: string | null; storage_key: string | null; sha256: string | null; bytes: number | null }>(
    'SELECT tg_file_id, storage_key, sha256, bytes FROM photos WHERE listing_id=$1 ORDER BY position LIMIT 1', [listingId]))[0];
  let media: string | InputFile | null = photo?.tg_file_id ?? null;
  if (!media && photo?.storage_key) {
    const storage = photoStorage();
    try {
      const data = storage ? await storage.read(photo.storage_key, 2 * 1024 * 1024) : null;
      if (data && matchesStored(data, photo.sha256, photo.bytes)) media = new InputFile(data, 'photo.webp');
    } catch { /* уйдёт текстом */ }
  }
  const kb = new InlineKeyboard().text('✅ Одобрить', `mod_ok:${listingId}`).text('❌ Отклонить', `mod_no:${listingId}`);
  const caption = `🆕 На модерацию #${listingId}\n\n${listingCaption(l)}`;
  for (const adminId of await listAdminTelegramIds()) {
    const send = media ? api.sendPhoto(adminId, media, { caption, reply_markup: kb }) : api.sendMessage(adminId, caption, { reply_markup: kb });
    await send.catch((e) => console.error('notifyAdmins', safeErr(e)));
  }
}
