// Продуктовая политика: бесплатно — не более 3 фотографий на объявление.
// Единая точка для бота, серверного создания объявления и будущего веб-размещения.
// Платные дополнительные фото в будущем потребуют лишь изменить photoLimit(); тарифы и оплата сейчас не реализованы.
export const FREE_PHOTO_LIMIT = 3;

export function photoLimit(_ctx?: { listingId?: number; ownerId?: number }): number {
  return FREE_PHOTO_LIMIT;
}

export class PhotoLimitError extends Error {
  constructor(public readonly limit: number) {
    super(`Превышен лимит фотографий: не более ${limit} на объявление`);
    this.name = 'PhotoLimitError';
  }
}
