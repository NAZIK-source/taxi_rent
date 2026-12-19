import './env.js';
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readdirSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { pool, q } from '../src/db.js';
import { config } from '../src/config.js';
import { buildServer } from '../src/api/server.js';
import { setMailTransportForTests } from '../src/services/mailer.js';
import { approveListing, listPending, PhotosUnavailableError } from '../src/services/moderation.js';
import { LocalPhotoStorage } from '../src/services/photoStorage.js';
import { cleanupStaging, deleteStaged, listDraftPhotos, uploadStaged, StagingError, acquireUploadSlot, uploadSlotsState, MAX_UPLOADS_INFLIGHT, STAGING_USER_MAX } from '../src/services/photoStaging.js';
import { createWebListing, WebListingError, MAX_PENDING_PER_USER } from '../src/services/webListing.js';
import { notifyAdmins } from '../src/bot/moderationNotice.js';
import { PhotoError } from '../src/services/photoProcess.js';
import { makeAdmin, resetDb } from './helpers.js';

// Регрессионные тесты по ревью f45c15d (замечания 1–6). Telegram и почта — имитация, БД — только тестовая.
const root = mkdtempSync(join(tmpdir(), 'web-review-'));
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

// Подмена COMMIT: 'after' — сервер БД выполнил COMMIT, но подтверждение потеряно; 'before' — COMMIT не дошёл (соединение оборвалось до выполнения).
let commitMode: 'after' | 'before' | null = null;
const origConnect = pool.connect.bind(pool) as any; const wrapped = new WeakSet<object>();
(pool as any).connect = function (...a: any[]) {
  if (typeof a[0] === 'function') return origConnect(...a);
  return origConnect().then((c: any) => {
    if (!wrapped.has(c)) {
      wrapped.add(c); const oq = c.query.bind(c);
      c.query = (async (t: any, ...r: any[]) => {
        if (t === 'COMMIT' && commitMode) { const m = commitMode; commitMode = null; if (m === 'after') await oq(t); throw new Error('Connection terminated unexpectedly'); }
        return oq(t, ...r);
      }) as any;
    }
    return c;
  });
};

before(async () => { await resetDb(); });
beforeEach(async () => { clean(); commitMode = null; await q('TRUNCATE photo_staging, listings RESTART IDENTITY CASCADE'); await resetThrottle(); sent.length = 0; process.env.WEB_LISTINGS_ENABLED = '1'; });
after(async () => { commitMode = null; await app.close(); await pool.end(); rmSync(root, { recursive: true, force: true }); });

// ───────── Замечание 1: неопределённый результат COMMIT ─────────
test('R1: потеряно подтверждение COMMIT (БД зафиксировала): объявление создано, окончательные фото НЕ удалены, ответ 201', async () => {
  const u = await emailUser(); const d = uuid(1); const ids = await stageSvc(u.uid, d, 2, 20);
  commitMode = 'after';
  const r = await u.br.call('POST', '/api/web/me/listings', { payload: body(d, ids) });
  assert.equal(r.statusCode, 201, r.body); assert.equal(r.json().created, true);
  const l = (await q('SELECT id FROM listings WHERE owner_id=$1', [u.uid])); assert.equal(l.length, 1);
  const ph = await q('SELECT storage_key, thumb_key FROM photos WHERE listing_id=$1', [l[0].id]); assert.equal(ph.length, 2);
  for (const p of ph) { assert.ok(existsSync(join(root, p.storage_key)), 'полноразмерный файл на месте'); assert.ok(existsSync(join(root, p.thumb_key)), 'миниатюра на месте'); }
  assert.equal(phFiles().length, 4);
  assert.equal((await u.br.call('POST', '/api/web/me/listings', { payload: body(d, ids) })).statusCode, 200, 'повтор — то же объявление');
  assert.equal((await q('SELECT count(*)::int n FROM listings'))[0].n, 1);
});

test('R2: COMMIT не выполнен и подтверждения нет: 503 unknown, файлы не удаляются, повтор с тем же draft_id создаёт ровно одно объявление', async () => {
  const u = await emailUser(); const d = uuid(2); const ids = await stageSvc(u.uid, d, 2, 40);
  commitMode = 'before';
  const r = await u.br.call('POST', '/api/web/me/listings', { payload: body(d, ids) });
  assert.equal(r.statusCode, 503, r.body); assert.equal(r.json().error, 'unknown');
  assert.equal((await q('SELECT count(*)::int n FROM listings'))[0].n, 0);
  assert.equal(phFiles().length, 4, 'при неопределённом исходе окончательные файлы не удаляются (на них могла ссылаться зафиксированная запись)');
  assert.equal((await q('SELECT count(*)::int n FROM photo_staging WHERE claimed_at IS NULL'))[0].n, 2, 'загрузки не потрачены');
  const again = await u.br.call('POST', '/api/web/me/listings', { payload: body(d, ids) });
  assert.equal(again.statusCode, 201, again.body);
  const lid = again.json().listing.id;
  const ph = await q('SELECT storage_key, thumb_key FROM photos WHERE listing_id=$1', [lid]); assert.equal(ph.length, 2);
  for (const p of ph) { assert.ok(existsSync(join(root, p.storage_key))); assert.ok(existsSync(join(root, p.thumb_key))); }
  assert.equal((await q('SELECT count(*)::int n FROM listings'))[0].n, 1);
});

test('R3: потеря подтверждения COMMIT при загрузке в staging: файлы не удаляются; строка есть — загрузка видна, строки нет — повтор не ломается', async () => {
  const u = await emailUser(); const d = uuid(3); const one = await img(99);
  commitMode = 'after';
  const r = await uploadStaged(u.uid, d, one).catch((e) => e);
  const rows = await q('SELECT id, storage_key, thumb_key FROM photo_staging WHERE user_id=$1', [u.uid]);
  assert.equal(rows.length, 1, 'зафиксировано БД');
  assert.ok(existsSync(join(root, rows[0].storage_key)) && existsSync(join(root, rows[0].thumb_key)), 'файлы существующей строки целы');
  assert.ok(r instanceof Error, 'клиент получил ошибку (исход неизвестен), но данные целостны');
  const again = await uploadStaged(u.uid, d, one); assert.equal(again.duplicate, true); assert.equal(again.photo.id, rows[0].id);
  assert.equal(stFiles().length, 2);
  // COMMIT не выполнен: строки нет, файлы не удаляются (безопасно), повтор записывает те же ключи и работает
  const two = await img(150); commitMode = 'before';
  await assert.rejects(() => uploadStaged(u.uid, d, two));
  const ok = await uploadStaged(u.uid, d, two); assert.equal(ok.duplicate, false);
  assert.equal((await q('SELECT count(*)::int n FROM photo_staging WHERE user_id=$1', [u.uid]))[0].n, 2);
  for (const x of await q('SELECT storage_key, thumb_key FROM photo_staging')) assert.ok(existsSync(join(root, x.storage_key)) && existsSync(join(root, x.thumb_key)));
});

// ───────── Замечание 2: синхронизация удаления/очистки/обновления/привязки ─────────
test('R4: черновик проверяется: чужой draft_id — фото не привязывается и не удаляется', async () => {
  const u = await emailUser(); const a = uuid(10), b = uuid(11); const ids = await stageSvc(u.uid, a, 1, 30);
  await assert.rejects(() => createWebListing(u.uid, body(b, ids)), (e: any) => e instanceof WebListingError && e.code === 'photos_gone');
  assert.equal(await deleteStaged(u.uid, b, ids[0]), false, 'удаление с чужим draft_id — нет');
  assert.equal((await q('SELECT count(*)::int n FROM photo_staging WHERE id=$1 AND claimed_at IS NULL', [ids[0]]))[0].n, 1);
  assert.equal((await u.br.call('DELETE', `/api/web/me/staged-photos/${ids[0]}?draft=${b}`)).statusCode, 404);
  assert.equal((await u.br.call('DELETE', `/api/web/me/staged-photos/${ids[0]}`)).statusCode, 422, 'draft обязателен');
  assert.equal((await u.br.call('DELETE', `/api/web/me/staged-photos/${ids[0]}?draft=${a}`)).statusCode, 200);
  assert.equal(stFiles().length, 0); assert.equal(phFiles().length, 0);
});

test('R5: гонка «удалить фото» и «создать объявление»: либо объявление с целыми файлами, либо ни объявления, ни ph-файлов', async () => {
  const u = await emailUser();
  for (let i = 0; i < 6; i++) {
    const d = uuid(20 + i); const ids = await stageSvc(u.uid, d, 2, 50 + i * 30); await resetThrottle();
    const [c, del] = await Promise.allSettled([createWebListing(u.uid, body(d, ids)), deleteStaged(u.uid, d, ids[0])]);
    const lst = await q('SELECT id FROM listings WHERE idempotency_key=$1', [`web:${d}`]);
    if (c.status === 'fulfilled') {
      assert.equal(lst.length, 1);
      const ph = await q('SELECT storage_key, thumb_key FROM photos WHERE listing_id=$1', [lst[0].id]); assert.equal(ph.length, 2);
      for (const p of ph) assert.ok(existsSync(join(root, p.storage_key)) && existsSync(join(root, p.thumb_key)), 'нет объявления с пропавшим файлом');
    } else assert.equal(lst.length, 0);
    for (const p of await q('SELECT storage_key, thumb_key FROM photos')) assert.ok(existsSync(join(root, p.storage_key)) && existsSync(join(root, p.thumb_key)));
    await q('TRUNCATE listings RESTART IDENTITY CASCADE'); await q('TRUNCATE photo_staging'); clean();
  }
});

test('R6: гонка «очистка» и «создание»: просроченные загрузки не привязываются, файлов-сирот нет', async () => {
  const u = await emailUser();
  for (let i = 0; i < 4; i++) {
    const d = uuid(30 + i); const ids = await stageSvc(u.uid, d, 2, 70 + i * 25); await resetThrottle();
    await q(`UPDATE photo_staging SET expires_at = now() - interval '1 second' WHERE id = ANY($1::bigint[])`, [ids]);
    const [c] = await Promise.allSettled([createWebListing(u.uid, body(d, ids)), cleanupStaging(50), cleanupStaging(50)]);
    assert.equal(c.status, 'rejected'); assert.ok((c as any).reason instanceof WebListingError && (c as any).reason.code === 'photos_gone');
    assert.equal((await q('SELECT count(*)::int n FROM listings'))[0].n, 0); assert.equal(phFiles().length, 0); assert.equal(stFiles().length, 0);
    await q('TRUNCATE photo_staging');
  }
});

test('R7: гонка «обновление просроченной строки загрузкой» и «очистка»: строка и файлы всегда согласованы', async () => {
  const u = await emailUser(); const d = uuid(40);
  for (let i = 0; i < 6; i++) {
    clean(); await q('TRUNCATE photo_staging'); await resetThrottle();
    const data = await img(120 + i);
    await uploadStaged(u.uid, d, data);
    await q(`UPDATE photo_staging SET expires_at = now() - interval '1 second'`);
    await Promise.allSettled([uploadStaged(u.uid, d, data), cleanupStaging(50)]);
    const rows = await q('SELECT storage_key, thumb_key FROM photo_staging');
    const keys = new Set(rows.flatMap((r) => [r.storage_key, r.thumb_key]));
    for (const k of keys) assert.ok(existsSync(join(root, k)), `файл строки существует: ${k}`);
    for (const f of stFiles()) assert.ok(keys.has(f.slice(root.length + 1)), `нет файла-сироты: ${f}`);
  }
});

// ───────── Замечание 3: слоты загрузки и выключенный флаг ДО чтения тела (реальный HTTP) ─────────
type Res = { status: number; json: any; closed: boolean };
function rawPost(port: number, cookie: string, draft: string, o: { length: number; send?: Buffer; end?: boolean }): Promise<{ req: http.ClientRequest; res: Promise<Res> }> {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: `/api/web/me/staged-photos?draft=${draft}`, headers: { origin: ORIGIN, 'x-requested-with': 'taxirent-web', 'sec-fetch-site': 'same-origin', cookie, 'content-type': 'image/jpeg', 'content-length': String(o.length) } });
    const res = new Promise<Res>((ok) => {
      let closed = false; req.on('close', () => { closed = true; });
      req.on('response', (r) => { const ch: Buffer[] = []; r.on('data', (c) => ch.push(c)); r.on('end', () => { let j: any = null; try { j = JSON.parse(Buffer.concat(ch).toString()); } catch { /* пусто */ } ok({ status: r.statusCode!, json: j, closed }); }); });
      req.on('error', () => ok({ status: 0, json: null, closed: true }));
    });
    if (o.send) req.write(o.send); if (o.end) req.end();
    setImmediate(() => resolve({ req, res }));
  });
}

test('R8: флаг выключен — загрузка отклоняется (503) до чтения тела: ответ приходит, пока тело 10 МБ не отправлено', async () => {
  const u = await emailUser(); await app.listen({ port: 0, host: '127.0.0.1' }); const port = (app.server.address() as any).port;
  process.env.WEB_LISTINGS_ENABLED = '0';
  const t = Date.now();
  const { req, res } = await rawPost(port, u.br.cookieHeader(), uuid(50), { length: 10 * 1024 * 1024, send: Buffer.alloc(1000) });   // тело НЕ дослано
  const r = await res; req.destroy();
  assert.equal(r.status, 503); assert.equal(r.json.error, 'disabled'); assert.ok(Date.now() - t < 3000);
  assert.equal(uploadSlotsState().total, 0, 'слот не занят отклонённым запросом'); assert.equal(stFiles().length, 0);
  process.env.WEB_LISTINGS_ENABLED = '1';
});

test('R9: второй параллельный запрос того же пользователя — 429 до чтения тела; слот освобождается при обрыве до тела; глобально не более 1', async () => {
  const u = await emailUser(); const port = (app.server.address() as any).port; const ck = u.br.cookieHeader();
  const first = await rawPost(port, ck, uuid(60), { length: 5 * 1024 * 1024, send: Buffer.alloc(100) });   // держит слот: тело не дослано
  await sleep(150); assert.equal(uploadSlotsState().total, 1);
  const second = await rawPost(port, ck, uuid(60), { length: 5 * 1024 * 1024, send: Buffer.alloc(100) });
  const r2 = await second.res; second.req.destroy();
  assert.equal(r2.status, 429); assert.equal(r2.json.error, 'upload_in_progress');
  first.req.destroy(); await first.res;
  for (let i = 0; i < 40 && uploadSlotsState().total; i++) await sleep(50);
  assert.equal(uploadSlotsState().total, 0, 'слот освобождён после обрыва');
  const data = await img(77);
  const ok = await rawPost(port, ck, uuid(60), { length: data.length, send: data, end: true }); const r3 = await ok.res; assert.equal(r3.status, 201, JSON.stringify(r3.json));
  // глобальный предел
  const holders = [] as { req: http.ClientRequest; res: Promise<Res> }[]; const us = [];
  for (let i = 0; i < MAX_UPLOADS_INFLIGHT; i++) { const x = await emailUser(); us.push(x); holders.push(await rawPost(port, x.br.cookieHeader(), uuid(70 + i), { length: 5e6, send: Buffer.alloc(10) })); }
  for (let i = 0; i < 40 && uploadSlotsState().total < MAX_UPLOADS_INFLIGHT; i++) await sleep(50);
  assert.equal(uploadSlotsState().total, MAX_UPLOADS_INFLIGHT);
  const extra = await emailUser(); const e = await rawPost(port, extra.br.cookieHeader(), uuid(80), { length: 5e6, send: Buffer.alloc(10) }); const re = await e.res; e.req.destroy();
  assert.equal(re.status, 429); assert.equal(re.json.error, 'busy');
  for (const h of holders) { h.req.destroy(); await h.res; }
  for (let i = 0; i < 40 && uploadSlotsState().total; i++) await sleep(50);
  assert.equal(uploadSlotsState().total, 0);
});

test('R10: acquireUploadSlot: один слот на пользователя и ОДИН на сервер, release идемпотентен', () => {
  assert.equal(MAX_UPLOADS_INFLIGHT, 1);
  const a = acquireUploadSlot(1);
  assert.ok(typeof a === 'function');
  assert.equal(acquireUploadSlot(1), 'user_busy'); assert.equal(acquireUploadSlot(2), 'busy');
  (a as any)(); (a as any)(); assert.equal(uploadSlotsState().total, 0);
  const d = acquireUploadSlot(2); assert.equal(typeof d, 'function');
  (d as any)(); assert.equal(uploadSlotsState().total, 0);
});

test('R18: клиент оборвал соединение ПОСЛЕ отправки тела — слот держится до конца обработки, фото при этом сохраняется', async () => {
  const u = await emailUser(); const port = (app.server.address() as any).port; const d = uuid(90);
  const proto = LocalPhotoStorage.prototype as any; const origPut = proto.put;
  proto.put = async function (...a: any[]) { await sleep(500); return origPut.apply(this, a); };      // медленное хранилище: обработка идёт ≥ 1 с
  try {
    const data = await img(201);
    const h = await rawPost(port, u.br.cookieHeader(), d, { length: data.length, send: data, end: true });
    for (let i = 0; i < 40 && !uploadSlotsState().total; i++) await sleep(25);
    assert.equal(uploadSlotsState().total, 1, 'слот занят обработкой');
    h.req.destroy();                                                    // клиент ушёл, ответ уже некому читать
    await sleep(300);
    assert.equal(uploadSlotsState().total, 1, 'после обрыва слот ещё держится: обработка не закончена');
    const other = await emailUser(); const o = await rawPost(port, other.br.cookieHeader(), uuid(91), { length: 10, send: Buffer.alloc(10) });
    const ro = await o.res; o.req.destroy(); assert.equal(ro.status, 429); assert.equal(ro.json.error, 'busy', 'другой пользователь не может начать параллельную загрузку');
    for (let i = 0; i < 80 && uploadSlotsState().total; i++) await sleep(50);
    assert.equal(uploadSlotsState().total, 0, 'слот освобождён после завершения обработки');
    assert.equal((await listDraftPhotos(u.uid, d)).length, 1, 'фото сохранено, несмотря на обрыв');
  } finally { proto.put = origPut; }
});

// ───────── Замечание 5: квоты при параллельности, идемпотентность при заполненном черновике ─────────
test('R11: параллельные загрузки разных картинок: не более 9 на пользователя и не более 3 на черновик', async () => {
  const u = await emailUser(); const imgs = await Promise.all(Array.from({ length: 16 }, (_, i) => img(10 + i * 14)));
  const rs = await Promise.allSettled(imgs.map((b, i) => uploadStaged(u.uid, uuid(90 + (i % 4)), b)));
  const okN = rs.filter((r) => r.status === 'fulfilled').length;
  assert.ok(okN <= STAGING_USER_MAX && okN > 0, `принято ${okN}`);
  assert.equal((await q('SELECT count(*)::int n FROM photo_staging WHERE user_id=$1', [u.uid]))[0].n, okN);
  for (const r of await q('SELECT draft_id, count(*)::int n FROM photo_staging GROUP BY draft_id')) assert.ok(r.n <= 3, `в черновике ${r.n}`);
  assert.equal(stFiles().length, okN * 2, 'файлов столько же, сколько принятых загрузок (отклонённые не оставили файлов)');
  for (const r of rs) if (r.status === 'rejected') assert.ok(r.reason instanceof StagingError || r.reason instanceof PhotoError, String(r.reason));
});

test('R12: параллельное создание РАЗНЫХ объявлений: лимит «в ожидании» не обходится, лишние получают too_many_pending', async () => {
  const u = await emailUser(); const made: number[] = [];
  for (let i = 0; i < MAX_PENDING_PER_USER - 1; i++) { const d = uuid(100 + i); const ids = await stageSvc(u.uid, d, 1, 10 + i * 20); const r = await createWebListing(u.uid, body(d, ids)); made.push(r.id); await q('DELETE FROM photo_staging WHERE claimed_at IS NOT NULL'); await resetThrottle(); }
  assert.equal((await q(`SELECT count(*)::int n FROM listings WHERE owner_id=$1 AND status='pending'`, [u.uid]))[0].n, MAX_PENDING_PER_USER - 1);
  const ds = [uuid(200), uuid(201), uuid(202)]; const idsets: number[][] = [];
  for (let i = 0; i < 3; i++) idsets.push(await stageSvc(u.uid, ds[i], 1, 200 + i * 20));
  await resetThrottle();
  const rs = await Promise.allSettled(ds.map((d, i) => createWebListing(u.uid, body(d, idsets[i]))));
  assert.equal(rs.filter((r) => r.status === 'fulfilled').length, 1, rs.map((r) => r.status).join());
  for (const r of rs) if (r.status === 'rejected') assert.ok(r.reason instanceof WebListingError && r.reason.code === 'too_many_pending', String(r.reason));
  assert.equal((await q(`SELECT count(*)::int n FROM listings WHERE owner_id=$1 AND status='pending'`, [u.uid]))[0].n, MAX_PENDING_PER_USER);
  assert.equal((await q('SELECT count(*)::int n FROM photos'))[0].n, MAX_PENDING_PER_USER, 'у проигравших нет привязанных фото');
  assert.equal(phFiles().length, MAX_PENDING_PER_USER * 2, 'файлов проигравших нет');
  // идемпотентность при заполненном лимите: повтор уже созданного — 200 с прежним id, а не отказ
  const winner = (await q('SELECT idempotency_key k, id FROM listings WHERE owner_id=$1 AND idempotency_key = ANY($2::text[])', [u.uid, ds.map((d) => `web:${d}`)]))[0];
  const dW = winner.k.slice(4); const iW = idsets[ds.indexOf(dW)];
  const again = await createWebListing(u.uid, body(dW, iW)); assert.deepEqual(again, { id: winner.id, created: false });
});

test('R13: параллельное создание: 9 разных объявлений одного пользователя — все созданы, по одному на draft_id', async () => {
  const u = await emailUser(); const ds: string[] = []; const sets: number[][] = [];
  for (let i = 0; i < 9; i++) { ds.push(uuid(300 + i)); sets.push(await stageSvc(u.uid, ds[i], 1, 15 + i * 25)); }
  await resetThrottle();
  const rs = await Promise.allSettled(ds.map((d, i) => createWebListing(u.uid, body(d, sets[i]))));
  assert.ok(rs.every((r) => r.status === 'fulfilled'), rs.map((r: any) => r.reason?.code ?? 'ok').join());
  assert.equal((await q('SELECT count(DISTINCT idempotency_key)::int n FROM listings WHERE owner_id=$1', [u.uid]))[0].n, 9);
});

test('R14: повтор загрузки тех же байт в ЗАПОЛНЕННЫЙ черновик — идемпотентно (200, duplicate), а не draft_full; новое фото — 409', async () => {
  const u = await emailUser(); const d = uuid(400); const bufs = [await img(10), await img(90), await img(170)];
  for (const b of bufs) assert.equal((await u.br.upload(d, b)).statusCode, 201);
  const dup = await u.br.upload(d, bufs[1]); assert.equal(dup.statusCode, 200, dup.body); assert.equal(dup.json().duplicate, true);
  assert.equal((await u.br.upload(d, await img(230))).statusCode, 409);
  assert.equal((await q('SELECT count(*)::int n FROM photo_staging'))[0].n, 3); assert.equal(stFiles().length, 6);
});

// ───────── Замечание 6: модератор видит все фото ─────────
async function pendingWebListing(nPhotos: number, seed = 5) {
  const u = await emailUser(); const d = uuid(500 + seed); const ids = await stageSvc(u.uid, d, nPhotos, seed);
  const r = await createWebListing(u.uid, body(d, ids)); return { u, id: r.id };
}
test('R15: уведомление модераторам содержит ВСЕ фото (альбом) + сообщение с кнопками; одно фото — sendPhoto', async () => {
  const admin = await makeAdmin(700088); void admin;
  const three = await pendingWebListing(3, 11);
  sent.length = 0; await notifyAdmins(fakeApi, three.id);
  const mg = sent.find((c) => c.method === 'sendMediaGroup'); assert.ok(mg); assert.equal(mg!.args[1].length, 3);
  assert.ok(mg!.args[1].every((m: any) => m.type === 'photo' && typeof m.media === 'object'));
  const msg = sent.find((c) => c.method === 'sendMessage'); assert.ok(msg); assert.match(String(msg!.args[1]), /Фото: 3/); assert.ok(msg!.args[2]?.reply_markup);
  assert.doesNotMatch(String(msg!.args[1]), /Не удалось показать/);
  const one = await pendingWebListing(1, 99);
  sent.length = 0; await notifyAdmins(fakeApi, one.id);
  assert.ok(sent.find((c) => c.method === 'sendPhoto')); assert.ok(!sent.find((c) => c.method === 'sendMediaGroup'));
});

test('R16: нечитаемое фото не скрывается: предупреждение в подписи; одобрить нельзя (PhotosUnavailableError, API 409); после восстановления — можно', async () => {
  const admin = await makeAdmin(700089);
  const { u, id } = await pendingWebListing(3, 33);
  const ph = await q('SELECT id, storage_key FROM photos WHERE listing_id=$1 ORDER BY position', [id]);
  const target = join(root, ph[1].storage_key); const good = (await import('node:fs')).readFileSync(target);
  (await import('node:fs')).unlinkSync(target);
  sent.length = 0; await notifyAdmins(fakeApi, id);
  const mg = sent.find((c) => c.method === 'sendMediaGroup'); assert.equal(mg!.args[1].length, 2, 'показано только читаемое');
  assert.match(String(sent.find((c) => c.method === 'sendMessage')!.args[1]), /Не удалось показать фото: 1 из 3/);
  await assert.rejects(() => approveListing(id, admin.user.id), (e: any) => e instanceof PhotosUnavailableError && e.bad === 1);
  assert.equal((await q('SELECT status::text s FROM listings WHERE id=$1', [id]))[0].s, 'pending');
  writeFileSync(target, Buffer.concat([good, Buffer.from('x')]));                                  // повреждён (хэш не совпал)
  await assert.rejects(() => approveListing(id, admin.user.id), PhotosUnavailableError);
  writeFileSync(target, good);
  assert.equal(await approveListing(id, admin.user.id), true);
  void u;
});

test('R17: HTTP-одобрение с повреждённым фото — 409 photos_unavailable; listPending отдаёт photo_ids', async () => {
  const admin = await makeAdmin(700090);
  const { id } = await pendingWebListing(2, 44);
  const pend = (await listPending()).find((l: any) => l.id === id) as any; assert.ok(pend); assert.equal(pend.photo_ids.length, 2);
  const ph = await q('SELECT storage_key FROM photos WHERE listing_id=$1 LIMIT 1', [id]); (await import('node:fs')).unlinkSync(join(root, ph[0].storage_key));
  const r = await app.inject({ method: 'POST', url: `/api/admin/listings/${id}/approve`, headers: admin.headers });
  assert.equal(r.statusCode, 409, r.body); assert.equal(r.json().error, 'photos_unavailable');
  assert.equal((await q('SELECT status::text s FROM listings WHERE id=$1', [id]))[0].s, 'pending');
});
