import { InlineKeyboard, type Api } from 'grammy';
import { q } from '../db.js';
import { config } from '../config.js';
import { getListing, PUBLIC_STATUSES, TAXI_APP_LABEL, TAXI_APPS } from './listings.js';

const STATUS_LABEL: Record<string, string> = {
  active: '🟢 Свободна', rented: '🔴 Занята', paused: '⏸ Пауза', pending: '🕓 На модерации', rejected: '❌ Отклонено',
};
const fmt = (n: number | null) => (n == null ? '—' : n.toLocaleString('ru-RU').replace(/ /g, ' '));
const FUEL: Record<string, string> = { petrol: 'Бензин', gas: 'Газ', hybrid: 'Гибрид', diesel: 'Дизель', electric: 'Электро' };

export function listingUrl(l: any): string {
  return `${config.siteUrl}/${l.city_slug}/${l.slug}/${l.id}`;
}

/** Единый вид публикации: канал, бот и предпросмотр используют одну функцию. */
export function listingCaption(l: any): string {
  const prices = [
    l.price_day ? `${fmt(l.price_day)} ₸/сутки` : '',
    l.price_week ? `${fmt(l.price_week)} ₸/неделя` : '',
    l.price_month ? `${fmt(l.price_month)} ₸/мес` : '',
  ].filter(Boolean).join(' · ');
  const apps = (l.taxi_apps ?? []).filter((a: string) => (TAXI_APPS as readonly string[]).includes(a))
    .map((a: keyof typeof TAXI_APP_LABEL) => TAXI_APP_LABEL[a]).join(', ');
  const lines = [
    `🚕 ${l.make} ${l.model}, ${l.year}`,
    `📍 ${l.city}`,
    `💰 ${prices}`,
    `🔒 Залог: ${l.deposit ? fmt(l.deposit) + ' ₸' : 'без залога'}`,
    l.no_downpayment ? '✅ Без первоначального взноса' : '',
    l.buyout ? '🔑 Возможен выкуп' : '',
    apps ? `📱 Работа в: ${apps}` : '',
    [l.gearbox ? (l.gearbox === 'auto' ? 'Автомат' : 'Механика') : '', l.fuel ? FUEL[l.fuel] : ''].filter(Boolean).join(' · ')
      ? `⚙️ ${[l.gearbox ? (l.gearbox === 'auto' ? 'Автомат' : 'Механика') : '', l.fuel ? FUEL[l.fuel] : ''].filter(Boolean).join(' · ')}` : '',
    l.mileage_limit_km ? `🛣 Пробег: до ${fmt(l.mileage_limit_km)} км/сутки` : '🛣 Пробег без ограничений',
    l.delivery ? '🚚 Есть доставка' : '',
    l.fleet_terms ? `📋 ${l.fleet_terms}` : '',
    STATUS_LABEL[l.status] ?? '',
    l.contact_phone ? `📞 ${l.contact_phone}` : '',
    `🆔 #${l.id}`,
  ];
  return lines.filter(Boolean).join('\n');
}

/** Кнопки связи с арендодателем под постом. */
export function contactKeyboard(l: any): InlineKeyboard {
  const kb = new InlineKeyboard();
  const tg = l.contact_telegram ? String(l.contact_telegram).replace(/^@/, '') : '';
  const wa = l.contact_phone ? String(l.contact_phone).replace(/\D/g, '') : '';
  if (tg) kb.url('✈️ Telegram', `https://t.me/${tg}`);
  if (wa) kb.url('💬 WhatsApp', `https://wa.me/${wa}`);
  kb.row().url('🌐 На сайте', listingUrl(l));
  return kb;
}

/** Публикует/обновляет/удаляет пост в канале. Любые сбои канала не ломают основную операцию. */
export async function syncChannel(api: Api, listingId: number): Promise<void> {
  if (!config.channelId) return;
  try {
    const l = await getListing(listingId);
    const post = (await q('SELECT * FROM channel_posts WHERE listing_id=$1', [listingId]))[0];

    // В канале только одобренные объявления. Остальное (архив, блок, pending, rejected) — снимаем.
    if (!l || !PUBLIC_STATUSES.includes(l.status)) {
      if (post) {
        await api.deleteMessage(post.chat_id, post.message_id).catch(() => {});
        await q('DELETE FROM channel_posts WHERE listing_id=$1', [listingId]);
      }
      return;
    }
    const caption = listingCaption(l);
    const reply_markup = contactKeyboard(l);
    if (post) {
      if (post.has_photo) await api.editMessageCaption(post.chat_id, post.message_id, { caption, reply_markup }).catch(ignoreNotModified);
      else await api.editMessageText(post.chat_id, post.message_id, caption, { reply_markup }).catch(ignoreNotModified);
      return;
    }
    const photo = (await q<{ tg_file_id: string }>('SELECT tg_file_id FROM photos WHERE listing_id=$1 AND tg_file_id IS NOT NULL ORDER BY position LIMIT 1', [listingId]))[0];
    const msg = photo
      ? await api.sendPhoto(config.channelId, photo.tg_file_id, { caption, reply_markup })
      : await api.sendMessage(config.channelId, caption, { reply_markup });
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
