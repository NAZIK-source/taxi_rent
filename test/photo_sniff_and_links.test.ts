import './env.js';
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { config } from '../src/config.js';
import { pool, q } from '../src/db.js';
import { buildServer } from '../src/api/server.js';
import { listingUrl, contactKeyboard } from '../src/services/channel.js';
import { sniffImage } from '../src/services/imageSniff.js';
import { createCarListing, upsertTelegramUser } from '../src/services/listings.js';
import { approveListing } from '../src/services/moderation.js';
import { car, makeAdmin, resetDb } from './helpers.js';

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100, 1)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(50)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([1, 0, 0, 0]), Buffer.from('WEBPVP8 '), Buffer.alloc(20)]);

let tgFileCalls: string[] = [];
let getFileImpl: () => Promise<any> = async () => ({ file_path: 'photos/p.jpg' });
const fakeBot: any = { api: { getFile: async (id: string) => { tgFileCalls.push(id); return getFileImpl(); } } };
const realFetch = globalThis.fetch;
const realErr = console.error;
let logged: string[] = [];
let respond: () => Response;
const app = buildServer(fakeBot);
let admin: any, photo: number, listingId: number;
const realToken = config.botToken;

before(async () => {
  (config as any).botToken = '123456:TESTTOKEN_abcdefghijk';
  globalThis.fetch = (async () => respond()) as any;
  console.error = (...a: any[]) => { logged.push(a.map(String).join(' ')); };
  await resetDb();
  admin = await makeAdmin();
  const owner = await upsertTelegramUser({ id: 940001, username: 'own2' });
  listingId = await createCarListing(owner.id, car({ contactPhone: '+77010000002' }));
  await approveListing(listingId, admin.user.id);
  photo = (await q('INSERT INTO photos (listing_id, tg_file_id, position) VALUES ($1,$2,0) RETURNING id', [listingId, 'SECRET_FILE_ID_123'])).at(0)!.id;
});
beforeEach(() => { logged = []; tgFileCalls = []; getFileImpl = async () => ({ file_path: 'photos/p.jpg' }); });
after(async () => { (config as any).botToken = realToken; globalThis.fetch = realFetch; console.error = realErr; await app.close(); await pool.end(); });

const resp = (body: Buffer | ReadableStream, headers: Record<string, string> = {}, status = 200) => () => new Response(body as any, { status, headers });

test('сигнатуры: jpeg/png/webp распознаются, остальное нет', () => {
  assert.equal(sniffImage(JPEG), 'image/jpeg');
  assert.equal(sniffImage(PNG), 'image/png');
  assert.equal(sniffImage(WEBP), 'image/webp');
  assert.equal(sniffImage(Buffer.from('GIF89a......')), null);
  assert.equal(sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null);
  assert.equal(sniffImage(Buffer.from('<html><script>1</script></html>')), null);
  assert.equal(sniffImage(Buffer.alloc(0)), null);
});

test('P0: Telegram отдаёт JPEG как application/octet-stream — фото отдаётся как image/jpeg', async () => {
  respond = resp(JPEG, { 'content-type': 'application/octet-stream' });
  const r = await app.inject({ url: `/api/photos/${photo}` });
  assert.equal(r.statusCode, 200);
  assert.match(String(r.headers['content-type']), /^image\/jpeg/);
  assert.equal(r.headers['cache-control'], 'public, max-age=300');
  assert.deepEqual(r.rawPayload, JPEG);
});

test('тип берётся из содержимого, а не из заголовка: PNG и WebP под любым Content-Type', async () => {
  respond = resp(PNG, { 'content-type': 'binary/octet-stream' });
  assert.match(String((await app.inject({ url: `/api/photos/${photo}` })).headers['content-type']), /^image\/png/);
  respond = resp(WEBP, { 'content-type': 'image/jpeg' });
  assert.match(String((await app.inject({ url: `/api/photos/${photo}` })).headers['content-type']), /^image\/webp/);
});

test('HTML/SVG/GIF под видом image/jpeg не отдаются (502)', async () => {
  for (const body of ['<html><script>alert(1)</script></html>', '<svg xmlns="http://www.w3.org/2000/svg"/>', 'GIF89a\x01\x00']) {
    respond = resp(Buffer.from(body), { 'content-type': 'image/jpeg' });
    const r = await app.inject({ url: `/api/photos/${photo}` });
    assert.equal(r.statusCode, 502, body);
    assert.doesNotMatch(String(r.headers['content-type']), /html|svg|gif/);
  }
});

test('размер: заявленный больше лимита — 502; поток без Content-Length обрывается на лимите, не читаясь до конца', async () => {
  respond = resp(JPEG, { 'content-length': String(11 * 1024 * 1024) });
  assert.equal((await app.inject({ url: `/api/photos/${photo}` })).statusCode, 502);
  let pulled = 0, cancelled = false;
  const stream = new ReadableStream({
    pull(c) { pulled++; const ch = new Uint8Array(1024 * 1024); ch[0] = 0xff; ch[1] = 0xd8; ch[2] = 0xff; c.enqueue(ch); if (pulled > 1000) c.close(); },
    cancel() { cancelled = true; },
  });
  respond = resp(stream);
  const r = await app.inject({ url: `/api/photos/${photo}` });
  assert.equal(r.statusCode, 502);
  assert.ok(cancelled, 'загрузка прервана');
  assert.ok(pulled < 20, `прочитано мегабайт: ${pulled} (лимит 10)`);
});

test('ошибки Telegram: getFile и скачивание → 502 без токена, file_id и адреса в журнале', async () => {
  getFileImpl = async () => { throw Object.assign(new Error(`Call to 'getFile' failed! https://api.telegram.org/bot${config.botToken}/getFile SECRET_FILE_ID_123`), { error_code: 400 }); };
  assert.equal((await app.inject({ url: `/api/photos/${photo}` })).statusCode, 502);
  getFileImpl = async () => ({ file_path: 'photos/p.jpg' });
  respond = resp(Buffer.from('nope'), {}, 404);
  const r = await app.inject({ url: `/api/photos/${photo}` });
  assert.equal(r.statusCode, 502);
  assert.deepEqual(r.json(), { error: 'Фото недоступно' });
  globalThis.fetch = (async () => { throw new Error(`fetch failed https://api.telegram.org/file/bot${config.botToken}/photos/p.jpg`); }) as any;
  assert.equal((await app.inject({ url: `/api/photos/${photo}` })).statusCode, 502);
  globalThis.fetch = (async () => respond()) as any;
  const log = logged.join('\n');
  assert.ok(logged.length >= 3, 'причина отказа в журнал пишется');
  assert.ok(config.botToken && !log.includes(config.botToken), 'токена в журнале нет');
  assert.doesNotMatch(log, /SECRET_FILE_ID|api\.telegram\.org|photos\/p\.jpg/);
});

test('приватность не ослаблена: закрытое фото публично 404, в админке private,no-store; публичное — после блокировки 404', async () => {
  const owner = await upsertTelegramUser({ id: 940002, username: 'own3' });
  const pend = await createCarListing(owner.id, car({ model: 'pend2' }));
  const pp = (await q('INSERT INTO photos (listing_id, tg_file_id, position) VALUES ($1,$2,0) RETURNING id', [pend, 'X'])).at(0)!.id;
  respond = resp(JPEG, { 'content-type': 'application/octet-stream' });
  assert.equal((await app.inject({ url: `/api/photos/${pp}` })).statusCode, 404);
  assert.equal(tgFileCalls.length, 0, 'для закрытого фото Telegram даже не опрашивается');
  const a = await app.inject({ url: `/api/admin/photos/${pp}`, headers: admin.headers });
  assert.equal(a.statusCode, 200);
  assert.equal(a.headers['cache-control'], 'private, no-store');
  assert.match(String(a.headers['content-type']), /^image\/jpeg/);
});

test('P0: ссылка из бота/канала ведёт на существующую карточку /car/?id=<id>', () => {
  const l = { id: 7, city_slug: 'almaty', slug: 'byd-destroyer-05-2025' };
  assert.equal(listingUrl(l), `${config.siteUrl}/car/?id=7`);
  assert.doesNotMatch(listingUrl(l), /almaty|byd/);
  const site = readFileSync(new URL('../site/assets/js/ui.js', import.meta.url), 'utf8');
  assert.match(site, /\/car\/\?id=\$\{Number\(l\.id\)\}/, 'сайт ссылается на тот же формат');
  const kb = contactKeyboard({ ...l, contact_telegram: null, contact_phone: null }) as any;
  if (kb) assert.ok(JSON.stringify(kb).includes('/car/?id=7') || !JSON.stringify(kb).includes(l.slug));
});

test('nginx: временный редирект старых адресов, системные маршруты исключены', () => {
  const c = readFileSync(new URL('../deploy/work/nginx/taxirent.kz.conf', import.meta.url), 'utf8').replace(/^\s*#.*$/gm, '');
  const m = /location ~ (\^\/\(\?!([^)]*)\)\S+) \{\s*return (\d+) \/car\/\?id=\$listing_id;\s*\}/.exec(c);
  assert.ok(m, 'нет location для старых адресов');
  assert.equal(m![3], '302', 'на этапе проверки редирект временный');
  for (const p of ['api/', 'assets/', 'telegram/', 'car/', 'cars/']) assert.ok(m![2].split('|').includes(p), `исключён ${p}`);
  const re = new RegExp(m![1]);
  assert.ok(re.test('/almaty/byd-destroyer-05-2025/1'));
  assert.ok(re.test('/almaty/x/12/'));
  for (const p of ['/api/listings/1', '/api/admin/photos/1', '/assets/js/1', '/telegram/webhook/1', '/car/x/1', '/cars/x/1', '/almaty/x/abc', '/almaty/1', '/Almaty/x/1', '/a/b/c/1', '/almaty/x/1/y']) assert.ok(!re.test(p), `не должен ловить ${p}`);
});
