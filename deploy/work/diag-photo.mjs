// Диагностика фото (только чтение). Запускается ВНУТРИ рабочего контейнера через diag-photo.sh; берёт DATABASE_URL и BOT_TOKEN из его окружения.
// Печатает: статус getFile, HTTP-статус скачивания, Content-Type, Content-Length, фактический размер, формат по сигнатуре.
// Не печатает: токен, адреса с токеном, file_id, путь файла Telegram, содержимое, тексты ошибок библиотек.
import pg from 'pg';
const id = Number(process.env.PHOTO_ID);
const MAX = 10 * 1024 * 1024;
const base = process.env.TG_API_BASE || 'https://api.telegram.org';
const out = (k, v) => console.log(`${k.padEnd(28)} ${v}`);
const sig = (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff ? 'JPEG'
  : b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 ? 'PNG'
  : b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' ? 'WebP'
  : b.length >= 3 && b.toString('latin1', 0, 3) === 'GIF' ? 'GIF (не поддерживается)'
  : /^\s*<(\?xml|svg|!doctype|html)/i.test(b.toString('latin1', 0, 64)) ? 'текст/HTML/SVG (не изображение)' : 'неизвестный формат';
if (!Number.isInteger(id) || id < 1) { console.log('Нужен номер фото: PHOTO_ID=<число>'); process.exit(2); }
const token = process.env.BOT_TOKEN || '';
if (!token) { console.log('BOT_TOKEN в контейнере не задан'); process.exit(2); }
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
const row = (await db.query(`SELECT p.tg_file_id IS NOT NULL AS has_file, l.status FROM photos p JOIN listings l ON l.id=p.listing_id WHERE p.id=$1`, [id])).rows[0];
const fid = row?.has_file ? (await db.query('SELECT tg_file_id FROM photos WHERE id=$1', [id])).rows[0].tg_file_id : null;
await db.end();
out('Фото в базе', row ? `есть, статус объявления: ${row.status}, tg_file_id: ${fid ? 'задан' : 'пусто'}` : 'НЕТ такого фото');
if (!fid) process.exit(1);
let path;
try {
  const r = await fetch(`${base}/bot${token}/getFile`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ file_id: fid }), signal: AbortSignal.timeout(10000) });
  const j = await r.json().catch(() => ({}));
  out('getFile', j.ok ? `ok (HTTP ${r.status})` : `ОШИБКА HTTP ${r.status}, error_code=${j.error_code ?? '?'}`);
  if (j.ok) { path = j.result?.file_path; out('file_size по данным Telegram', j.result?.file_size ?? 'нет'); out('file_path', path ? `есть, расширение: ${String(path).split('.').pop().slice(0, 5)}` : 'нет'); }
} catch (e) { out('getFile', `ошибка сети (${e?.name ?? 'Error'})`); }
if (!path) process.exit(1);
try {
  const res = await fetch(`${base}/file/bot${token}/${path}`, { signal: AbortSignal.timeout(10000) });
  out('Скачивание: HTTP', res.status);
  out('Content-Type', res.headers.get('content-type') ?? '(нет)');
  out('Content-Length (заголовок)', res.headers.get('content-length') ?? '(нет)');
  const reader = res.body.getReader(); const chunks = []; let total = 0, over = false;
  for (;;) { const { done, value } = await reader.read(); if (done) break; total += value.byteLength; chunks.push(Buffer.from(value)); if (total > MAX) { over = true; await reader.cancel(); break; } }
  const buf = Buffer.concat(chunks);
  out('Фактический размер, байт', over ? `больше лимита ${MAX} (чтение прервано)` : total);
  out('Формат по сигнатуре', sig(buf));
} catch (e) { out('Скачивание', `ошибка сети (${e?.name ?? 'Error'})`); process.exit(1); }
