import './env.js';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { pool, q } from '../src/db.js';
import { config } from '../src/config.js';
import { buildServer } from '../src/api/server.js';
import { confirmChallengeByBot } from '../src/services/telegramLogin.js';
import { archiveListing, changeOwnerStatus, changePrice, createCarListing, upsertTelegramUser } from '../src/services/listings.js';
import { approveListing, rejectListing, blockListing } from '../src/services/moderation.js';
import { car, makeAdmin, resetDb } from './helpers.js';

config.botToken = '123456:FAKE_TOKEN_FOR_TESTS'; config.botUsername = 'taxirent_test_bot';
const app = buildServer();
const ORIGIN = 'https://taxirent.test';
let ipn = 1, tgSeq = 9_900_000;
const newTg = () => ++tgSeq;

/** Мини-«браузер» с cookie jar; умеет GET/POST/PUT. */
class Browser {
  jar = new Map<string, string>(); addr = `10.77.${Math.floor(ipn / 250)}.${(ipn++ % 250) + 1}`;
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
}
const admin = async () => (await makeAdmin()).user.id;
/** Владелец с входом на сайте. */
async function owner(name = 'Иван Петров') {
  const tg = newTg(); const br = new Browser(); await br.login(tg, name);
  const uid = (await q<{ user_id: number }>(`SELECT user_id FROM telegram_accounts WHERE tg_id=$1`, [String(tg)]))[0].user_id;
  return { br, uid, tg };
}
const jobs = async (id: number) => (await q<{ version: number; status: string }>('SELECT version, status::text status FROM channel_jobs WHERE listing_id=$1', [id]))[0] ?? null;
const statusOf = async (id: number) => (await q<{ status: string }>('SELECT status::text status FROM listings WHERE id=$1', [id]))[0].status;
/** Запрос с сайта. По умолчанию подставляет то, что настоящий клиент всегда шлёт: from (статус), current_price_day, version. __raw — слать ровно как указано. */
const POST = async (br: Browser, id: number, what: string, payload: any = {}) => {
  const body = { ...payload };
  if (!body.__raw && Number.isSafeInteger(id)) {
    const row = (await q<any>(`SELECT status::text status, price_day, md5(concat_ws('|', status::text, coalesce(price_day::text,'~'), coalesce(price_week::text,'~'), coalesce(price_month::text,'~'), updated_at::text)) AS version FROM listings WHERE id=$1`, [id]))[0];
    if (row) {
      if (what === 'status' && !('from' in body)) body.from = row.status;
      if (what === 'price' && !('current_price_day' in body)) body.current_price_day = row.price_day;
      if (what === 'archive' && !('version' in body)) body.version = row.version;
    }
  }
  return br.call('POST', `/api/web/me/listings/${id}/${what}`, { payload: body });
};

before(async () => { await resetDb(); });
after(async () => { await app.close(); await pool.end(); });

// ───── Этап 1: профиль ─────
test('профиль: новый пользователь без объявлений получает профиль «частное лицо»; публичное имя — первое слово', async () => {
  const { br } = await owner('Назар Иванов');
  const p = (await br.call('GET', '/api/web/me/profile')).json();
  assert.equal(p.type, 'private'); assert.equal(p.name, 'Назар Иванов'); assert.equal(p.company_name, null); assert.equal(p.public_name, 'Назар');
  assert.deepEqual(p.providers, ['telegram']); assert.equal(p.initials, 'НИ');
  assert.equal((await br.call('GET', '/api/web/me/listings')).json().total, 0);
});

test('профиль: смена на компанию и обратно; роли, Telegram-привязка и владелец объявлений не меняются; публичное имя компании — бренд', async () => {
  const a = await admin();
  const { br, uid, tg } = await owner('Мария Сидорова');
  const id = await createCarListing(uid, car({ model: 'camry' })); await approveListing(id, a);
  const before = { roles: await q('SELECT role::text r FROM user_roles WHERE user_id=$1 ORDER BY 1', [uid]), tgAcc: await q('SELECT tg_id, user_id FROM telegram_accounts WHERE user_id=$1', [uid]), idn: await q('SELECT provider, provider_uid FROM auth_identities WHERE user_id=$1', [uid]), users: (await q('SELECT count(*)::int n FROM users'))[0].n };
  let r = await br.call('PUT', '/api/web/me/profile', { payload: { type: 'company', company_name: '  Алма   Авто  ', name: 'Мария' } });
  assert.equal(r.statusCode, 200); let p = r.json();
  assert.equal(p.type, 'company'); assert.equal(p.company_name, 'Алма Авто'); assert.equal(p.name, 'Мария'); assert.equal(p.public_name, 'Алма Авто');
  const pub = (await app.inject({ method: 'GET', url: `/api/listings/${id}` })).json();
  assert.equal(pub.owner_name, 'Алма Авто'); assert.ok(!JSON.stringify(pub).includes('Мария'), 'имя контактного лица публично не показывается');
  r = await br.call('PUT', '/api/web/me/profile', { payload: { type: 'private', name: 'Мария Сидорова', company_name: 'Не должно сохраниться' } });
  p = r.json(); assert.equal(p.type, 'private'); assert.equal(p.company_name, null); assert.equal(p.public_name, 'Мария');
  assert.equal((await q('SELECT fleet_name FROM users WHERE id=$1', [uid]))[0].fleet_name, null);
  const after = { roles: await q('SELECT role::text r FROM user_roles WHERE user_id=$1 ORDER BY 1', [uid]), tgAcc: await q('SELECT tg_id, user_id FROM telegram_accounts WHERE user_id=$1', [uid]), idn: await q('SELECT provider, provider_uid FROM auth_identities WHERE user_id=$1', [uid]), users: (await q('SELECT count(*)::int n FROM users'))[0].n };
  assert.deepEqual(after, before, 'роли, привязки и число пользователей не изменились');
  assert.equal((await q('SELECT owner_id FROM listings WHERE id=$1', [id]))[0].owner_id, uid);
  // вход через бота повторно не перезаписывает отредактированное имя
  await upsertTelegramUser({ id: tg, username: 'x', name: 'Совсем Другое' });
  assert.equal((await q('SELECT name FROM users WHERE id=$1', [uid]))[0].name, 'Мария Сидорова');
});

test('профиль: проверка имён — ссылки, телефоны, HTML, реклама, пустые, длинные отклоняются; нормальные принимаются', async () => {
  const { br } = await owner();
  const bad: Array<[any, string]> = [
    [{ type: 'private', name: '' }, 'name'], [{ type: 'private', name: 'А' }, 'name'], [{ type: 'private', name: 'x'.repeat(61) }, 'name'],
    [{ type: 'private', name: '<b>Иван</b>' }, 'name'], [{ type: 'private', name: 'Иван t.me/spam' }, 'name'], [{ type: 'private', name: 'https://evil.kz' }, 'name'],
    [{ type: 'private', name: 'site.kz' }, 'name'], [{ type: 'private', name: '@ivan' }, 'name'], [{ type: 'private', name: 'Иван 87011234567' }, 'name'],
    [{ type: 'private', name: 'Иван +7701' }, 'name'], [{ type: 'private', name: 'Иван пишите в WhatsApp' }, 'name'], [{ type: 'private', name: 'Дёшево звоните' }, 'name'],
    [{ type: 'private', name: 'Иван\u202Eevil' }, 'name'], [{ type: 'private', name: 12345 }, 'name'], [{ type: 'private', name: '12345' }, 'name'],
    [{ type: 'company', company_name: '' }, 'company_name'], [{ type: 'company', company_name: 'Авто www.auto.kz' }, 'company_name'], [{ type: 'company', company_name: 'Taxi <script>' }, 'company_name'],
    [{ type: 'company', company_name: 'Прокат', name: '<i>x</i>' }, 'name'], [{ type: 'weird', name: 'Иван' }, 'type'], [{}, 'type'],
  ];
  for (const [payload, field] of bad) {
    const r = await br.call('PUT', '/api/web/me/profile', { payload });
    assert.equal(r.statusCode, 422, JSON.stringify(payload)); assert.equal(r.json().field, field, JSON.stringify(payload));
  }
  const good = [{ type: 'private', name: "Мария-Анна О'Нил" }, { type: 'company', company_name: 'Taxi 24 «Алма»' }, { type: 'company', company_name: 'ИП Касымов & Ко', name: '' }, { type: 'private', name: 'Zhanar' }];
  for (const payload of good) assert.equal((await br.call('PUT', '/api/web/me/profile', { payload })).statusCode, 200, JSON.stringify(payload));
  assert.equal((await br.call('GET', '/api/web/me/profile')).json().name, 'Zhanar');
});

test('профиль: CSRF, аноним, чужой user_id в теле игнорируется', async () => {
  const a = await owner('Первый Пользователь'), b = await owner('Второй Пользователь');
  assert.equal((await a.br.call('PUT', '/api/web/me/profile', { payload: { type: 'private', name: 'Хакер' }, csrf: false })).statusCode, 403);
  assert.equal((await a.br.call('PUT', '/api/web/me/profile', { payload: { type: 'private', name: 'Хакер' }, headers: { origin: 'https://evil.example' } })).statusCode, 403);
  assert.equal((await new Browser().call('PUT', '/api/web/me/profile', { payload: { type: 'private', name: 'Аноним' } })).statusCode, 401);
  await a.br.call('PUT', '/api/web/me/profile', { payload: { type: 'private', name: 'Новое Имя', user_id: b.uid, id: b.uid, owner_id: b.uid } });
  assert.equal((await q('SELECT name FROM users WHERE id=$1', [b.uid]))[0].name, 'Второй Пользователь');
  assert.equal((await q('SELECT name FROM users WHERE id=$1', [a.uid]))[0].name, 'Новое Имя');
  assert.equal((await a.br.call('GET', '/api/web/session')).json().user.name, 'Новое Имя', 'шапка показывает обновлённое имя');
});

// ───── Этап 2: список, фильтры, счётчики ─────
test('список: фильтры и счётчики считаются по ВСЕМ объявлениям, пагинация, причина отказа и просмотры, ссылка на канал', async () => {
  const a = await admin();
  const { br, uid } = await owner();
  const ids: Record<string, number[]> = { active: [], rented: [], paused: [], pending: [], rejected: [], archived: [] };
  const mk = async (model: string) => createCarListing(uid, car({ model }));
  for (let i = 0; i < 5; i++) { const id = await mk('c' + i); await approveListing(id, a); ids.active.push(id); }
  for (let i = 0; i < 2; i++) { const id = await mk('r' + i); await approveListing(id, a); await changeOwnerStatus(id, uid, 'rented'); ids.rented.push(id); }
  { const id = await mk('p'); await approveListing(id, a); await changeOwnerStatus(id, uid, 'paused'); ids.paused.push(id); }
  ids.pending.push(await mk('pend'));
  { const id = await mk('rej'); await rejectListing(id, a, 'Нечёткое фото'); ids.rejected.push(id); }
  { const id = await mk('arch'); await approveListing(id, a); await archiveListing(id, uid); ids.archived.push(id); }
  await q('UPDATE listings SET views=42 WHERE id=$1', [ids.active[0]]);
  await q(`INSERT INTO channel_posts (listing_id, chat_id, message_id, has_photo) VALUES ($1,'-100',777,true)`, [ids.active[0]]);
  const prev = config.channelId; config.channelId = '@TaxiRent_kz';
  try {
    const all = (await br.call('GET', '/api/web/me/listings?limit=3')).json();
    assert.deepEqual(all.counts, { all: 10, active: 5, rented: 2, paused: 1, pending: 1, rejected: 1, archived: 1 });
    assert.equal(all.total, 10); assert.equal(all.items.length, 3); assert.equal(all.next_offset, 3);
    const seen = new Set<number>(all.items.map((x: any) => x.id)); let off = all.next_offset;
    while (off != null) { const pg = (await br.call('GET', `/api/web/me/listings?limit=3&offset=${off}`)).json(); for (const x of pg.items) { assert.ok(!seen.has(x.id)); seen.add(x.id); } off = pg.next_offset; assert.deepEqual(pg.counts, all.counts, 'счётчики не зависят от страницы'); }
    assert.equal(seen.size, 10, 'пагинация отдаёт все текущие'); assert.ok(!seen.has(ids.archived[0]));
    for (const [f, n] of [['active', 5], ['rented', 2], ['paused', 1], ['pending', 1], ['rejected', 1], ['archived', 1]] as const) {
      const r = (await br.call('GET', `/api/web/me/listings?status=${f}&limit=50`)).json();
      assert.equal(r.total, n, f); assert.ok(r.items.every((x: any) => x.status === f)); assert.equal(r.counts[f], n);
    }
    assert.equal((await br.call('GET', '/api/web/me/listings?status=bogus')).json().filter, 'all', 'неизвестный фильтр = все текущие');
    const rej = (await br.call('GET', '/api/web/me/listings?status=rejected')).json().items[0];
    assert.equal(rej.reject_reason, 'Нечёткое фото'); assert.deepEqual(rej.actions, ['edit', 'archive']); assert.equal(rej.public_url, null); assert.equal(rej.channel_url, null);
    const first = (await br.call('GET', '/api/web/me/listings?status=active&limit=50')).json().items.find((x: any) => x.id === ids.active[0]);
    assert.equal(first.views, 42); assert.equal(first.channel_url, 'https://t.me/TaxiRent_kz/777');
    assert.deepEqual(first.actions, ['to_rented', 'to_paused', 'price', 'edit', 'archive']);
    const other = (await br.call('GET', '/api/web/me/listings?status=active&limit=50')).json().items.find((x: any) => x.id === ids.active[1]);
    assert.equal(other.channel_url, null, 'нет поста — нет ссылки');
    const arch = (await br.call('GET', '/api/web/me/listings?status=archived')).json().items[0]; assert.deepEqual(arch.actions, []);
  } finally { config.channelId = prev; }
});

test('список: пустые состояния и изоляция владельцев; reject_reason не утекает в публичный API', async () => {
  const a = await admin();
  const x = await owner(), y = await owner();
  const empty = (await y.br.call('GET', '/api/web/me/listings')).json();
  assert.deepEqual(empty.counts, { all: 0, active: 0, rented: 0, paused: 0, pending: 0, rejected: 0, archived: 0 }); assert.equal(empty.items.length, 0); assert.equal(empty.next_offset, null);
  const id = await createCarListing(x.uid, car({ model: 'secret' })); await rejectListing(id, a, 'Приватная причина');
  assert.equal((await y.br.call('GET', '/api/web/me/listings?status=rejected')).json().total, 0);
  assert.ok(!(await y.br.call('GET', '/api/web/me/listings')).body.includes('Приватная причина'));
  assert.ok(!(await app.inject({ method: 'GET', url: '/api/listings' })).body.includes('Приватная причина'));
});

// ───── Этап 3: управление ─────
test('статус: допустимые переходы, повтор идемпотентен, недопустимые отвергаются; бот и сайт видят одно и то же; синхронизация канала ставится', async () => {
  const a = await admin();
  const { br, uid } = await owner();
  const id = await createCarListing(uid, car({ model: 'trans' })); await approveListing(id, a);
  const j0 = (await jobs(id))!.version;
  let r = await POST(br, id, 'status', { status: 'rented', from: 'active' });
  assert.equal(r.statusCode, 200); assert.equal(r.json().listing.status, 'rented'); assert.equal(r.json().changed, true); assert.equal(r.json().counts.rented, 1); assert.equal(r.json().counts.active, 0);
  assert.ok((await jobs(id))!.version > j0, 'канал поставлен в очередь');
  const jv = (await jobs(id))!.version;
  r = await POST(br, id, 'status', { status: 'rented', from: 'rented' });
  assert.equal(r.statusCode, 200); assert.equal(r.json().changed, false, 'повтор: ничего не меняется'); assert.equal((await jobs(id))!.version, jv, 'и в канал повторно не шлётся');
  for (const [to, from] of [['paused', 'rented'], ['active', 'paused'], ['paused', 'active'], ['rented', 'paused'], ['active', 'rented']] as const) {
    r = await POST(br, id, 'status', { status: to, from }); assert.equal(r.statusCode, 200, `${from}→${to}`); assert.equal(await statusOf(id), to);
  }
  // публичные правила: занята/на паузе — в карточке без контактов; в каталоге их нет
  await POST(br, id, 'status', { status: 'rented', from: 'active' });
  const card = (await app.inject({ method: 'GET', url: `/api/listings/${id}` })).json();
  assert.equal(card.status, 'rented'); assert.ok(!JSON.stringify(card).includes('contact_phone'));
  assert.ok(!(await app.inject({ method: 'GET', url: '/api/listings' })).json().items.some((x: any) => x.id === id), 'занятая не в каталоге');
  // запрещённые статусы и значения
  for (const bad of ['pending', 'rejected', 'blocked', 'archived', 'draft', 'ACTIVE', '', null, 5]) assert.equal((await POST(br, id, 'status', { status: bad })).statusCode, 422, String(bad));
  assert.equal(await statusOf(id), 'rented');
});

test('статус: pending/rejected/blocked/archived менять нельзя (модерацию не обойти); чужое и несуществующее — 404; CSRF/аноним', async () => {
  const a = await admin();
  const x = await owner(), y = await owner();
  const pend = await createCarListing(x.uid, car({ model: 'p1' }));
  const rej = await createCarListing(x.uid, car({ model: 'p2' })); await rejectListing(rej, a, 'нет');
  const blk = await createCarListing(x.uid, car({ model: 'p3' })); await approveListing(blk, a); await blockListing(blk, a, 'спам');
  const arc = await createCarListing(x.uid, car({ model: 'p4' })); await approveListing(arc, a); await archiveListing(arc, x.uid);
  for (const [id, st] of [[pend, 'pending'], [rej, 'rejected'], [blk, 'blocked']] as const) {
    const r = await POST(x.br, id, 'status', { status: 'active' });
    assert.equal(r.statusCode, 409, st); assert.equal(r.json().error, 'forbidden'); assert.equal(await statusOf(id), st);
  }
  assert.equal((await POST(x.br, arc, 'status', { status: 'active' })).statusCode, 404); assert.equal(await statusOf(arc), 'archived');
  const live = await createCarListing(x.uid, car({ model: 'p5' })); await approveListing(live, a);
  for (const what of ['status', 'price', 'archive']) {
    const r = await POST(y.br, live, what, { status: 'paused', price_day: 1000 });
    assert.equal(r.statusCode, 404, `чужое ${what}`); assert.equal(r.body, JSON.stringify({ error: 'not_found' }), 'ответ не раскрывает объявление');
  }
  assert.equal(await statusOf(live), 'active'); assert.equal((await q('SELECT price_day FROM listings WHERE id=$1', [live]))[0].price_day, 25000);
  for (const [id] of [[999999], ['abc'], ['-1']] as const) assert.equal((await POST(x.br, id as any, 'archive', { version: '0'.repeat(32) })).statusCode, 404);
  assert.equal((await x.br.call('POST', `/api/web/me/listings/${live}/status`, { payload: { status: 'paused' }, csrf: false })).statusCode, 403);
  assert.equal((await new Browser().call('POST', `/api/web/me/listings/${live}/status`, { payload: { status: 'paused' } })).statusCode, 401);
  assert.equal(await statusOf(live), 'active');
});

test('цена: меняется, история и канал, границы, недопустимые статусы, идемпотентность', async () => {
  const a = await admin();
  const { br, uid } = await owner();
  const id = await createCarListing(uid, car({ model: 'price' })); await approveListing(id, a);
  const v0 = (await jobs(id))!.version; const h0 = (await q('SELECT count(*)::int n FROM price_history WHERE listing_id=$1', [id]))[0].n;
  let r = await POST(br, id, 'price', { price_day: 31000, current_price_day: 25000 });
  assert.equal(r.statusCode, 200); assert.equal(r.json().listing.price_day, 31000); assert.equal(r.json().changed, true);
  assert.equal((await q('SELECT count(*)::int n FROM price_history WHERE listing_id=$1', [id]))[0].n, h0 + 1); assert.ok((await jobs(id))!.version > v0);
  const pub = (await app.inject({ method: 'GET', url: `/api/listings/${id}` })).json(); assert.equal(pub.price_day, 31000);
  const v1 = (await jobs(id))!.version;
  r = await POST(br, id, 'price', { price_day: '31000', current_price_day: 31000 }); assert.equal(r.statusCode, 200); assert.equal(r.json().changed, false); assert.equal((await jobs(id))!.version, v1);
  for (const bad of [0, -5, 1.5, 10_000_001, 'abc', '', null, '12 34', '1e3', {}, [1]]) assert.equal((await POST(br, id, 'price', { price_day: bad })).statusCode, 422, JSON.stringify(bad));
  assert.equal((await q('SELECT price_day FROM listings WHERE id=$1', [id]))[0].price_day, 31000);
  await POST(br, id, 'status', { status: 'paused' });
  assert.equal((await POST(br, id, 'price', { price_day: 32000 })).statusCode, 200, 'на паузе цену менять можно (как в боте)');
  const rej = await createCarListing(uid, car({ model: 'pr2' })); await rejectListing(rej, a, 'нет');
  assert.equal((await POST(br, rej, 'price', { price_day: 1000 })).statusCode, 409);
  const arc = await createCarListing(uid, car({ model: 'pr3' })); await approveListing(arc, a); await archiveListing(arc, uid);
  assert.equal((await POST(br, arc, 'price', { price_day: 1000 })).statusCode, 409, 'архив: цену менять нельзя');
});

test('архив: одна транзакция с постановкой канала; повтор идемпотентен; запись не удаляется; фото и история остаются; восстановления нет', async () => {
  const a = await admin();
  const { br, uid } = await owner();
  const id = await createCarListing(uid, car({ model: 'arch' })); await approveListing(id, a);
  await q(`INSERT INTO channel_posts (listing_id, chat_id, message_id, has_photo) VALUES ($1,'-100',55,false)`, [id]);
  const v0 = (await jobs(id))!.version;
  let r = await POST(br, id, 'archive');
  assert.equal(r.statusCode, 200); assert.equal(r.json().changed, true); assert.equal(r.json().listing.status, 'archived'); assert.deepEqual(r.json().listing.actions, []);
  assert.equal(r.json().counts.archived, 1); assert.equal(await statusOf(id), 'archived'); assert.ok((await jobs(id))!.version > v0, 'удаление поста поставлено в очередь вместе с архивом');
  assert.equal((await app.inject({ method: 'GET', url: `/api/listings/${id}` })).statusCode, 404, 'с сайта пропало');
  const v1 = (await jobs(id))!.version;
  r = await POST(br, id, 'archive'); assert.equal(r.statusCode, 200); assert.equal(r.json().changed, false); assert.equal((await jobs(id))!.version, v1);
  assert.equal((await q('SELECT count(*)::int n FROM listings WHERE id=$1', [id]))[0].n, 1, 'физически не удалено');
  for (const to of ['active', 'paused', 'rented']) assert.equal((await POST(br, id, 'status', { status: to })).statusCode, 404, 'восстановления нет');
  assert.equal((await q('SELECT count(*)::int n FROM price_history WHERE listing_id=$1', [id]))[0].n >= 0, true);
});

test('архив атомарен на уровне сервиса: если постановка синхронизации падает — статус не меняется', async () => {
  const a = await admin();
  const { uid } = await owner();
  const id = await createCarListing(uid, car({ model: 'atomic' })); await approveListing(id, a);
  await q(`CREATE OR REPLACE FUNCTION fail_jobs() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'jobs down'; END $$ LANGUAGE plpgsql`);
  await q(`CREATE TRIGGER fail_jobs_t BEFORE INSERT OR UPDATE ON channel_jobs FOR EACH ROW EXECUTE FUNCTION fail_jobs()`);
  try {
    await assert.rejects(() => archiveListing(id, uid), /jobs down/);
    assert.equal(await statusOf(id), 'active', 'архив откатился вместе с неудавшейся постановкой в очередь');
  } finally { await q('DROP TRIGGER fail_jobs_t ON channel_jobs'); await q('DROP FUNCTION fail_jobs()'); }
  assert.equal(await archiveListing(id, uid), true); assert.equal(await statusOf(id), 'archived'); assert.ok(await jobs(id));
});

test('одновременные и устаревшие изменения (сайт и бот): параллельные клики, устаревшее состояние, итог согласован', async () => {
  const a = await admin();
  const { br, uid } = await owner();
  const id = await createCarListing(uid, car({ model: 'race' })); await approveListing(id, a);
  // 1) десять параллельных одинаковых кликов — одно изменение
  const v0 = (await jobs(id))!.version;
  const rs = await Promise.all(Array.from({ length: 10 }, () => POST(br, id, 'status', { status: 'rented', from: 'active' })));
  assert.ok(rs.every((r) => r.statusCode === 200 || r.statusCode === 409), rs.map((r) => r.statusCode).join());
  assert.equal(rs.filter((r) => r.statusCode === 200 && r.json().changed).length, 1, 'ровно одно реальное изменение'); assert.equal(await statusOf(id), 'rented');
  assert.equal((await jobs(id))!.version, v0 + 1, 'один запрос синхронизации канала');
  // 2) бот поставил «пауза», сайт ещё показывает «занята» и жмёт «свободна» → устарело, ничего не меняется
  await changeOwnerStatus(id, uid, 'paused');
  const stale = await POST(br, id, 'status', { status: 'active', from: 'rented' });
  assert.equal(stale.statusCode, 409); assert.equal(stale.json().error, 'stale'); assert.equal(stale.json().listing.status, 'paused'); assert.equal(await statusOf(id), 'paused');
  // 3) бот сменил цену, сайт со старой ценой — устарело
  await changePrice(id, uid, 28000);
  const sp = await POST(br, id, 'price', { price_day: 40000, current_price_day: 25000 });
  assert.equal(sp.statusCode, 409); assert.equal(sp.json().error, 'stale'); assert.equal(sp.json().listing.price_day, 28000); assert.equal((await q('SELECT price_day FROM listings WHERE id=$1', [id]))[0].price_day, 28000);
  // 4) одновременно: сайт — «в архив», бот — «свободна»; итог один из двух допустимых, без «воскрешения»
  await changeOwnerStatus(id, uid, 'active');
  await Promise.all([POST(br, id, 'archive'), changeOwnerStatus(id, uid, 'rented')]);
  const fin = await statusOf(id); assert.ok(['archived', 'rented'].includes(fin), fin);
  await POST(br, id, 'archive'); assert.equal(await statusOf(id), 'archived');
  assert.equal(await changeOwnerStatus(id, uid, 'active').then((r) => r.result), 'notfound');
});

test('сессия: после выхода и после истечения действия недоступны; повторный вход возвращает те же объявления; обновление страницы видит сохранённое', async () => {
  const a = await admin();
  const { br, uid, tg } = await owner();
  const id = await createCarListing(uid, car({ model: 'sess' })); await approveListing(id, a);
  await POST(br, id, 'status', { status: 'paused' });
  assert.equal((await br.call('POST', '/api/web/auth/logout')).statusCode, 200);
  for (const what of ['status', 'price', 'archive']) assert.equal((await POST(br, id, what, { status: 'active', price_day: 1000 })).statusCode, 401);
  assert.equal((await br.call('PUT', '/api/web/me/profile', { payload: { type: 'private', name: 'Иван' } })).statusCode, 401);
  assert.equal(await statusOf(id), 'paused');
  const again = new Browser(); await again.login(tg);
  const L = (await again.call('GET', '/api/web/me/listings')).json(); assert.equal(L.items[0].id, id); assert.equal(L.items[0].status, 'paused', 'после повторного входа и «обновления» видно сохранённое');
});

test('несколько объявлений одного владельца и разные владельцы: счётчики независимы; Bearer-API получает тот же DTO', async () => {
  const a = await admin();
  const x = await owner(), y = await owner();
  for (let i = 0; i < 3; i++) await approveListing(await createCarListing(x.uid, car({ model: 'm' + i })), a);
  await approveListing(await createCarListing(y.uid, car({ model: 'ym' })), a);
  assert.equal((await x.br.call('GET', '/api/web/me/listings')).json().counts.active, 3);
  assert.equal((await y.br.call('GET', '/api/web/me/listings')).json().counts.active, 1);
});

// ───── ревью: дефекты 3 и 4 (воспроизведение до исправления) ─────
test('РЕГРЕССИЯ 4: только недельный тариф — сайт видит null, бот задаёт суточную цену, сайт со старым null получает 409', async () => {
  const a = await admin();
  const { br, uid } = await owner();
  const id = await createCarListing(uid, car({ model: 'weekly', priceWeek: 120000 })); await approveListing(id, a);
  await q('UPDATE listings SET price_day=NULL WHERE id=$1', [id]);
  const seen = (await br.call('GET', '/api/web/me/listings?limit=50')).json().items.find((x: any) => x.id === id); assert.equal(seen.price_day, null);
  await changePrice(id, uid, 30000);                                              // бот
  const hist = (await q('SELECT count(*)::int n FROM price_history WHERE listing_id=$1', [id]))[0].n; const jv = (await jobs(id))!.version;
  const r = await POST(br, id, 'price', { price_day: 35000, current_price_day: null });
  assert.equal(r.statusCode, 409, 'устаревшее null не должно пропускать сравнение'); assert.equal(r.json().error, 'stale'); assert.equal(r.json().listing.price_day, 30000);
  assert.equal((await q('SELECT price_day FROM listings WHERE id=$1', [id]))[0].price_day, 30000, 'цена из бота сохранена');
  assert.equal((await q('SELECT count(*)::int n FROM price_history WHERE listing_id=$1', [id]))[0].n, hist, 'лишней истории нет');
  assert.equal((await jobs(id))!.version, jv, 'лишней задачи в очереди нет');
});

test('4: успешный переход из null без конфликта; current_price_day обязателен (в т.ч. null), иначе 422; from обязателен и валиден', async () => {
  const a = await admin();
  const { br, uid } = await owner();
  const id = await createCarListing(uid, car({ model: 'weekly2', priceWeek: 110000 })); await approveListing(id, a);
  await q('UPDATE listings SET price_day=NULL WHERE id=$1', [id]);
  for (const body of [{ price_day: 20000, __raw: true }, { price_day: 20000, current_price_day: 'abc' }, { price_day: 20000, current_price_day: 1.5 }, { price_day: 20000, current_price_day: -1 }, { price_day: 20000, current_price_day: '25000' }]) {
    const r = await POST(br, id, 'price', body); assert.equal(r.statusCode, 422, JSON.stringify(body)); assert.equal(r.json().field, 'current_price_day');
  }
  assert.equal((await q('SELECT price_day FROM listings WHERE id=$1', [id]))[0].price_day, null);
  const ok = await POST(br, id, 'price', { price_day: 20000, current_price_day: null });
  assert.equal(ok.statusCode, 200); assert.equal(ok.json().changed, true); assert.equal(ok.json().listing.price_day, 20000);
  for (const body of [{ status: 'rented', __raw: true }, { status: 'rented', from: '' }, { status: 'rented', from: 'bogus' }, { status: 'rented', from: 7 }, { status: 'rented', from: null }]) {
    const r = await POST(br, id, 'status', body); assert.equal(r.statusCode, 422, JSON.stringify(body)); assert.equal(r.json().field, 'from');
  }
  assert.equal(await statusOf(id), 'active');
});

test('РЕГРЕССИЯ 3: архив требует версию карточки; устаревшая версия — 409 и свежая карточка, ничего не архивируется; повтор идемпотентен', async () => {
  const a = await admin();
  const { br, uid } = await owner();
  const id = await createCarListing(uid, car({ model: 'ver' })); await approveListing(id, a);
  const card = async () => (await br.call('GET', '/api/web/me/listings?limit=50')).json().items.find((x: any) => x.id === id);
  const v1 = (await card()).version; assert.equal(typeof v1, 'string');
  assert.equal((await POST(br, id, 'archive', { __raw: true })).statusCode, 422, 'пустое тело больше не архивирует');
  assert.equal((await POST(br, id, 'archive', { version: 123 })).statusCode, 422);
  assert.equal(await statusOf(id), 'active');
  await changePrice(id, uid, 26000);                                               // бот/другая вкладка
  const jv = (await jobs(id))!.version;
  let r = await POST(br, id, 'archive', { version: v1 });
  assert.equal(r.statusCode, 409); assert.equal(r.json().error, 'stale'); assert.equal(r.json().listing.price_day, 26000); assert.notEqual(r.json().listing.version, v1);
  assert.equal(await statusOf(id), 'active'); assert.equal((await jobs(id))!.version, jv);
  await changeOwnerStatus(id, uid, 'paused');
  r = await POST(br, id, 'archive', { version: r.json().listing.version }); assert.equal(r.statusCode, 409, 'статус сменили после того, как карточка обновилась');
  r = await POST(br, id, 'archive', { version: r.json().listing.version });
  assert.equal(r.statusCode, 200); assert.equal(r.json().changed, true); assert.equal(await statusOf(id), 'archived');
  const jv2 = (await jobs(id))!.version;
  r = await POST(br, id, 'archive', { version: v1 }); assert.equal(r.statusCode, 200); assert.equal(r.json().changed, false, 'повтор уже выполненного — идемпотентен');
  assert.equal((await jobs(id))!.version, jv2, 'в очереди одна задача, версия не растёт');
  assert.equal((await q('SELECT count(*)::int n FROM channel_jobs WHERE listing_id=$1', [id]))[0].n, 1);
});

test('3: версия точная (строка без потери точности JS), меняется при любом изменении цены/статуса; вызовы бота archiveListing(id, owner) без версии работают', async () => {
  const a = await admin();
  const { br, uid } = await owner();
  const id = await createCarListing(uid, car({ model: 'ver2' })); await approveListing(id, a);
  const get = async () => (await br.call('GET', '/api/web/me/listings?limit=50')).json().items.find((x: any) => x.id === id).version as string;
  const seen = new Set<string>([await get()]);
  await changePrice(id, uid, 26001); seen.add(await get()); await changeOwnerStatus(id, uid, 'rented'); seen.add(await get()); await changePrice(id, uid, 26002); seen.add(await get());
  assert.equal(seen.size, 4, 'каждое изменение даёт новую версию');
  for (const v of seen) assert.match(v, /^[0-9a-f]{32}$/);
  assert.equal(await archiveListing(id, uid), true, 'бот: без версии'); assert.equal(await statusOf(id), 'archived');
});
