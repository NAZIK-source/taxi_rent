// Перенос фото из Telegram на локальный диск. По умолчанию — ТОЛЬКО ПОДСЧЁТ (dry-run): ничего не пишет, в Telegram не ходит.
//   node dist/scripts/photo-migrate.js                         # dry-run
//   node dist/scripts/photo-migrate.js --apply --limit 5       # реально перенести первые 5
//   node dist/scripts/photo-migrate.js --apply                 # перенести всё; можно запускать повторно
//   node dist/scripts/photo-migrate.js --verify                # проверить целостность перенесённых файлов (только чтение)
//   node dist/scripts/photo-migrate.js --verify --apply        # и заново перенести повреждённые/пропавшие
// Параметры: см. src/services/photoMigrateArgs.ts (неизвестные параметры и значения вроде --limit 0 отклоняются).
// Нужны: PHOTO_STORAGE_DIR, DATABASE_URL, BOT_TOKEN (для --apply). Токен и file_id в вывод не попадают.
// Одновременно работает один перенос (advisory-блокировка в БД): второй запуск сразу завершается с кодом 3.
import { parseMigrateArgs, UsageError, USAGE } from '../src/services/photoMigrateArgs.js';

let args;
try { args = parseMigrateArgs(process.argv.slice(2)); }
catch (e) {
  if (!(e instanceof UsageError)) throw e;
  console.error(`Ошибка: ${e.message}\n${USAGE}`);
  process.exit(2);
}
if (args.help) { console.log(USAGE); process.exit(0); }

const { config } = await import('../src/config.js');
const { pool } = await import('../src/db.js');
const { mirrorPending, telegramFetcher } = await import('../src/services/photoMirror.js');
const { photoStorage } = await import('../src/services/photoStorage.js');

try {
  const storage = photoStorage();
  console.log(`режим: ${args.apply ? 'APPLY (запись)' : 'dry-run (только подсчёт)'}${args.verify ? ' + проверка целостности' : ''}; хранилище: ${storage ? 'настроено' : 'НЕ настроено (PHOTO_STORAGE_DIR)'}`);
  if ((args.apply || args.verify) && !storage) throw new Error('PHOTO_STORAGE_DIR не задан или некорректен');
  if (args.apply && !config.botToken) throw new Error('BOT_TOKEN не задан: без него файлы из Telegram не скачать');
  const s = await mirrorPending({
    apply: args.apply, verify: args.verify, limit: args.limit, listingId: args.listingId, maxAttempts: args.maxAttempts, delayMs: args.delayMs,
    fetchFile: args.apply ? telegramFetcher(config.botToken) : undefined, storage, log: (l) => console.log(l),
  });
  console.log(JSON.stringify(s, null, 2));
  if (s.stopped === 'locked') { console.error('Уже выполняется другой перенос (блокировка в БД). Дождитесь его завершения.'); process.exitCode = 3; }
  else {
    if (!args.apply) console.log('Dry-run: ничего не изменено. Для переноса добавьте --apply (рекомендуется начать с --limit 5).');
    process.exitCode = s.failed > 0 || s.stopped === 'disk' || s.stopped === 'no-storage' ? 1 : 0;
  }
} finally {
  await pool.end();
}
