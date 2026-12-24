import { GrammyError, InlineKeyboard, type Api, type InputFile } from 'grammy';
import { pool, q, withTx } from '../db.js';
import { config, isPublicHttps } from '../config.js';
import { photoStorage } from './photoStorage.js';
import { storedPhotoForTelegram } from './telegramPhoto.js';
import { brandDisplay, getListing, PUBLIC_STATUSES, TAXI_APP_LABEL, TAXI_APPS } from './listings.js';

const STATUS_LABEL: Record<string, string> = {
  active: '🟢 Свободна', rented: '🔴 Занята', paused: '⏸ Пауза', pending: '🕓 На модерации', rejected: '❌ Отклонено',
  blocked: '⛔ Заблокировано',
};
/** Статусы, при которых владелец недоступен для связи: в канале нет телефона и кнопок связи, только ссылки на сайт. */
export const INACTIVE_PUBLIC = ['rented', 'paused'];
const CHANNEL_STATUS_LABEL: Record<string, string> = { rented: '🔴 Автомобиль сейчас сдан', paused: '⏸ Объявление приостановлено владельцем' };
export const fmt = (n: number | null) => (n == null ? '—' : n.toLocaleString('ru-RU').replace(/ /g, ' '));
const FUEL: Record<string, string> = { petrol: 'Бензин', gas: 'Газ', hybrid: 'Гибрид', diesel: 'Дизель', electric: 'Электро' };

/** Адрес карточки на сайте. Сейчас карточка — /car/?id=<id>. Красивые адреса /<город>/<slug>/<id> пока только редиректятся
 *  nginx-ом на неё (старые публикации в канале); когда сайт научится их отдавать сам, меняется только эта функция. */
export function listingUrl(l: any): string {
  return `${config.siteUrl}/car/?id=${Number(l.id)}`;
}

/** Ссылки на сайт из постов канала несут метку источника; ответы бота её не получают. */
const fromChannel = (url: string) => `${url}${url.includes('?') ? '&' : '?'}src=tg`;

/** Лимит Telegram на подпись к фото — 1024. По умолчанию оставляем запас под префиксы («Предпросмотр», «На модерацию»). */
export const CAPTION_MAX = 990;

/**
 * Единый вид публикации: канал, бот и предпросмотр используют одну функцию.
 * forChannel: номер телефона текстом показываем только если CHANNEL_SHOW_PHONE=true (кнопки связи остаются).
 */
export function listingCaption(l: any, o: { forChannel?: boolean; maxLen?: number; noStatus?: boolean; noPhone?: boolean } = {}): string {
  const maxLen = o.maxLen ?? CAPTION_MAX;
  // Телефон в канале — только если включён CHANNEL_SHOW_PHONE и объявление active: у занятого/на паузе контактов нет нигде.
  // noPhone (поиск в боте): телефон не показывается никогда, независимо от CHANNEL_SHOW_PHONE; контакты — только по кнопке «Связаться».
  const showPhone = o.noPhone ? false : o.forChannel ? config.channelShowPhone && !INACTIVE_PUBLIC.includes(l.status) : true;
  const prices = [
    l.price_day ? `${fmt(l.price_day)} ₸/сутки` : '',
    l.price_week ? `${fmt(l.price_week)} ₸/неделя` : '',
    l.price_month ? `${fmt(l.price_month)} ₸/мес` : '',
  ].filter(Boolean).join(' · ');
  const apps = (l.taxi_apps ?? []).filter((a: string) => (TAXI_APPS as readonly string[]).includes(a))
    .map((a: keyof typeof TAXI_APP_LABEL) => TAXI_APP_LABEL[a]).join(', ');
  const tech = [l.gearbox ? (l.gearbox === 'auto' ? 'Автомат' : 'Механика') : '', l.fuel ? FUEL[l.fuel] : ''].filter(Boolean).join(' · ');
  const head = [
    `🚕 ${brandDisplay(l.make)} ${l.model}, ${l.year}`,
    `📍 ${l.city}`,
    `💰 ${prices}`,
    `🔒 Залог: ${l.deposit ? fmt(l.deposit) + ' ₸' : 'без залога'}`,
    l.no_downpayment ? '✅ Без первоначального взноса' : '',
    l.buyout ? '🔑 Возможен выкуп' : '',
    apps ? `📱 Работа в: ${apps}` : '',
    tech ? `⚙️ ${tech}` : '',
    l.mileage_limit_km ? `🛣 Пробег: до ${fmt(l.mileage_limit_km)} км/сутки` : '🛣 Пробег без ограничений',
    l.delivery ? '🚚 Есть доставка' : '',
  ].filter(Boolean);
  const tail = [
    o.noStatus ? '' : (o.forChannel ? CHANNEL_STATUS_LABEL[l.status] : undefined) ?? STATUS_LABEL[l.status] ?? '',
    showPhone && l.contact_phone ? `📞 ${l.contact_phone}` : '',
    Number.isInteger(Number(l.id)) && Number(l.id) > 0 ? `🆔 #${l.id}` : '',   // в предпросмотре номера ещё нет — технический «#—» не показываем
  ].filter(Boolean);

  // Условия автопарка вставляем в оставшееся место, чтобы подпись никогда не превышала лимит Telegram.
  const terms = String(l.fleet_terms ?? '').replace(/\s+/g, ' ').trim();
  const fixedLen = [...head, ...tail].join('\n').length;
  const room = maxLen - fixedLen - 4;
  let termsLine = '';
  if (terms && room >= 20) termsLine = `📋 ${terms.length <= room ? terms : terms.slice(0, room - 1).trimEnd() + '…'}`;
  const out = [...head, ...(termsLine ? [termsLine] : []), ...tail].join('\n');
  return out.length <= maxLen ? out : out.slice(0, maxLen - 1) + '…';
}

/** Кнопки связи под постом. Невалидные для Telegram адреса (localhost, не https) в кнопки не попадают. */
export function contactKeyboard(l: any): InlineKeyboard | undefined {
  const kb = new InlineKeyboard();
  if (INACTIVE_PUBLIC.includes(l.status)) {
    // Занято/на паузе: контакты владельца не показываем, ведём в каталог и на карточку.
    if (!isPublicHttps(config.siteUrl)) return undefined;
    kb.url('🚕 Найти свободное авто', fromChannel(`${config.siteUrl}/cars/`));
    if (Number.isInteger(Number(l.id)) && Number(l.id) > 0) kb.row().url('🌐 На сайте', fromChannel(listingUrl(l)));
    return kb;
  }
  let rowItems = 0;
  const tg = l.contact_telegram ? String(l.contact_telegram).replace(/^@/, '') : '';
  const wa = l.contact_phone ? String(l.contact_phone).replace(/\D/g, '') : '';
  const id = Number(l.id);
  const tracked = config.channelTrackedLinks && isPublicHttps(config.siteUrl) && Number.isInteger(id) && id > 0;
  const link = (kind: 'telegram' | 'whatsapp', direct: string) => (tracked ? `${config.siteUrl}/api/go/${id}/${kind}` : direct);
  if (/^[A-Za-z0-9_]{5,32}$/.test(tg)) { kb.url('✈️ Telegram', link('telegram', `https://t.me/${tg}`)); rowItems++; }
  if (wa.length >= 10 && wa.length <= 15) { kb.url('💬 WhatsApp', link('whatsapp', `https://wa.me/${wa}`)); rowItems++; }
  if (isPublicHttps(config.siteUrl) && l.slug) {
    if (rowItems) kb.row();
    kb.url('🌐 На сайте', fromChannel(listingUrl(l)));
    rowItems++;
  }
  return rowItems ? kb : undefined;
}

/** Исход отправки нового поста неизвестен: автоповторы запрещены, нужна ручная сверка канала. */
export class ChannelUncertainError extends Error { constructor(m: string) { super(m); this.name = 'ChannelUncertainError'; } }
/** Однозначный отказ Telegram (ответ 4xx, включая 429): сообщение не создано, повтор безопасен. Всё остальное (сеть, таймаут, 5xx) — неопределённо. */
export const definiteTelegramRefusal = (e: unknown) => e instanceof GrammyError && e.error_code >= 400 && e.error_code < 500;

const notFound = (e: any) => /message to (edit|delete) not found|MESSAGE_ID_INVALID/i.test(String(e?.description ?? e?.message ?? e));
const notModified = (e: any) => /message is not modified/i.test(String(e?.description ?? e?.message ?? e));

class TextToPhoto extends Error {}
export type SyncOutcome = 'posted' | 'edited' | 'removed' | 'noop' | 'disabled';

/**
 * Приводит пост в канале к текущему состоянию объявления. Идемпотентна: повторный вызов ничего не дублирует.
 * Ошибки Telegram НЕ глотаются — их классифицирует очередь (channelQueue) и решает про повтор.
 * Вызывать только из очереди: параллельные вызовы для одного объявления исключены её блокировкой.
 */
export async function syncChannel(api: Api, listingId: number): Promise<SyncOutcome> {
  if (!config.channelId) return 'disabled';
  // Второй рубеж защиты от дубля поста: сериализуем синхронизацию одного объявления на уровне БД,
  // даже если её вызовут мимо очереди. Блокировка сессионная и снимается при любом исходе.
  const c = await pool.connect();
  try {
    await c.query('SELECT pg_advisory_lock($1, $2)', [727275, listingId]);
    return await syncChannelLocked(api, listingId);
  } finally {
    await c.query('SELECT pg_advisory_unlock($1, $2)', [727275, listingId]).catch(() => {});
    c.release();
  }
}

async function syncChannelLocked(api: Api, listingId: number): Promise<SyncOutcome> {
  const l = await getListing(listingId);
  const post = (await q('SELECT * FROM channel_posts WHERE listing_id=$1', [listingId]))[0];

  // В канале только одобренные объявления. Остальное (архив, блок, pending, rejected) — снимаем.
  if (!l || !PUBLIC_STATUSES.includes(l.status) || l.is_test) {
    if (!post) return 'noop';
    await api.deleteMessage(post.chat_id, post.message_id).catch((e) => { if (!notFound(e)) throw e; });
    await q('DELETE FROM channel_posts WHERE listing_id=$1', [listingId]);
    return 'removed';
  }

  const caption = listingCaption(l, { forChannel: true });
  const reply_markup = contactKeyboard(l);
  // Главное фото — первое по позиции. Telegram-фото (бот) — по file_id; фото, загруженное через сайт, — байтами с диска (JPEG), после проверки хэша.
  const photos = await q<{ id: number; tg_file_id: string | null; storage_key: string | null; sha256: string | null; bytes: number | null }>(
    'SELECT id, tg_file_id, storage_key, sha256, bytes FROM photos WHERE listing_id=$1 ORDER BY position, id', [listingId]);
  const main = photos[0];                                                    // главное фото — строго первое по position (смешанные Telegram/сайт не меняют порядок)
  const mainId = main ? Number(main.id) : null;
  if (post) {
    try {
      // При правке пустая клавиатура явно СНИМАЕТ прежние кнопки (если новых нет, например кнопки связи у занятого авто).
      const editMarkup = reply_markup ?? new InlineKeyboard();
      // Сменилось главное фото (на посте другое или неизвестно какое): заменяем фото В ТОМ ЖЕ сообщении (без нового поста и дубля) вместе с подписью.
      if (post.has_photo && main && mainId !== (post.photo_id == null ? null : Number(post.photo_id))) {
        const media = main.tg_file_id ?? (main.storage_key ? await storedPhotoForTelegram(photoStorage(), main) : null);
        if (!media) throw new Error('main photo is not readable');
        try {
          await api.editMessageMedia(post.chat_id, post.message_id, { type: 'photo', media, caption }, { reply_markup: editMarkup });
          await q('UPDATE channel_posts SET photo_id=$2 WHERE listing_id=$1', [listingId, mainId]);
          return 'edited';
        } catch (e) { if (!notModified(e)) throw e; await q('UPDATE channel_posts SET photo_id=$2 WHERE listing_id=$1', [listingId, mainId]); }   // то же фото уже стоит: достаточно подписи
      }
      // Пост был текстовым, а фото появилось (например, фото на сайте, которое бот раньше не видел): в текстовое сообщение фото не добавить —
      // удаляем его и публикуем один новый пост с фото ниже (запись канала снимается вместе с удалением, дубля не будет).
      if (!post.has_photo && main) {
        if (!main.tg_file_id && !(main.storage_key && await storedPhotoForTelegram(photoStorage(), main))) throw new Error('main photo is not readable');   // не удаляем пост, пока не убедились, что новый можно опубликовать
        await api.deleteMessage(post.chat_id, post.message_id).catch((e) => { if (!notFound(e)) throw e; });
        await q('DELETE FROM channel_posts WHERE listing_id=$1', [listingId]);
        throw new TextToPhoto();
      }
      if (post.has_photo) await api.editMessageCaption(post.chat_id, post.message_id, { caption, reply_markup: editMarkup });
      else await api.editMessageText(post.chat_id, post.message_id, caption, { reply_markup: editMarkup });
      return 'edited';
    } catch (e) {
      if (!(e instanceof TextToPhoto)) {                                      // TextToPhoto: пост уже удалён, публикуем новый ниже
        if (notModified(e)) return 'noop';
        if (!notFound(e)) throw e;
        // Пост удалили вручную — публикуем заново.
        await q('DELETE FROM channel_posts WHERE listing_id=$1', [listingId]);
      }
    }
  }

  let input: string | InputFile | null = main?.tg_file_id ?? null;
  if (!input && main?.storage_key) {
    input = await storedPhotoForTelegram(photoStorage(), main);
    // Фото есть, но прочитать его нельзя: НЕ публикуем текстом без фото (после этого пост остался бы без фото навсегда), а повторяем позже.
    if (!input) throw new Error('main photo is not readable');
  }
  // Защита от слепого повтора: если прошлая отправка этого объявления закончилась неопределённо (или процесс упал между отправкой и записью),
  // пост мог уже появиться в канале. Автоматически не повторяем — нужна ручная сверка (reconcileChannelPost).
  if ((await q('SELECT 1 FROM channel_send_guard WHERE listing_id=$1', [listingId])).length) {
    throw new ChannelUncertainError('предыдущая отправка в канал завершилась неопределённо — сверьте канал вручную');
  }
  await q(`INSERT INTO channel_send_guard (listing_id) VALUES ($1)`, [listingId]);
  let msg: { chat: { id: number }; message_id: number };
  try {
    msg = input
      ? await api.sendPhoto(config.channelId, input, { caption, reply_markup })
      : await api.sendMessage(config.channelId, caption, { reply_markup });
  } catch (e) {
    if (definiteTelegramRefusal(e)) { await q('DELETE FROM channel_send_guard WHERE listing_id=$1', [listingId]); throw e; }   // Telegram ответил отказом: поста нет
    await q(`UPDATE channel_send_guard SET state='uncertain', note=$2 WHERE listing_id=$1`, [listingId, String((e as any)?.message ?? e).slice(0, 300)]).catch(() => {});
    throw new ChannelUncertainError(`исход отправки неизвестен: ${String((e as any)?.message ?? e).slice(0, 200)}`);
  }
  // Ответ получен — пост существует. Если запись не удалась, guard остаётся (с message_id для сверки), повтор не опубликует второй пост.
  await q(`UPDATE channel_send_guard SET chat_id=$2, message_id=$3 WHERE listing_id=$1`, [listingId, msg.chat.id, msg.message_id]).catch(() => {});
  await withTx(async (tx) => {
    await tx.query(
      `INSERT INTO channel_posts (listing_id, chat_id, message_id, has_photo, photo_id) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (listing_id) DO UPDATE SET chat_id=$2, message_id=$3, has_photo=$4, photo_id=$5, posted_at=now()`,
      [listingId, msg.chat.id, msg.message_id, !!input, input ? mainId : null]);
    await tx.query('DELETE FROM channel_send_guard WHERE listing_id=$1', [listingId]);
  });
  return 'posted';
}

/** Публичная ссылка на пост в канале: только если канал задан как @username (у закрытых каналов публичной ссылки нет). */
export function channelPostUrl(post: { message_id: number | string } | null | undefined): string | null {
  const m = /^@([A-Za-z][A-Za-z0-9_]{4,31})$/.exec(String(config.channelId ?? ''));
  return m && post && Number(post.message_id) > 0 ? `https://t.me/${m[1]}/${Number(post.message_id)}` : null;
}
