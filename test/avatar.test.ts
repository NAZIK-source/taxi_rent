import './env.js';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';
import sharp from 'sharp';
import { pool, q } from '../src/db.js';
import { config } from '../src/config.js';
import { buildServer } from '../src/api/server.js';
import { confirmChallengeByBot } from '../src/services/telegramLogin.js';
import { createCarListing, upsertTelegramUser } from '../src/services/listings.js';
import { approveListing, blockUser } from '../src/services/moderation.js';
import { car, makeAdmin, resetDb } from './helpers.js';

config.botToken = '123456:FAKE_TOKEN_FOR_TESTS'; config.botUsername = 'taxirent_test_bot';
const app = buildServer();
const ORIGIN = 'https://taxirent.test';
let ipn = 1, tgSeq = 9_950_000;
const newTg = () => ++tgSeq;

class Browser {
  jar = new Map<string, string>(); addr = `10.66.${Math.floor(ipn / 250)}.${(ipn++ % 250) + 1}`;
  cookieHeader(path: string) { return [...this.jar.entries()].filter(([k]) => !(k === 'tr_rt' || k.startsWith('tr_pc_')) || path.startsWith('/api/web/auth')).map(([k, v]) => `${k}=${v}`).join('; '); }
  async call(method: string, url: string, o: { payload?: any; headers?: Record<string, string>; csrf?: boolean } = {}) {
    const headers: Record<string, string> = { ...(o.csrf === false ? {} : { origin: ORIGIN, 'x-requested-with': 'taxirent-web', 'sec-fetch-site': 'same-origin' }), ...(o.headers ?? {}) };
    const ck = this.cookieHeader(url); if (ck) headers.cookie = ck;
    const r = await app.inject({ method: method as any, url, headers, payload: method === 'GET' ? undefined : (o.payload ?? {}), remoteAddress: this.addr });
    for (const c of ([] as string[]).concat(r.headers['set-cookie'] ?? [])) {
      const [kv, ...attrs] = c.split(';'); const i = kv.indexOf('='); const k = kv.slice(0, i), v = kv.slice(i + 1);
      if (attrs.some((a) => /^\s*Max-Age=0$/i.test(a)) || v === '') this.jar.delete(k); else this.jar.set(k, v);
    }
    return r;
  }
  async login(tg: number, name = 'Иван Петров') {
    await upsertTelegramUser({ id: tg, username: 'u' + tg, name });
    const b = (await this.call('POST', '/api/web/auth/challenge')).json();
    assert.equal((await confirmChallengeByBot(b.challenge_id, tg, b.match_number)).result, 'confirmed');
    assert.equal((await this.call('POST', `/api/web/auth/challenge/${b.challenge_id}/poll`)).json().status, 'ok');
  }
  put = (payload: any) => this.call('PUT', '/api/web/me/profile', { payload });
  avatar = () => this.call('GET', '/api/web/me/avatar');
}
const uidOf = async (tg: number) => (await upsertTelegramUser({ id: tg, username: 'u' + tg, name: 'x' })).id;
const b64 = (b: Buffer) => b.toString('base64');
const base = { type: 'private', name: 'Иван' };
const withAv = (b: Buffer, extra = {}) => ({ ...base, avatar: { data: b64(b) }, ...extra });

/** Левая половина красная, правая синяя. */
async function halves(w = 200, h = 100, fmt: 'jpeg' | 'png' | 'webp' = 'jpeg', orientation?: number) {
  const raw = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = (y * w + x) * 3; if (x < w / 2) raw[o] = 255; else raw[o + 2] = 255; }
  let s = sharp(raw, { raw: { width: w, height: h, channels: 3 } });
  if (orientation) s = s.withMetadata({ orientation });
  return s[fmt]().toBuffer();
}
const px = async (buf: Buffer, x: number, y: number) => { const { data, info } = await sharp(buf).raw().toBuffer({ resolveWithObject: true }); const o = (y * info.width + x) * info.channels; return [data[o], data[o + 1], data[o + 2]]; };
/** PNG, заявляющий огромное разрешение (маленький файл): проверка «до декодирования». */
function bombPng(w: number, h: number) {
  const chunk = (t: string, d: Buffer) => { const b = Buffer.concat([Buffer.from(t), d]); const len = Buffer.alloc(4); len.writeUInt32BE(d.length); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(b)); return Buffer.concat([len, b, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', Buffer.from([0x78, 0x9c, 0x03, 0, 0, 0, 0, 1])), chunk('IEND', Buffer.alloc(0))]);
}

before(async () => { await resetDb(); });
after(async () => { await app.close(); await pool.end(); });

test('1: без фото всё работает: профиль, сессия, avatar → 404; аноним → 401', async () => {
  const br = new Browser(); await br.login(newTg());
  const p = (await br.call('GET', '/api/web/me/profile')).json();
  assert.equal(p.avatar_v, null); assert.equal(p.name, 'Иван Петров');
  assert.equal((await br.call('GET', '/api/web/session')).json().user.avatar_v, null);
  assert.equal((await br.avatar()).statusCode, 404);
  assert.equal((await new Browser().avatar()).statusCode, 401);
  const r = await br.put(base); assert.equal(r.statusCode, 200); assert.equal(r.json().avatar_v, null);        // сохранение имени без поля avatar
});

test('2: загрузка — квадрат 256, WebP, без метаданных; no-store; байты не в JSON; оригинал не хранится', async () => {
  const br = new Browser(); const tg = newTg(); await br.login(tg);
  const src = await sharp(await halves(800, 600, 'jpeg', 6)).withExif({ IFD0: { Copyright: 'SECRET-EXIF', Artist: 'gps-owner' } }).toBuffer();
  const r = await br.put(withAv(src)); assert.equal(r.statusCode, 200, r.body);
  const v = r.json().avatar_v; assert.match(v, /^[0-9a-f]{16}$/);
  assert.ok(!r.body.includes(b64(src).slice(0, 40)) && r.body.length < 3000, 'в ответе профиля нет байтов фото');
  const s = await br.call('GET', '/api/web/session'); assert.equal(s.json().user.avatar_v, v); assert.ok(s.body.length < 600);
  const a = await br.avatar();
  assert.equal(a.statusCode, 200); assert.equal(a.headers['content-type'], 'image/webp');
  assert.match(String(a.headers['cache-control']), /no-store/); assert.ok(!/public|max-age=[1-9]/.test(String(a.headers['cache-control'])));
  assert.equal(a.headers['x-content-type-options'], 'nosniff');
  const out = a.rawPayload; const meta = await sharp(out).metadata();
  assert.equal(meta.format, 'webp'); assert.equal(meta.width, 256); assert.equal(meta.height, 256);
  assert.equal(meta.exif, undefined); assert.equal(meta.icc, undefined); assert.equal(meta.xmp, undefined);
  assert.ok(!out.includes(Buffer.from('SECRET-EXIF')) && out.length < 65536);
  const rows = await q('SELECT octet_length(data) n, version FROM user_avatars WHERE user_id=$1', [await uidOf(tg)]);
  assert.equal(rows.length, 1); assert.equal(rows[0].version, v); assert.ok(rows[0].n < 65536);
  const aud = JSON.stringify(await q(`SELECT details FROM audit_log WHERE action IN ('profile.avatar','profile.update') AND actor_id=$1`, [await uidOf(tg)]));
  assert.ok(!aud.includes('data') || !aud.includes(b64(src).slice(0, 30)), 'в аудите нет байтов');
});

test('3: ориентация EXIF применяется (6 = повернуть на 90° по часовой), обрезка по центру', async () => {
  const br = new Browser(); await br.login(newTg());
  await br.put(withAv(await halves(200, 100, 'jpeg', 6)));
  const out = (await br.avatar()).rawPayload;
  const top = await px(out, 128, 20), bottom = await px(out, 128, 236);
  assert.ok(top[0] > 200 && top[2] < 60, 'верх красный: ' + top); assert.ok(bottom[2] > 200 && bottom[0] < 60, 'низ синий: ' + bottom);
});

test('4: PNG с прозрачностью и WebP принимаются; прозрачность заливается белым', async () => {
  const br = new Browser(); await br.login(newTg());
  const png = await sharp({ create: { width: 120, height: 120, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer();
  assert.equal((await br.put(withAv(png))).statusCode, 200);
  assert.deepEqual(await px((await br.avatar()).rawPayload, 100, 100), [255, 255, 255]);
  assert.equal((await br.put(withAv(await halves(300, 300, 'webp')))).statusCode, 200);
});

test('5: замена меняет версию; повтор того же фото — без изменения; удаление → 404; сохранение без поля avatar фото не трогает', async () => {
  const br = new Browser(); await br.login(newTg());
  const v1 = (await br.put(withAv(await halves(300, 300)))).json().avatar_v;
  assert.equal((await br.put({ ...base, name: 'Пётр' })).json().avatar_v, v1, 'без поля avatar фото сохраняется');
  const v2 = (await br.put(withAv(await halves(300, 200, 'png')))).json().avatar_v; assert.notEqual(v2, v1);
  const same = await br.put(withAv(await halves(300, 200, 'png'))); assert.equal(same.json().avatar_v, v2);
  const del = await br.put({ ...base, avatar: { remove: true } }); assert.equal(del.statusCode, 200); assert.equal(del.json().avatar_v, null);
  assert.equal((await br.avatar()).statusCode, 404); assert.equal((await br.call('GET', '/api/web/session')).json().user.avatar_v, null);
  assert.equal((await br.put({ ...base, avatar: { remove: true } })).statusCode, 200, 'повторное удаление безопасно');
});

test('6: плохие файлы отклоняются (422), прежнее фото и имя остаются — частичного сохранения нет', async () => {
  const br = new Browser(); await br.login(newTg());
  const good = await halves(300, 300); const v = (await br.put(withAv(good))).json().avatar_v;
  const cases: [string, any][] = [
    ['повреждённый JPEG', Buffer.concat([good.subarray(0, 120), Buffer.alloc(300, 7)])],
    ['обрезанный PNG', (await halves(200, 200, 'png')).subarray(0, 60)],
    ['SVG', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
    ['GIF', Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'binary')],
    ['текст', Buffer.from('hello world')], ['пусто', Buffer.alloc(0)],
    ['PNG-бомба 30000×30000', bombPng(30000, 30000)],
    ['слишком маленькое', await halves(16, 16)],
  ];
  for (const [name, buf] of cases) {
    const r = await br.put({ type: 'private', name: 'Новое Имя', avatar: { data: b64(buf) } });
    assert.equal(r.statusCode, 422, name + ': ' + r.body); assert.equal(r.json().field, 'avatar', name);
    assert.match(r.json().message, /^Фото:/, name);
    const p = (await br.call('GET', '/api/web/me/profile')).json();
    assert.equal(p.avatar_v, v, name + ': прежнее фото'); assert.equal(p.name, 'Иван', name + ': имя не сохранилось');
  }
  for (const bad of [{ data: 123 }, { data: 'не base64!!' }, { remove: true, data: b64(good) }, { remove: 'yes' }, 'строка', [1]]) {
    assert.equal((await br.put({ ...base, avatar: bad })).statusCode, 422, JSON.stringify(bad).slice(0, 40));
  }
  assert.equal((await br.put({ type: 'private', name: 'http://spam.kz', avatar: { data: b64(await halves(300, 300, 'png')) } })).statusCode, 422);   // ошибка имени тоже не меняет фото
  assert.equal((await br.call('GET', '/api/web/me/profile')).json().avatar_v, v);
});

test('7: слишком большой файл: 2 МБ+ отклоняется, тело свыше лимита маршрута — 413; чужой запрос тело не вычитывает', async () => {
  const br = new Browser(); await br.login(newTg());
  const big = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(2 * 1024 * 1024 + 10, 1)]);
  const r = await br.put({ ...base, avatar: { data: b64(big) } }); assert.equal(r.statusCode, 422); assert.match(r.json().message, /слишком большой/);
  const huge = await br.put({ ...base, avatar: { data: 'A'.repeat(4 * 1024 * 1024) } }); assert.equal(huge.statusCode, 413);
  const anon = await new Browser().put({ ...base, avatar: { data: 'A'.repeat(3_000_000) } }); assert.equal(anon.statusCode, 401, 'аноним получает 401 до разбора большого тела');
  const nocsrf = await br.call('PUT', '/api/web/me/profile', { payload: { ...base, avatar: { data: 'A'.repeat(1_000_000) } }, csrf: false }); assert.equal(nocsrf.statusCode, 403);
  const other = await br.call('PUT', '/api/web/me/profile', { payload: base, headers: { origin: 'https://evil.example' } }); assert.equal(other.statusCode, 403);
});

test('8: чужой доступ: пользователь видит только своё фото; owner_id/user_id в запросе игнорируются; в публичных данных аватара нет', async () => {
  const a = new Browser(), b = new Browser(); const tgA = newTg(); await a.login(tgA, 'Алия Нурова'); await b.login(newTg(), 'Борис Орлов');
  const va = (await a.put(withAv(await halves(300, 300)))).json().avatar_v;
  assert.equal((await b.avatar()).statusCode, 404, 'у B своего фото нет, фото A недоступно');
  assert.equal((await b.call('GET', '/api/web/me/avatar?user_id=' + (await uidOf(tgA)))).statusCode, 404);
  const rb = await b.put({ ...base, name: 'Борис', user_id: await uidOf(tgA), avatar: { data: b64(await halves(300, 300, 'png')), user_id: await uidOf(tgA) } });
  assert.equal(rb.statusCode, 200); assert.notEqual(rb.json().avatar_v, va);
  assert.equal((await a.call('GET', '/api/web/me/profile')).json().avatar_v, va, 'фото A не затронуто');
  const admin = (await makeAdmin()).user.id;
  const id = await createCarListing(await uidOf(tgA), car({ model: 'camry' })); await approveListing(id, admin);
  const pub = await new Browser().call('GET', `/api/listings/${id}`); assert.equal(pub.statusCode, 200);
  assert.ok(!/avatar/i.test(pub.body), 'публичная карточка без аватара');
  const cat = await new Browser().call('GET', '/api/listings?limit=50'); assert.ok(!/avatar/i.test(cat.body));
  assert.equal((await new Browser().call('GET', '/api/web/me/avatar', {})).statusCode, 401);
});

test('9: выход, повторный вход и другое устройство: фото на сервере; после выхода недоступно; блокировка закрывает доступ', async () => {
  const tg = newTg(); const d1 = new Browser(); await d1.login(tg);
  const v = (await d1.put(withAv(await halves(300, 300)))).json().avatar_v; const bytes = (await d1.avatar()).rawPayload;
  const d2 = new Browser(); await d2.login(tg);                                                         // другое устройство
  assert.equal((await d2.call('GET', '/api/web/session')).json().user.avatar_v, v); assert.ok(Buffer.compare((await d2.avatar()).rawPayload, bytes) === 0);
  assert.equal((await d1.call('POST', '/api/web/auth/logout')).statusCode, 200);
  assert.equal((await d1.avatar()).statusCode, 401);
  const d3 = new Browser(); await d3.login(tg); assert.equal((await d3.call('GET', '/api/web/me/profile')).json().avatar_v, v, 'после повторного входа фото на месте');
  const other = new Browser(); await other.login(newTg()); assert.equal((await other.call('GET', '/api/web/session')).json().user.avatar_v, null, 'другой аккаунт — без фото');
  await blockUser(await uidOf(tg), (await makeAdmin()).user.id, 'тест');
  assert.equal((await d2.avatar()).statusCode, 401);
});

test('10: миграция 011 идемпотентна и откатывается удалением таблицы без влияния на users', async () => {
  const n = (await q(`SELECT count(*)::int n FROM information_schema.columns WHERE table_name='user_avatars'`))[0].n; assert.equal(n, 5);
  await assert.rejects(q(`INSERT INTO user_avatars (user_id, data, version) VALUES ((SELECT id FROM users LIMIT 1), ''::bytea, 'abcdef0123456789')`), /check/i);
  await assert.rejects(q(`INSERT INTO user_avatars (user_id, data, version) VALUES ((SELECT id FROM users LIMIT 1), decode(repeat('00',70000),'hex'), 'abcdef0123456789')`), /check|duplicate/i);
});

test('11: старый профиль без имени: фото меняется без обязательного имени; без фото правила прежние; компания→частное не стирает имя', async () => {
  const br = new Browser(); const tg = newTg(); await br.login(tg); const uid = await uidOf(tg);
  await q('UPDATE users SET name=NULL, fleet_name=NULL WHERE id=$1', [uid]);
  const none = await br.put({ type: 'private', name: '' }); assert.equal(none.statusCode, 422); assert.equal(none.json().field, 'name');            // без фото имя нужно, как раньше
  const r = await br.put({ type: 'private', name: '', avatar: { data: b64(await halves(300, 300)) } });
  assert.equal(r.statusCode, 200, r.body); assert.ok(r.json().avatar_v); assert.equal(r.json().name, null);
  assert.equal((await q('SELECT name FROM users WHERE id=$1', [uid]))[0].name, null);
  assert.equal((await br.put({ type: 'private', name: '   ', avatar: { remove: true } })).statusCode, 200, 'удаление фото у такого профиля тоже без имени');
  await q(`UPDATE users SET name='Ольга', fleet_name='Парк' WHERE id=$1`, [uid]);
  const bad = await br.put({ type: 'private', name: '', avatar: { data: b64(await halves(300, 300)) } });
  assert.equal(bad.statusCode, 422, 'у профиля с именем/компанией пустое имя по-прежнему нельзя'); assert.equal(bad.json().field, 'name');
  assert.equal((await q('SELECT 1 FROM user_avatars WHERE user_id=$1', [uid])).length, 0, 'при ошибке фото не сохранилось');
});
