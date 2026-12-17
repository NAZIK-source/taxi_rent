import { photoLimit } from '../services/photoLimit.js';

/** «1 фотографию», «2 фотографии», «5 фотографий» (винительный падеж: «загрузить N …»). */
export function photoWord(n: number): string {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return 'фотографию';
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return 'фотографии';
  return 'фотографий';
}
/** Родительный падеж: «до 1 фотографии», «до 3 фотографий». */
export const photoWordGen = (n: number) => (n % 10 === 1 && n % 100 !== 11 ? 'фотографии' : 'фотографий');
const plural = (n: number) => (photoWord(n) === 'фотографию' ? 'фотография' : photoWord(n));   // именительный: «1 фотография»

const TIPS = ['Вид автомобиля спереди.', 'Вид автомобиля сбоку.', 'Фотографию салона.'];

export function photoPromptText(limit = photoLimit()): string {
  const tips = TIPS.slice(0, limit).map((t, i) => `${i + 1}. ${t}`).join('\n');
  return `📷 Фотографии автомобиля\n\nНа одно объявление можно загрузить до ${limit} ${photoWordGen(limit)}.\n\n` +
    `Рекомендуем добавить:\n${tips}\n\nПервая фотография станет главной.\n\nМожно отправить фотографии по одной или альбомом.\n\n📷 Загружено: 0 из ${limit}`;
}

const MAX_NOTE = (_n: number) => `Максимальное количество фотографий для одного объявления достигнуто.`;

/** Сообщение после успешного добавления: актуальный счётчик и сколько ещё можно загрузить. */
export function photoAddedText(count: number, limit = photoLimit()): string {
  if (count >= limit) return `✅ Загружено ${count} из ${limit} фотографий.\n${MAX_NOTE(limit)}\nНажмите «✅ Готово», чтобы продолжить.`;
  const left = limit - count;
  return `📷 Загружено: ${count} из ${limit}\nМожно добавить ещё ${left} ${photoWord(left)}.\nНажмите «✅ Готово», когда закончите.`;
}

export function photoOverLimitText(limit = photoLimit()): string {
  const first = limit === 1 ? 'Первая фотография сохранена' : `Первые ${limit} ${plural(limit)} сохранены`;
  return `⚠️ На одно объявление можно загрузить максимум ${limit} ${photoWord(limit)}. ${first}.`;
}

/** Итог по альбому: сколько принято и сколько не добавлено (если были лишние). */
export function albumText(c: { count: number; ok: number; no: number }, limit = photoLimit()): string {
  if (c.no <= 0) return photoAddedText(c.count, limit);
  return `${photoOverLimitText(limit).replace(/\. (?=Перв)/, '.\n')}\nИз альбома добавлено: ${c.ok}, не добавлено: ${c.no}.\n✅ Загружено ${c.count} из ${limit} фотографий.\nНажмите «✅ Готово», чтобы продолжить.`;
}

export const SKIP_LABEL = 'Пропустить';
export const SKIP_LABELS = new Set(['Пропустить', 'Без фото']);   // «Без фото» — кнопка прежней версии
