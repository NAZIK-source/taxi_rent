// Аватар владельца: показ (жёлтый круг с инициалами остаётся под фото и виден, пока фото грузится или если загрузка не удалась)
// и подготовка выбранного файла: квадратная миниатюра 256×256 в canvas (поворот по EXIF учитывает браузер). Исходник не отправляется.
import { h } from './ui.js?v=3d3a821bbe';

const SRC = '/api/web/me/avatar?v=';
export function avatarImg(version) {
  const img = h('img', { src: SRC + encodeURIComponent(version), alt: '', decoding: 'async', draggable: 'false' });
  img.addEventListener('error', () => img.remove(), { once: true });          // ошибка загрузки — остаются инициалы
  return img;
}
export function avatarEl(cls, initials, version) {
  const el = h('span', { class: 'avatar ' + cls, 'aria-hidden': 'true' }, initials || 'T');
  if (version) el.append(avatarImg(version));
  return el;
}

export const AV = { PX: 256, MAX_FILE: 20 * 1024 * 1024, MAX_PIXELS: 100_000_000, MIN_SIDE: 32 };
export class AvatarPickError extends Error {}

/** Файл → { canvas (круглый предпросмотр), data (base64 JPEG ~20 КБ) }. Бросает AvatarPickError с понятным текстом. */
export async function prepareAvatar(file) {
  if (!file || !/^image\/(jpeg|png|webp)$/.test(file.type)) throw new AvatarPickError('Выберите фото в формате JPEG, PNG или WebP.');
  if (file.size > AV.MAX_FILE) throw new AvatarPickError('Файл слишком большой. Выберите фото до 20 МБ.');
  let bmp;
  try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
  catch { try { bmp = await createImageBitmap(file); } catch { throw new AvatarPickError('Не удалось прочитать изображение. Выберите другое фото.'); } }
  try {
    const w = bmp.width, hh = bmp.height;
    if (w < AV.MIN_SIDE || hh < AV.MIN_SIDE) throw new AvatarPickError('Фото слишком маленькое. Выберите изображение от 32×32.');
    if (w * hh > AV.MAX_PIXELS) throw new AvatarPickError('Разрешение слишком большое. Выберите другое фото.');
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = AV.PX;
    const ctx = canvas.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, AV.PX, AV.PX);
    const s = Math.min(w, hh), sx = (w - s) / 2, sy = (hh - s) / 2;
    ctx.imageSmoothingQuality = 'high'; ctx.drawImage(bmp, sx, sy, s, s, 0, 0, AV.PX, AV.PX);
    const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.9));
    if (!blob) throw new AvatarPickError('Не удалось обработать изображение. Выберите другое фото.');
    const data = await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(',')[1] || ''); fr.onerror = rej; fr.readAsDataURL(blob); });
    return { canvas, data };
  } finally { if (bmp.close) bmp.close(); }
}
