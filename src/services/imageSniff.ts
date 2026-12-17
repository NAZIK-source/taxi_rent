/** Тип растрового изображения по сигнатуре (первые байты), а не по заголовку Content-Type: Telegram отдаёт файлы и как
 *  application/octet-stream. Только безопасные растровые форматы; SVG, HTML, GIF и прочее не пропускаются. */
export type ImageKind = 'image/jpeg' | 'image/png' | 'image/webp';

export function sniffImage(b: Uint8Array): ImageKind | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'image/png';
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  return null;
}

export class TooLargeError extends Error {}

/** Читает тело ответа не больше max байт: при превышении поток обрывается, не дожидаясь конца загрузки. */
export async function readLimited(res: Response, max: number): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (declared > max) { await res.body?.cancel().catch(() => undefined); throw new TooLargeError('declared'); }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { await reader.cancel().catch(() => undefined); throw new TooLargeError('stream'); }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}
