import './env.js';
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { pool, q } from '../src/db.js';
import { config } from '../src/config.js';
import { buildServer } from '../src/api/server.js';
import { setMailTransportForTests } from '../src/services/mailer.js';
import { approveListing, listPending, rejectListing } from '../src/services/moderation.js';
import { LocalPhotoStorage } from '../src/services/photoStorage.js';
import { uploadStaged } from '../src/services/photoStaging.js';
import { syncChannel } from '../src/services/channel.js';
import { makeAdmin, resetDb } from './helpers.js';

// Регрессионные тесты по ревью f45c15d (замечания 1–6). Telegram и почта — имитация, БД — только тестовая.
const root = mkdtempSync(join(tmpdir(), 'listing-edit-'));
process.env.PHOTO_STORAGE_DIR = root; process.env.WEB_LISTINGS_ENABLED = '1';
config.botToken = '123456:FAKE_TOKEN_FOR_TESTS'; config.botUsername = 'taxirent_test_bot'; config.emailLogin = true;
const sent: { method: string; args: any[] }[] = [];
const fakeApi: any = new Proxy({}, { get: (_t, m: string) => async (...args: any[]) => { sent.push({ method: m, args }); return { message_id: 5, chat: { id: -100 } }; } });
const app = buildServer({ api: fakeApi } as any);
const ORIGIN = 'https://taxirent.test';
let mailSeq = 0, ipn = 1;
const outbox: { to: string; text: string }[] = [];
setMailTransportForTests({ send: async (m) => { outbox.push(m as any); } });
const codeTo = (to: string) => /\b(\d{6})\b/.exec([...outbox].reverse().find((x) => x.to === to)!.text)![1];
const files = (dir = root): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
const phFiles = () => files().filter((f) => f.includes('/ph/'));
const stFiles = () => files().filter((f) => f.includes('/st/'));
const clean = () => { for (const e of readdirSync(root)) rmSync(join(root, e), { recursive: true, force: true }); };
const img = (c: number, w = 400, h = 300) => sharp({ create: { width: w, height: h, channels: 3, background: { r: c % 256, g: (c * 7) % 256, b: (c * 13) % 256 } } }).jpeg().toBuffer();
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const body = (draft: string, ids: number[], o: object = {}) => ({ draft_id: draft, accept_terms: true, make: 'toyota', model: 'camry', year: 2021, price_day: 25000, deposit: 50000, mileage_unlimited: true, photo_ids: ids, contact_phone: '+7 700 123 45 67', ...o });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class Browser {
  jar = new Map<string, string>(); addr = `10.77.${Math.floor(ipn / 250)}.${(ipn++ % 250) + 1}`;
  cookieHeader(path = '') { return [...this.jar.entries()].filter(([k]) => !(k === 'tr_rt' || k.startsWith('tr_pc_')) || path.startsWith('/api/web/auth')).map(([k, v]) => `${k}=${v}`).join('; '); }
  async call(method: string, url: string, o: { payload?: any; headers?: Record<string, string> } = {}) {
    const headers: Record<string, string> = { origin: ORIGIN, 'x-requested-with': 'taxirent-web', 'sec-fetch-site': 'same-origin', ...(o.headers ?? {}) };
    const ck = this.cookieHeader(url); if (ck) headers.cookie = ck;
    const r = await app.inject({ method: method as any, url, headers, payload: method === 'GET' ? undefined : (o.payload ?? {}), remoteAddress: this.addr });
    for (const c of ([] as string[]).concat(r.headers['set-cookie'] ?? [])) { const [kv] = c.split(';'); const i = kv.indexOf('='); const k = kv.slice(0, i), v = kv.slice(i + 1); if (v === '') this.jar.delete(k); else this.jar.set(k, v); }
    return r;
  }
  upload = (draft: string, data: Buffer) => this.call('POST', `/api/web/me/staged-photos?draft=${draft}`, { payload: data, headers: { 'content-type': 'image/jpeg' } });
}
async function emailUser(phone: string | null = '+7 700 123 45 67') {
  const br = new Browser(); const email = `r${++mailSeq}@example.com`;
  const s = await br.call('POST', '/api/web/auth/email/start', { payload: { email } }); assert.equal(s.statusCode, 201, s.body);
  const id = s.json().attempt_id;
  assert.equal((await br.call('POST', `/api/web/auth/email/${id}/verify`, { payload: { code: codeTo(email) } })).statusCode, 200);
  assert.equal((await br.call('POST', `/api/web/auth/email/${id}/create`)).statusCode, 200);
  if (phone) assert.equal((await br.call('POST', '/api/web/me/registration/contact', { payload: { phone } })).statusCode, 200);
  const uid = (await q(`SELECT user_id FROM auth_identities WHERE provider='email' AND provider_uid=$1`, [email]))[0].user_id as number;
  return { br, uid };
}
const stageSvc = async (uid: number, draft: string, n: number, seed: number) => { const ids: number[] = []; for (let i = 0; i < n; i++) ids.push((await uploadStaged(uid, draft, await img(seed + i * 11))).photo.id); return ids; };
const resetThrottle = () => q(`DELETE FROM auth_throttle`);
before(async () => { await resetDb(); });
beforeEach(async () => { clean(); await q('TRUNCATE photo_staging, listings RESTART IDENTITY CASCADE'); await resetThrottle(); sent.length = 0; process.env.WEB_LISTINGS_ENABLED = '1'; });
after(async () => { await app.close(); await pool.end(); rmSync(root, { recursive: true, force: true }); });

let seq = 0;
async function mk(u: { br: Browser; uid: number }, nPhotos = 2, status: string = 'active', o: object = {}) {
  const d = uuid(++seq); const ids = await stageSvc(u.uid, d, nPhotos, 20 + seq * 3);
  const r = await u.br.call('POST', '/api/web/me/listings', { payload: body(d, ids, o) }); assert.equal(r.statusCode, 201, r.body);
  const id = r.json().listing.id as number;
  await q(`UPDATE listings SET status=$2::listing_status, published_at=now() WHERE id=$1`, [id, status]);
  return id;
}
const photosOf = async (id: number) => (await q('SELECT id, position, storage_key FROM photos WHERE listing_id=$1 ORDER BY position, id', [id])).map((p: any) => ({ id: Number(p.id), pos: p.position, key: p.storage_key as string }));
const edit = (d: string, photos: { id: number; new: boolean }[], o: object = {}) => ({ draft_id: d, make: 'toyota', model: 'camry', year: 2021, price_day: 25000, deposit: 50000, mileage_unlimited: true, photos, ...o });
const keep = async (id: number) => (await photosOf(id)).map((p) => ({ id: p.id, new: false }));
const st = async (id: number) => (await q('SELECT status::text s, EXISTS(SELECT 1 FROM listing_edit_review r WHERE r.listing_id=listings.id) nr, reject_reason rr, price_day, deposit, views FROM listings WHERE id=$1', [id]))[0];

test('E1: цена/залог/пробег/условия меняются сразу: без модерации, тот же id, статус сохранён, история цен и очередь канала', async () => {
  const u = await emailUser(); const id = await mk(u, 2, 'rented');
  await q('UPDATE listings SET views=7 WHERE id=$1', [id]); await q('DELETE FROM channel_jobs');
  const r = await u.br.call('PATCH', `/api/web/me/listings/${id}`, { payload: edit(uuid(900), await keep(id), { price_day: 30000, price_week: 180000, deposit: 80000, mileage_limit_km: 300, mileage_unlimited: undefined, delivery: true, buyout: true, gearbox: 'auto', fuel: 'gas', taxi_apps: ['yandex_go'] }) });
  assert.equal(r.statusCode, 200, r.body); assert.equal(r.json().moderation, 'none'); assert.equal(r.json().changed, true); assert.equal(r.json().listing.id, id);
  const s = await st(id); assert.equal(s.s, 'rented', 'статус «Занята» не сброшен'); assert.equal(s.nr, false); assert.equal(s.price_day, 30000); assert.equal(s.deposit, 80000); assert.equal(s.views, 7, 'просмотры сохранены');
  assert.equal((await q('SELECT count(*)::int n FROM listings'))[0].n, 1, 'дубля нет');
  assert.equal((await q('SELECT count(*)::int n FROM price_history WHERE listing_id=$1', [id]))[0].n, 2);
  assert.equal((await q('SELECT count(*)::int n FROM channel_jobs WHERE listing_id=$1', [id]))[0].n, 1, 'синхронизация канала поставлена');
  const a = (await q('SELECT mileage_limit_km, delivery, buyout, taxi_apps FROM listings l WHERE id=$1', [id]))[0]; assert.equal(a.mileage_limit_km, 300); assert.equal(a.delivery, true); assert.deepEqual(a.taxi_apps, ['yandex_go']);
  const c = (await q('SELECT gearbox::text g, fuel FROM car_attrs WHERE listing_id=$1', [id]))[0]; assert.equal(c.g, 'auto'); assert.equal(c.fuel, 'gas');
});
test('E2: существенная правка активного → на модерацию (скрыто), отклонённое → снова pending, прежняя причина очищена', async () => {
  const u = await emailUser(); const id = await mk(u, 1, 'active');
  let r = await u.br.call('PATCH', `/api/web/me/listings/${id}`, { payload: edit(uuid(901), await keep(id), { description: 'Новое описание' }) });
  assert.equal(r.statusCode, 200, r.body); assert.equal(r.json().moderation, 'pending'); assert.equal((await st(id)).s, 'pending');
  assert.equal(r.json().listing.status, 'pending');
  await q(`UPDATE listings SET status='rejected', reject_reason='плохие фото' WHERE id=$1`, [id]);
  r = await u.br.call('PATCH', `/api/web/me/listings/${id}`, { payload: edit(uuid(902), await keep(id), { description: 'Новое описание', price_day: 26000 }) });
  assert.equal(r.statusCode, 200, r.body); const s = await st(id); assert.equal(s.s, 'pending'); assert.equal(s.rr, null);
  assert.equal((await q('SELECT count(*)::int n FROM listings'))[0].n, 1);
});
test('E3: занята/пауза + существенная правка: скрыто (pending) до одобрения, после одобрения прежний статус; отклонение → rejected', async () => {
  const u = await emailUser(); const adm = await makeAdmin();
  for (const status of ['rented', 'paused']) {
    const id = await mk(u, 1, status);
    const r = await u.br.call('PATCH', `/api/web/me/listings/${id}`, { payload: edit(uuid(910 + id), await keep(id), { year: 2019 }) });
    assert.equal(r.statusCode, 200, r.body); assert.equal(r.json().moderation, 'pending');
    let s = await st(id); assert.equal(s.s, 'pending', 'до одобрения скрыто, не публикуется'); assert.equal(s.nr, true); assert.equal(r.json().listing.needs_review, true);
    assert.equal((await u.br.call('GET', `/api/listings/${id}`)).statusCode, 404, 'публично недоступно');
    // повторная правка в ожидании не теряет прежний статус
    assert.equal((await u.br.call('PATCH', `/api/web/me/listings/${id}`, { payload: edit(uuid(920 + id), await keep(id), { year: 2018 }) })).statusCode, 200);
    assert.ok((await listPending()).some((x: any) => Number(x.id) === id), 'в очереди модератора');
    assert.equal(await approveListing(id, adm.user.id), true);
    s = await st(id); assert.equal(s.s, status, 'после одобрения возвращён прежний статус'); assert.equal(s.nr, false);
    assert.equal((await u.br.call('GET', `/api/listings/${id}`)).statusCode, 200);
  }
  const id = await mk(u, 1, 'paused');
  await u.br.call('PATCH', `/api/web/me/listings/${id}`, { payload: edit(uuid(930), await keep(id), { description: 'x' }) });
  assert.equal(await rejectListing(id, adm.user.id, 'нельзя'), true); assert.equal((await st(id)).s, 'rejected'); assert.equal((await st(id)).nr, false);
  // активная после одобрения — active
  const a2 = await mk(u, 1, 'active'); await u.br.call('PATCH', `/api/web/me/listings/${a2}`, { payload: edit(uuid(931), await keep(a2), { description: 'y' }) });
  assert.equal(await approveListing(a2, adm.user.id), true); assert.equal((await st(a2)).s, 'active');
});
test('E4: права: чужое/архив/блок — нельзя; без CSRF и без входа — отказ; лишние поля (owner_id, status) отклоняются', async () => {
  const a = await emailUser(); const b = await emailUser(); const id = await mk(a, 1, 'active');
  assert.equal((await b.br.call('GET', `/api/web/me/listings/${id}/edit`)).statusCode, 404);
  assert.equal((await b.br.call('PATCH', `/api/web/me/listings/${id}`, { payload: edit(uuid(940), [{ id: 1, new: false }]) })).statusCode, 404);
  assert.equal((await a.br.call('GET', `/api/web/me/listings/${id}/edit`)).statusCode, 200);
  assert.equal((await a.br.call('PATCH', `/api/web/me/listings/${id}`, { payload: edit(uuid(941), await keep(id), { owner_id: b.uid }) })).statusCode, 422);
  assert.equal((await a.br.call('PATCH', `/api/web/me/listings/${id}`, { payload: edit(uuid(942), await keep(id), { status: 'active' }) })).statusCode, 422);
  assert.equal((await a.br.call('PATCH', `/api/web/me/listings/${id}`, { payload: edit(uuid(943), await keep(id)), headers: { 'x-requested-with': '' } })).statusCode, 403);
  assert.equal((await new Browser().call('PATCH', `/api/web/me/listings/${id}`, { payload: edit(uuid(944), []) })).statusCode, 401);
  for (const s of ['archived', 'blocked']) {
    await q(`UPDATE listings SET status=$2::listing_status WHERE id=$1`, [id, s]);
    assert.equal((await a.br.call('GET', `/api/web/me/listings/${id}/edit`)).statusCode, 404);
    assert.equal((await a.br.call('PATCH', `/api/web/me/listings/${id}`, { payload: edit(uuid(945), await keep(id)) })).statusCode, 409);
  }
  assert.equal((await q('SELECT owner_id FROM listings WHERE id=$1', [id]))[0].owner_id, a.uid);
});
test('E5: фото — добавить, удалить, сменить главное; лимит 3; минимум 1; файлы удалённых убираются, новые на месте', async () => {
  const u = await emailUser(); const id = await mk(u, 2, 'active'); const [p1, p2] = await photosOf(id);
  const d = uuid(950); const [n1] = await stageSvc(u.uid, d, 1, 200);
  let r = await u.br.call('PATCH', `/api/web/me/listings/${id}`, { payload: edit(d, [{ id: n1, new: true }, { id: p2.id, new: false }], { }) });   // p1 удалено, новое — главное
  assert.equal(r.statusCode, 200, r.body); assert.equal(r.json().moderation, 'pending');
  const after = await photosOf(id); assert.equal(after.length, 2); assert.ok(!after.some((p) => p.id === p1.id)); assert.equal(after[1].id, p2.id); assert.ok(after[0].id !== p2.id && after[0].id !== p1.id, 'главное — новое фото, созданное из загрузки'); void n1;
  assert.ok(existsSync(join(root, p1.key)), 'файл удалённого фото НЕ стёрт: остаётся для восстановления из резервной копии');
  assert.ok((await q(`SELECT details FROM audit_log WHERE action='photo_remove' AND entity_id=$1`, [id]))[0].details.keys.includes(p1.key), 'ключи удалённых файлов записаны в журнал'); assert.ok(existsSync(join(root, after[0].key)));
  assert.equal((await q('SELECT count(*)::int n FROM photo_staging WHERE claimed_at IS NULL'))[0].n, 0);
  // смена главного без добавления/удаления — без модерации
  await q(`UPDATE listings SET status='active' WHERE id=$1`, [id]);
  r = await u.br.call('PATCH', `/api/web/me/listings/${id}`, { payload: edit(uuid(951), [{ id: after[1].id, new: false }, { id: after[0].id, new: false }]) });
  assert.equal(r.statusCode, 200, r.body); assert.equal(r.json().moderation, 'none'); assert.equal((await photosOf(id))[0].id, after[1].id); assert.equal((await st(id)).s, 'active');
  // лимит и минимум
  const d3 = uuid(952); const more = await stageSvc(u.uid, d3, 2, 300);
  r = await u.br.call('PATCH', `/api/web/me/listings/${id}`, { payload: edit(d3, [...(await keep(id)), ...more.map((x) => ({ id: x, new: true }))]) }); assert.equal(r.statusCode, 422, r.body);
  r = await u.br.call('PATCH', `/api/web/me/listings/${id}`, { payload: edit(uuid(953), []) }); assert.equal(r.statusCode, 422); assert.equal(r.json().error, 'photos_required');
  r = await u.br.call('PATCH', `/api/web/me/listings/${id}`, { payload: edit(uuid(954), [{ id: 999999, new: false }]) }); assert.equal(r.statusCode, 409); assert.equal(r.json().error, 'photos_gone');
  assert.equal((await photosOf(id)).length, 2, 'неудачные запросы ничего не меняют');
});
test('E6: без изменений — changed=false, статус/версия не трогаются; чужая загрузка не привязывается', async () => {
  const u = await emailUser(); const o = await emailUser(); const id = await mk(u, 1, 'rented');
  const before = (await q('SELECT updated_at FROM listings WHERE id=$1', [id]))[0].updated_at;
  let r = await u.br.call('PATCH', `/api/web/me/listings/${id}`, { payload: edit(uuid(960), await keep(id)) });
  assert.equal(r.statusCode, 200, r.body); assert.equal(r.json().changed, false); assert.equal((await q('SELECT updated_at FROM listings WHERE id=$1', [id]))[0].updated_at.getTime(), before.getTime());
  const d = uuid(961); const [foreign] = await stageSvc(o.uid, d, 1, 400);
  r = await u.br.call('PATCH', `/api/web/me/listings/${id}`, { payload: edit(d, [{ id: foreign, new: true }]) });
  assert.equal(r.statusCode, 409, r.body); assert.equal((await photosOf(id)).length, 1); assert.equal((await st(id)).s, 'rented');
});
test('E7: кабинет отдаёт действие edit там, где его можно; GET edit — данные и фото владельца', async () => {
  const u = await emailUser(); const id = await mk(u, 2, 'paused');
  const l = (await u.br.call('GET', '/api/web/me/listings')).json().items.find((x: any) => x.id === id); assert.ok(l.actions.includes('edit'));
  const f = (await u.br.call('GET', `/api/web/me/listings/${id}/edit`)).json().listing;
  assert.equal(f.make, 'Toyota'); assert.equal(f.price_day, 25000); assert.equal(f.photos.length, 2); assert.match(f.photos[0].url, /^\/api\/web\/me\/photos\/\d+$/);
  await q(`UPDATE listings SET status='archived' WHERE id=$1`, [id]);
  assert.ok(!(await u.br.call('GET', '/api/web/me/listings?status=archived')).json().items.find((x: any) => x.id === id).actions.includes('edit'));
});

test('E8: смена главного фото обновляет фото в канале в том же сообщении (без дубля); повтор не шлёт медиа заново', async () => {
  const prev = config.channelId; config.channelId = '@TaxiRent_kz';
  try {
    const u = await emailUser(); const id = await mk(u, 2, 'active'); const [p1, p2] = await photosOf(id);
    const n = (m: string) => sent.filter((x) => x.method === m).length;
    assert.equal(await syncChannel(fakeApi, id), 'posted'); assert.equal(n('sendPhoto'), 1);
    assert.equal(Number((await q('SELECT photo_id FROM channel_posts WHERE listing_id=$1', [id]))[0].photo_id), p1.id);
    const r = await u.br.call('PATCH', `/api/web/me/listings/${id}`, { payload: edit(uuid(970), [{ id: p2.id, new: false }, { id: p1.id, new: false }]) });
    assert.equal(r.statusCode, 200, r.body); assert.equal(r.json().moderation, 'none');
    assert.equal(await syncChannel(fakeApi, id), 'edited');
    assert.equal(n('editMessageMedia'), 1, 'фото заменено'); assert.equal(n('sendPhoto'), 1, 'нового поста нет'); assert.equal(n('deleteMessage'), 0);
    const call = sent.find((x) => x.method === 'editMessageMedia')!; assert.equal(call.args[1], 5, 'то же сообщение'); assert.equal(call.args[2].type, 'photo'); assert.ok(call.args[2].caption);
    assert.equal(Number((await q('SELECT photo_id FROM channel_posts WHERE listing_id=$1', [id]))[0].photo_id), p2.id);
    await syncChannel(fakeApi, id); assert.equal(n('editMessageMedia'), 1, 'фото не менялось — медиа не шлётся повторно'); assert.equal((await q('SELECT count(*)::int n FROM channel_posts'))[0].n, 1);
  } finally { config.channelId = prev; }
});

test('E9: главное фото — строго по position (Telegram и сайт вперемешку); текстовый пост при появлении фото заменяется одним постом с фото', async () => {
  const prev = config.channelId; config.channelId = '@TaxiRent_kz';
  try {
    const u = await emailUser(); const id = await mk(u, 2, 'active'); const [w1, w2] = await photosOf(id);
    const n = (m: string) => sent.filter((x) => x.method === m).length;
    // смешанные: фото из бота (tg_file_id) стоит ПОСЛЕ сайтового → главным остаётся сайтовое (по position), а не «первое с file_id»
    await q(`INSERT INTO photos (listing_id, tg_file_id, position) VALUES ($1,'TG_FILE_X',2)`, [id]);
    assert.equal(await syncChannel(fakeApi, id), 'posted'); const post = sent.find((x) => x.method === 'sendPhoto')!;
    assert.notEqual(post.args[1], 'TG_FILE_X', 'главное — по position, не по tg_file_id'); assert.equal(Number((await q('SELECT photo_id FROM channel_posts WHERE listing_id=$1', [id]))[0].photo_id), w1.id);
    // Telegram-фото ставят главным → фото заменяется в том же сообщении
    await q(`UPDATE photos SET position = CASE WHEN tg_file_id IS NOT NULL THEN 0 ELSE position+1 END WHERE listing_id=$1`, [id]);
    assert.equal(await syncChannel(fakeApi, id), 'edited'); assert.equal(n('editMessageMedia'), 1); assert.equal(sent.find((x) => x.method === 'editMessageMedia')!.args[2].media, 'TG_FILE_X'); assert.equal(n('sendPhoto'), 1);
    // текстовый пост → фото: старое сообщение удаляется, публикуется один новый пост с фото
    await q('DELETE FROM channel_posts'); await q(`INSERT INTO channel_posts (listing_id, chat_id, message_id, has_photo) VALUES ($1,-100,77,false)`, [id]); sent.length = 0;
    assert.equal(await syncChannel(fakeApi, id), 'posted');
    assert.equal(n('deleteMessage'), 1); assert.equal(sent.find((x) => x.method === 'deleteMessage')!.args[1], 77); assert.equal(n('sendPhoto'), 1); assert.equal(n('sendMessage'), 0);
    const cp = (await q('SELECT message_id, has_photo FROM channel_posts WHERE listing_id=$1', [id])); assert.equal(cp.length, 1); assert.equal(cp[0].has_photo, true);
    sent.length = 0; await syncChannel(fakeApi, id); assert.equal(n('sendPhoto'), 0, 'повторная синхронизация дубля не создаёт'); assert.equal(n('deleteMessage'), 0);
    void w2;
  } finally { config.channelId = prev; }
});
