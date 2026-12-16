import type { Api } from 'grammy';
import { q } from '../db.js';
import { config } from '../config.js';
import { getListing } from './listings.js';

const STATUS_LABEL: Record<string, string> = { active: '🟢 Свободна', rented: '🔴 Занята', paused: '⏸ Пауза' };
const fmt = (n: number | null) => (n == null ? '—' : n.toLocaleString('ru-RU').replace(/ /g, ' '));

export function listingCaption(l: any): string {
  const lines = [
    `🚗 ${l.make} ${l.model}, ${l.year}`,
    `📍 ${l.city}`,
    `💰 ${fmt(l.price_day)} ₸/сутки${l.price_month ? ` · ${fmt(l.price_month)} ₸/мес` : ''}`,
    `🔒 Залог: ${l.deposit ? fmt(l.deposit) + ' ₸' : 'без залога'}`,
    l.gearbox ? `⚙️ ${l.gearbox === 'auto' ? 'Автомат' : 'Механика'}` : '',
    l.delivery ? '🚚 Есть доставка' : '',
    STATUS_LABEL[l.status] ?? '',
    l.contact_phone ? `📞 ${l.contact_phone}` : '',
    l.contact_telegram ? `✈️ @${String(l.contact_telegram).replace(/^@/, '')}` : '',
    `\n🔎 Все предложения: ${config.siteUrl}/cars/${l.id}`,
  ];
  return lines.filter(Boolean).join('\n');
}

/** Публикует/обновляет/удаляет пост в канале. Любые сбои канала не ломают основную операцию. */
export async function syncChannel(api: Api, listingId: number): Promise<void> {
  if (!config.channelId) return;
  try {
    const l = await getListing(listingId);
    const post = (await q('SELECT * FROM channel_posts WHERE listing_id=$1', [listingId]))[0];

    if (!l || ['archived', 'blocked', 'draft'].includes(l.status)) {
      if (post) {
        await api.deleteMessage(post.chat_id, post.message_id).catch(() => {});
        await q('DELETE FROM channel_posts WHERE listing_id=$1', [listingId]);
      }
      return;
    }
    const caption = listingCaption(l);
    if (post) {
      if (post.has_photo) await api.editMessageCaption(post.chat_id, post.message_id, { caption }).catch(ignoreNotModified);
      else await api.editMessageText(post.chat_id, post.message_id, caption).catch(ignoreNotModified);
      return;
    }
    const photo = (await q<{ tg_file_id: string }>('SELECT tg_file_id FROM photos WHERE listing_id=$1 AND tg_file_id IS NOT NULL ORDER BY position LIMIT 1', [listingId]))[0];
    const msg = photo
      ? await api.sendPhoto(config.channelId, photo.tg_file_id, { caption })
      : await api.sendMessage(config.channelId, caption);
    await q(
      'INSERT INTO channel_posts (listing_id, chat_id, message_id, has_photo) VALUES ($1,$2,$3,$4) ON CONFLICT (listing_id) DO NOTHING',
      [listingId, msg.chat.id, msg.message_id, !!photo],
    );
  } catch (e) {
    console.error('syncChannel error', listingId, e);
  }
}

function ignoreNotModified(e: any) {
  if (!String(e?.description ?? e).includes('message is not modified')) throw e;
}
