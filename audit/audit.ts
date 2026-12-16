// Аудит-прогон: бот + канал + API на заглушке Telegram (сеть не нужна). Запуск: npx tsx audit/audit.ts
process.env.NODE_ENV = 'test'; // config.ts разрешает только БД *_test / *_audit
process.env.DATABASE_URL = process.env.AUDIT_DB ?? 'postgres://renthub:renthub@localhost:5432/renthub_audit';
process.env.BOT_TOKEN = '123456:FAKE_TOKEN_FOR_AUDIT';
process.env.CHANNEL_ID = '@taxirent_audit';
process.env.SITE_URL = 'https://taxirent.audit';

const { createBot } = await import('../src/bot/bot.js');
const { buildServer } = await import('../src/api/server.js');
const { q, pool } = await import('../src/db.js');
const { migrate } = await import('../src/migrate.js');
const L = await import('../src/services/listings.js');
const { approveListing } = await import('../src/services/moderation.js');
const { bootstrapAdmins } = await import('../src/services/adminAuth.js');
const { processChannelJobs } = await import('../src/services/channelQueue.js');
const { default: pg } = await import('pg');
{ const a = new pg.Client({ connectionString: process.env.DATABASE_URL!.replace(/\/[^/]*$/, '/postgres') }); await a.connect(); const n = process.env.DATABASE_URL!.split('/').pop()!; if (!(await a.query('SELECT 1 FROM pg_database WHERE datname=$1', [n])).rowCount) await a.query(`CREATE DATABASE "${n}"`); await a.end(); }
const { syncChannel, listingCaption } = await import('../src/services/channel.js');

await migrate();
await q('TRUNCATE users, listings, audit_log, visits, bot_state, processed_updates, channel_jobs RESTART IDENTITY CASCADE');
await L.upsertTelegramUser({ id: 777, username: 'adm' });
await bootstrapAdmins([777]);
const ADM = (await q('SELECT id FROM users WHERE role=\'admin\''))[0].id;

type Call = { method: string; payload: any };
const calls: Call[] = [];
let mid = 5000;
let failChannel = false;
const bot = createBot(process.env.BOT_TOKEN!);
(bot as any).botInfo = { id: 1, is_bot: true, first_name: 'T', username: 'taxirent_audit_bot', can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false };
bot.api.config.use(async (_prev, method, payload: any) => {
  calls.push({ method, payload });
  if (failChannel && payload?.chat_id === '@taxirent_audit') return { ok: false, error_code: 502, description: 'Bad Gateway: simulated temporary failure' } as any;
  if (method.startsWith('send')) return { ok: true, result: { message_id: ++mid, chat: { id: typeof payload.chat_id === 'string' ? -100123 : payload.chat_id, type: 'private' }, date: 0 } } as any;
  if (method === 'getFile') return { ok: true, result: { file_id: 'x', file_path: 'photos/x.jpg' } } as any;
  return { ok: true, result: true } as any;
});

const results: string[] = [];
const check = (name: string, good: boolean, detail = '') => {
  results.push(`${good ? '[OK]   ' : '[BUG]  '}${name}${detail ? ' — ' + detail : ''}`);
};
const info = (s: string) => results.push(`[INFO] ${s}`);

// ---- генераторы апдейтов ----
let uid = 1, msgId = 1000;
const from = (id: number) => ({ id, is_bot: false, first_name: 'U' + id, username: 'user' + id });
const chat = (id: number) => ({ id, type: 'private' as const, first_name: 'U' });
const text = (id: number, t: string, extra: any = {}) => ({ update_id: uid++, message: { message_id: msgId++, date: 0, chat: chat(id), from: from(id), text: t, ...extra } });
const cmd = (id: number, c: string) => text(id, c, { entities: [{ type: 'bot_command', offset: 0, length: c.length }] });
const cb = (id: number, data: string) => ({ update_id: uid++, callback_query: { id: String(uid), from: from(id), chat_instance: 'c', data, message: { message_id: 1, date: 0, chat: chat(id), text: 'x' } } });
const send = (u: any) => bot.handleUpdate(u);
const callsTo = (chatId: any, method?: string) => calls.filter((c) => c.payload?.chat_id === chatId && (!method || c.method === method));

async function dialog(id: number, opts: { photo?: boolean } = { photo: true }) {
  await send(cmd(id, '/start'));
  await send({ update_id: uid++, message: { message_id: msgId++, date: 0, chat: chat(id), from: from(id), contact: { phone_number: '7700' + String(id).padStart(7, '0'), first_name: 'U', user_id: id } } });
  await send(text(id, '➕ Добавить авто'));
  for (const t of ['тойота', 'camry', '2021']) await send(text(id, t));
  await send(cb(id, 'city:almaty'));
  await send(text(id, '15000')); await send(text(id, '90000')); await send(text(id, '50000'));
  await send(cb(id, 'opt:app:yandex_go')); await send(cb(id, 'opt:nodp')); await send(cb(id, 'opt:done'));
  await send(cb(id, 'gear:auto')); await send(cb(id, 'fuel:gas'));
  await send(text(id, '-'));
  if (opts.photo) await send({ update_id: uid++, message: { message_id: msgId++, date: 0, chat: chat(id), from: from(id), photo: [{ file_id: 'PHOTO_' + id, file_unique_id: 'u' + id, width: 10, height: 10 }] } });
  await send(text(id, '✅ Готово'));
}
const countListings = async (tg: number) => (await q<{ n: number }>(`SELECT count(*)::int n FROM listings l JOIN telegram_accounts t ON t.user_id=l.owner_id WHERE t.tg_id=$1`, [tg]))[0].n;

// ============ 1. Диалог бота ============
await dialog(1001);
const preview = calls.filter((c) => c.method === 'sendPhoto' && c.payload.chat_id === 1001).at(-1);
check('Бот: диалог доходит до предпросмотра с фото и кнопками', !!preview && JSON.stringify(preview.payload.reply_markup).includes('pub:ok'));
await send(cb(1001, 'pub:ok'));
check('Бот: после подтверждения создано ровно 1 объявление', (await countListings(1001)) === 1);
const lst = (await q('SELECT id, status, slug FROM listings'))[0];
check('Бот: новое объявление в статусе pending', lst?.status === 'pending');
check('Бот: админу ушла карточка с кнопками модерации', callsTo(777).some((c) => JSON.stringify(c.payload.reply_markup ?? '').includes(`mod_ok:${lst.id}`)));
check('Бот: нет пустого текста без объектов (slug с транслитом)', lst?.slug === 'toyota-camry-2021', `slug=${lst?.slug}`);

// ============ 2. Доступ ============
const before = calls.length;
await send(cb(1002, `mod_ok:${lst.id}`));
check('Бот: обычный пользователь не может одобрить объявление', (await q('SELECT status FROM listings WHERE id=$1', [lst.id]))[0].status === 'pending');
await send(text(1002, '/start'));
await send(cb(1002, `price:${lst.id}`)); await send(text(1002, '1'));
await send(cb(1002, `del_ok:${lst.id}`));
await send(cb(1002, `st:${lst.id}:paused`));
const row = (await q('SELECT status, price_day FROM listings WHERE id=$1', [lst.id]))[0];
check('Бот: чужой пользователь не может менять цену/статус/удалять', row.status === 'pending' && row.price_day === 15000, JSON.stringify(row));
void before;

// ============ 3. Фото не должно отдаваться для неопубликованных ============
const app = buildServer(bot);
const photoId = (await q('SELECT id FROM photos LIMIT 1'))[0].id;
const origFetch = globalThis.fetch;
globalThis.fetch = (async (u: any, ...r: any[]) => String(u).startsWith('https://api.telegram.org/file/') ? new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/jpeg' } }) : origFetch(u, ...r)) as any;
const ph = await app.inject({ url: `/api/photos/${photoId}` });
globalThis.fetch = origFetch;
check('API: фото неопубликованного (pending) объявления недоступно без авторизации', ph.statusCode === 404, `HTTP ${ph.statusCode}`);

// ============ 4. Одобрение → канал ============
await send(cb(777, `mod_ok:${lst.id}`));
await processChannelJobs(bot.api);
const post = (await q('SELECT * FROM channel_posts WHERE listing_id=$1', [lst.id]))[0];
check('Канал: после одобрения есть запись о посте (message_id сохранён)', !!post);
const chanSend = callsTo('@taxirent_audit', 'sendPhoto')[0];
check('Канал: пост ушёл с фото и подписью', !!chanSend && String(chanSend.payload.caption).includes('Тойота Camry, 2021'));
const urls: string[] = (chanSend?.payload.reply_markup?.inline_keyboard ?? []).flat().map((b: any) => b.url).filter(Boolean);
info(`URL кнопок под постом: ${urls.join(' | ')}`);
check('Канал: все URL-кнопки https и не localhost (иначе Telegram отклонит пост)', urls.length > 0 && urls.every((u) => u.startsWith('https://') && !u.includes('localhost')), urls.find((u) => u.includes('localhost')) ?? '');
check('Бот: владелец получил уведомление об одобрении', callsTo(1001, 'sendMessage').some((c) => String(c.payload.text).includes('одобрено')));

// ============ 5. Синхронизация правок ============
await send(cb(1001, `price:${lst.id}`)); await send(text(1001, '20000'));
await processChannelJobs(bot.api);
check('Канал: смена цены редактирует подпись поста', callsTo(post?.chat_id, 'editMessageCaption').some((c) => String(c.payload.caption).includes('20 000')));
await send(cb(1001, `st:${lst.id}:rented`));
await processChannelJobs(bot.api);
check('Канал: статус «занята» отражается в посте', callsTo(post?.chat_id, 'editMessageCaption').some((c) => String(c.payload.caption).includes('Занята')));
await send(cb(1001, `del_ok:${lst.id}`));
await processChannelJobs(bot.api);
check('Канал: удаление объявления удаляет пост и запись', callsTo(post?.chat_id, 'deleteMessage').length === 1 && !(await q('SELECT 1 FROM channel_posts WHERE listing_id=$1', [lst.id]))[0]);

// ============ 6. Гонки ============
const dupCounts: number[] = [];
for (let i = 0; i < 10; i++) {
  const tg = 2000 + i;
  await dialog(tg);
  await Promise.all([send(cb(tg, 'pub:ok')), send(cb(tg, 'pub:ok'))]);
  dupCounts.push(await countListings(tg));
}
check('Бот: двойное нажатие «Отправить» создаёт одно объявление (10 попыток)', dupCounts.every((n) => n === 1), `объявлений по попыткам: ${dupCounts.join(',')}`);

const o = await L.upsertTelegramUser({ id: 1004, username: 'u4', name: 'U4' });
const raceId = await L.createCarListing(o.id, { make: 'kia', model: 'k5', year: 2022, priceDay: 20000 });
await approveListing(raceId, ADM); await q('DELETE FROM channel_jobs');
const sendsBefore = calls.filter((c) => c.method === 'sendMessage' && c.payload.chat_id === '@taxirent_audit').length;
await Promise.all([syncChannel(bot.api, raceId), syncChannel(bot.api, raceId)]);
const sendsAfter = calls.filter((c) => c.method === 'sendMessage' && c.payload.chat_id === '@taxirent_audit').length;
check('Канал: параллельная синхронизация не дублирует пост', sendsAfter - sendsBefore === 1, `отправок в канал: ${sendsAfter - sendsBefore}`);

// ============ 7. Отказоустойчивость канала ============
failChannel = true;
const o5 = await L.upsertTelegramUser({ id: 1005, username: 'u5', name: 'U5' });
const failId = await L.createCarListing(o5.id, { make: 'lada', model: 'vesta', year: 2020, priceDay: 10000 });
await approveListing(failId, ADM, bot.api);
await processChannelJobs(bot.api); // сбой Telegram
failChannel = false;
await q('UPDATE channel_jobs SET next_attempt_at=now()'); await processChannelJobs(bot.api); // повтор по очереди
const failed = (await q('SELECT status FROM listings WHERE id=$1', [failId]))[0].status;
const hasPost = !!(await q('SELECT 1 FROM channel_posts WHERE listing_id=$1', [failId]))[0];
info(`Сбой канала при одобрении: объявление ${failed}, поста в канале нет=${!hasPost}`);
check('Канал: есть автоповтор публикации после сбоя Telegram', hasPost, 'пост не появился после повтора');

// ============ 8. Блокировка пользователей ============
await q(`UPDATE users SET is_blocked=true WHERE id=(SELECT user_id FROM telegram_accounts WHERE tg_id=1001)`);
const callsBefore = calls.length;
await send(cmd(1001, '/add'));
const reply = calls.slice(callsBefore).find((c) => c.method === 'sendMessage' && c.payload.chat_id === 1001);
check('Бот: заблокированный пользователь (с телефоном) не может добавлять объявления', !!reply && !String(reply.payload.text).includes('Марка'), `ответ бота: ${reply?.payload.text}`);
await send(text(1001, 'Lada'));
await send(cmd(1001, '/cancel'));

// ============ 9. UX ============
const c0 = calls.length;
await send(text(1001, 'привет, как найти машину?'));
check('Бот: на произвольный текст вне диалога есть ответ/подсказка', calls.length > c0);

// ============ 10. Подпись поста ≤ 1024 ============
const base = { id: 999999, make: 'Mercedes-Benz', model: 'Sprinter Long', year: 2024, city: 'Шымкент', price_day: 10000000, price_week: 70000000, price_month: 300000000, deposit: 99999999, no_downpayment: true, buyout: true, taxi_apps: ['yandex_go', 'indrive', 'other'], gearbox: 'auto', fuel: 'hybrid', mileage_limit_km: 500, delivery: true, status: 'active', contact_phone: '+77001112233' };
const viaBot = listingCaption({ ...base, fleet_terms: 'x'.repeat(500) }).length;
const viaApi = listingCaption({ ...base, fleet_terms: 'x'.repeat(1500) }).length;
check('Канал: подпись ≤ 1024 при условиях из бота (до 500 симв.)', viaBot <= 1024, `худший случай: ${viaBot}`);
check('Канал: подпись ≤ 1024 при условиях, допустимых сервисом (до 1500 симв.)', viaApi <= 1024, `худший случай: ${viaApi}; сервис разрешает 1500, Telegram режет подпись фото на 1024`);

// ============ 11. API ============
const adminHits: number[] = [];
for (let i = 0; i < 60; i++) adminHits.push((await app.inject({ url: '/api/admin/pending', headers: { authorization: 'Bearer wrong' + i } })).statusCode);
check('API: перебор админ-токена ограничен (rate limit, 429)', adminHits.includes(429), `коды: 401×${adminHits.filter((x) => x === 401).length}, 429×${adminHits.filter((x) => x === 429).length}`);
const vis: number[] = [];
for (let i = 0; i < 100; i++) vis.push((await app.inject({ method: 'POST', url: '/api/visits', payload: { utm_source: 'spam' } })).statusCode);
check('API: массовая запись визитов ограничена', vis.includes(429), `201×${vis.filter((x) => x === 201).length}`);
const h = (await app.inject({ url: '/api/health' })).headers;
const missing = ['x-content-type-options', 'strict-transport-security', 'x-frame-options', 'content-security-policy'].filter((k) => !h[k]);
check('API: заданы базовые security-заголовки', missing.length === 0, `нет: ${missing.join(', ')}`);
const cors = (await app.inject({ url: '/api/admin/stats', headers: { origin: 'https://evil.example', authorization: 'Bearer x' } })).headers['access-control-allow-origin'];
check('API: CORS не разрешает произвольные источники', cors !== 'https://evil.example', `allow-origin: ${cors}`);

const pubId = raceId;
const v0 = (await app.inject({ url: `/api/listings/${pubId}` })).json().views;
for (let i = 0; i < 20; i++) await app.inject({ url: `/api/listings/${pubId}` });
const v1 = (await app.inject({ url: `/api/listings/${pubId}` })).json().views;
check('API: просмотры не накручиваются повторными запросами с одного клиента', v1 - v0 < 20, `+${v1 - v0} за 21 запрос`);

const inj = await app.inject({ url: `/api/listings?city=${encodeURIComponent("' OR 1=1 --")}&make=${encodeURIComponent("x'; DROP TABLE listings;--")}` });
check('API: SQL-инъекции через фильтры не проходят', inj.statusCode === 200 && inj.json().total === 0 && !!(await q(`SELECT to_regclass('listings') r`))[0].r);
const all = (await app.inject({ url: '/api/listings?limit=50' })).json();
const wild = (await app.inject({ url: '/api/listings?model=%25&limit=50' })).json();
const wild2 = (await app.inject({ url: '/api/listings?model=_&limit=50' })).json();
check('API: спецсимволы LIKE в model экранируются (% и _), проверка не пустая', all.total > 0 && wild.total === 0 && wild2.total === 0, `опубликовано ${all.total}; model=% → ${wild.total}; model=_ → ${wild2.total}`);

// ============ 12. Конфигурация (статический разбор) ============
const fs = await import('node:fs');
const src = (p: string) => fs.readFileSync(p, 'utf8');
check('Конфиг: у пула БД есть обработчик ошибок (иначе падение процесса)', /pool\.on\(\s*['"]error/.test(src('src/db.ts')));
check('Конфиг: корректное завершение по SIGTERM/SIGINT', /SIGTERM/.test(src('src/index.ts')));
check('Миграции: защита от параллельного запуска (advisory lock)', /advisory/.test(src('src/migrate.ts')));
check('Админ-доступ: токены на каждого админа, в БД только хэш', /token_hash/.test(src('src/services/adminAuth.ts')) && !/adminToken/.test(src('src/config.ts')));
check('Тесты: защита от запуска на боевой БД', /_test|NODE_ENV/.test(src('test/env.ts')));
check('Docker: порт Postgres не открыт наружу (127.0.0.1)', /127\.0\.0\.1:5432/.test(src('docker-compose.yml')));
check('Секреты: .env в .gitignore', /^\.env$/m.test(src('.gitignore')));
check('Production: есть Dockerfile', fs.existsSync('Dockerfile'));
check('Бот: режим webhook для production (сейчас только long polling)', /webhook/i.test(src('src/index.ts')));

console.log(results.join('\n'));
console.log(`\nИтого: OK=${results.filter((r) => r.startsWith('[OK]')).length}, BUG=${results.filter((r) => r.startsWith('[BUG]')).length}`);
await pool.end();
process.exit(0);
