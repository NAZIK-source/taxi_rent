// Перенос фото из Telegram на локальный диск. По умолчанию — ТОЛЬКО ПОДСЧЁТ (dry-run): ничего не пишет, в Telegram не ходит.
//   node dist/scripts/photo-migrate.js                       # dry-run
//   node dist/scripts/photo-migrate.js --apply --limit 5     # реально перенести первые 5
//   node dist/scripts/photo-migrate.js --apply               # перенести всё; можно запускать повторно
// Параметры: --listing N (только это объявление), --limit N, --delay-ms N (пауза между фото, по умолчанию 300), --max-attempts N (по умолчанию 3).
// Нужны: PHOTO_STORAGE_DIR, DATABASE_URL, BOT_TOKEN (для --apply). Токен и file_id в вывод не попадают.
import { config } from '../src/config.js';
import { pool } from '../src/db.js';
import { mirrorPending, telegramFetcher } from '../src/services/photoMirror.js';
import { photoStorage } from '../src/services/photoStorage.js';

const argv = process.argv.slice(2);
const flag = (n: string) => argv.includes(`--${n}`);
const val = (n: string): number | undefined => {
  const i = argv.indexOf(`--${n}`);
  if (i < 0) return undefined;
  const v = Number(argv[i + 1]);
  if (!Number.isInteger(v) || v < 0) throw new Error(`--${n}: нужно целое неотрицательное число`);
  return v;
};

try {
  const apply = flag('apply');
  const storage = photoStorage();
  console.log(`режим: ${apply ? 'APPLY (запись)' : 'dry-run (только подсчёт)'}; хранилище: ${storage ? 'настроено' : 'НЕ настроено (PHOTO_STORAGE_DIR)'}`);
  if (apply && !storage) throw new Error('PHOTO_STORAGE_DIR не задан или некорректен');
  if (apply && !config.botToken) throw new Error('BOT_TOKEN не задан: без него файлы из Telegram не скачать');
  const s = await mirrorPending({
    apply, limit: val('limit'), listingId: val('listing'), maxAttempts: val('max-attempts'), delayMs: val('delay-ms') ?? 300,
    fetchFile: apply ? telegramFetcher(config.botToken) : undefined, storage, log: (l) => console.log(l),
  });
  console.log(JSON.stringify(s, null, 2));
  if (!apply) console.log('Dry-run: ничего не изменено. Для переноса добавьте --apply (рекомендуется начать с --limit 5).');
  process.exitCode = s.failed > 0 || s.stopped === 'disk' ? 1 : 0;
} finally {
  await pool.end();
}
