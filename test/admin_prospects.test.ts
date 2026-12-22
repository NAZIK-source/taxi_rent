import './env.js';
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { pool, q } from '../src/db.js';
import { config } from '../src/config.js';
import { buildServer } from '../src/api/server.js';
import { upsertTelegramUser, setUserPhone, createCarListing } from '../src/services/listings.js';
import { approveListing } from '../src/services/moderation.js';
import { submitDraft, ProspectError } from '../src/services/prospects.js';
import { editWebListing, EditError } from '../src/services/listingEdit.js';
import { createSession } from '../src/services/sessions.js';
import { normalizeContactPhone } from '../src/services/registration.js';
import { grantRole } from '../src/services/userRoles.js';
import { makeAdmin, resetDb, car } from './helpers.js';

const root = mkdtempSync(join(tmpdir(), 'prospects-'));
process.env.PHOTO_STORAGE_DIR = root;
process.env.WEB_LISTINGS_ENABLED = '1';
config.botToken = '123456:FAKE_TOKEN_FOR_TESTS';
const app = buildServer();
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const img = (c: number) => sharp({ create: { width: 400, height: 300, channels: 3, background: { r: c, g: 255 - c, b: 90 } } }).jpeg().toBuffer();
let adm: Awaited<ReturnType<typeof makeAdmin>>;
let tg = 800000;
const call = (method: string, url: string, payload?: any, headers: Record<string, string> = adm.headers) => app.inject({ method: method as any, url, headers, payload });
async function photo(draft: string, seed: number) {
  const r = await app.inject({ method: 'POST', url: `/api/admin/staged-photos?draft=${draft}`, headers: { ...adm.headers, 'content-type': 'image/jpeg' }, payload: await img(seed) });
  assert.ok([200, 201].includes(r.statusCode), r.body); return r.json().photo.id as number;
}
const body = (draft: string, ids: number[], o: object = {}) => ({ draft_id: draft, make: 'toyota', model: 'camry', year: 2021, price_day: 25000, deposit: 50000, mileage_unlimited: true, photo_ids: ids, ...o });
const ebody = (draft: string, existing: number[], o: object = {}) => { const { photo_ids: _p, ...rest } = body(draft, []); return { ...rest, photos: existing.map((id) => ({ id, new: false })), ...o }; };
async function prospect(phone = '+7 700 123 45 67', o: object = {}) {
  const r = await call('POST', '/api/admin/prospects', { kind: 'company', name: 'Парк Алматы', phone, consent_note: 'устно по телефону 21.12', ...o });
  return r;
}
/** Аккаунт с номером, полученным из Telegram (подтверждён). */
async function verifiedUser(phone: string) { const u = await upsertTelegramUser({ id: ++tg, username: 'u' + tg, name: 'Owner' }); await setUserPhone(u.id, phone); return u.id; }
/** Аккаунт, у которого номер введён вручную (не подтверждён). */
async function manualUser(phone: string) { const u = await upsertTelegramUser({ id: ++tg, username: 'm' + tg, name: 'Manual' }); await q('INSERT INTO user_contacts (user_id, phone) VALUES ($1,$2)', [u.id, normalizeContactPhone(phone)]); return u.id; }
const rows = (sql: string, p: unknown[] = []) => q<any>(sql, p);

before(async () => { await resetDb(); });
beforeEach(async () => {
  for (const e of readdirSync(root)) rmSync(join(root, e), { recursive: true, force: true });
  await q('TRUNCATE listings, landlord_prospects, photo_staging, audit_log, user_roles, users RESTART IDENTITY CASCADE');
  await q('DELETE FROM auth_throttle');
  adm = await makeAdmin();
});
after(async () => { await app.close(); await pool.end(); rmSync(root, { recursive: true, force: true }); });

test('P1: доступ только администратору; поиск по телефону; защита от дублей карточек', async () => {
  const noAuth = await app.inject({ method: 'GET', url: '/api/admin/prospects' }); assert.equal(noAuth.statusCode, 401);
  const mod = await upsertTelegramUser({ id: ++tg, username: 'mod', name: 'Mod' }); await grantRole(mod.id, 'moderator', adm.user.id);
  const mt = (await createSession(mod.id, { method: 'telegram_bot' })).accessToken;
  assert.equal((await call('GET', '/api/admin/prospects', undefined, { authorization: `Bearer ${mt}` })).statusCode, 403, 'модератору раздел закрыт');
  const owner = await verifiedUser('+77001230001');
  assert.equal((await call('GET', '/api/admin/prospects', undefined, { authorization: `Bearer ${(await createSession(owner, { method: 'telegram_bot' })).accessToken}` })).statusCode, 403, 'обычному пользователю закрыт');

  const a = await prospect(); assert.equal(a.statusCode, 201, a.body);
  const dup = await prospect('8 700 123-45-67'); assert.equal(dup.statusCode, 409); assert.equal(dup.json().error, 'duplicate_prospect');
  const acc = await prospect('+7 700 123 00 01'); assert.equal(acc.statusCode, 409); assert.equal(acc.json().error, 'account_exists'); assert.equal(acc.json().user_id, owner);
  const bad = await prospect('123'); assert.equal(bad.statusCode, 422);
  const s = (await call('GET', '/api/admin/landlords/search?phone=87001234567')).json();
  assert.equal(s.prospects.length, 1); assert.equal(s.accounts.length, 0);
  const s2 = (await call('GET', '/api/admin/landlords/search?phone=%2B77001230001')).json();
  assert.equal(s2.accounts[0].user_id, owner); assert.equal(s2.accounts[0].phone_verified, true);
  assert.equal((await rows(`SELECT count(*)::int n FROM audit_log WHERE action='prospect.create'`))[0].n, 1);
  assert.ok(!JSON.stringify(await rows('SELECT details FROM audit_log')).includes('7001234567'), 'телефон не попал в журнал');
});

test('P2: черновики карточки: фото, идемпотентность, не видны публично и посторонним; роль landlord не выдаётся', async () => {
  const pid = (await prospect()).json().id;
  const d = uuid(1); const ids = [await photo(d, 10), await photo(d, 60)];
  const r = await call('POST', `/api/admin/prospects/${pid}/listings`, body(d, ids)); assert.equal(r.statusCode, 201, r.body);
  const lid = r.json().id;
  const again = await call('POST', `/api/admin/prospects/${pid}/listings`, body(d, ids)); assert.equal(again.statusCode, 200); assert.equal(again.json().id, lid); assert.equal(again.json().created, false);
  assert.equal((await rows('SELECT count(*)::int n FROM listings'))[0].n, 1, 'дубля нет');
  const l = (await rows('SELECT owner_id, status::text s, prospect_id, contact_phone FROM listings WHERE id=$1', [lid]))[0];
  assert.equal(l.owner_id, null); assert.equal(l.s, 'draft'); assert.equal(Number(l.prospect_id), pid); assert.equal(l.contact_phone, '+77001234567');
  assert.equal((await rows('SELECT count(*)::int n FROM photos WHERE listing_id=$1', [lid]))[0].n, 2);
  const similar = await call('POST', `/api/admin/prospects/${pid}/listings`, body(uuid(2), [])); assert.equal(similar.json().similar, 1, 'флот: предупреждаем, не блокируем');
  // не видно публично
  const pub = (await app.inject({ method: 'GET', url: '/api/listings' })).json(); assert.equal((pub.items ?? pub).length, 0);
  assert.equal((await app.inject({ method: 'GET', url: `/api/listings/${lid}` })).statusCode, 404);
  const ph = (await rows('SELECT id FROM photos WHERE listing_id=$1 LIMIT 1', [lid]))[0].id;
  assert.equal((await app.inject({ method: 'GET', url: `/api/photos/${ph}` })).statusCode, 404);
  // никакой аккаунт не владеет черновиком
  const stranger = await verifiedUser('+77005550000');
  await assert.rejects(submitDraft(stranger, lid, { acceptTerms: true }), (e: any) => e instanceof ProspectError && e.code === 'notfound');
  await assert.rejects(editWebListing(stranger, lid, ebody(uuid(9), [1])), (e: any) => e instanceof EditError && e.code === 'notfound');
  assert.equal((await rows(`SELECT count(*)::int n FROM user_roles WHERE role='landlord'`))[0].n, 0, 'роль landlord не выдана за черновик');
  assert.equal((await rows(`SELECT count(*)::int n FROM landlord_prospects`))[0].n, 1);
  // обычное создание объявления по-прежнему выдаёт landlord
  await createCarListing(stranger, car()); assert.equal((await rows(`SELECT count(*)::int n FROM user_roles WHERE role='landlord' AND user_id=$1`, [stranger]))[0].n, 1);
});

test('P3: передача карточки: проверка номера, ручное подтверждение, атомарность, фото и условия сохранены, повтор запрещён', async () => {
  const pid = (await prospect()).json().id;
  const ids: number[] = [];
  for (let i = 0; i < 2; i++) { const d = uuid(20 + i); const l = await call('POST', `/api/admin/prospects/${pid}/listings`, body(d, [await photo(d, 30 + i * 70)], { price_day: 20000 + i })); assert.equal(l.statusCode, 201, l.body); ids.push(l.json().id); }
  const before = await rows('SELECT l.id, l.price_day, l.deposit, (SELECT array_agg(p.id ORDER BY p.id) FROM photos p WHERE p.listing_id=l.id) ph FROM listings l ORDER BY l.id');
  const wrong = await verifiedUser('+77009998877');
  let r = await call('POST', `/api/admin/prospects/${pid}/transfer`, { user_id: wrong }); assert.equal(r.statusCode, 409); assert.equal(r.json().error, 'phone_mismatch');
  const manual = await manualUser('8 700 123-45-67');
  r = await call('POST', `/api/admin/prospects/${pid}/transfer`, { user_id: manual }); assert.equal(r.statusCode, 409); assert.equal(r.json().error, 'unverified_phone', 'вручную введённый номер без явного подтверждения');
  assert.equal((await rows('SELECT count(*)::int n FROM listings WHERE owner_id IS NULL'))[0].n, 2, 'ничего не передано при отказе');
  assert.equal((await rows('SELECT status FROM landlord_prospects'))[0].status, 'active');
  const ok = await verifiedUser('+7 700 123 45 67');
  r = await call('POST', `/api/admin/prospects/${pid}/transfer`, { user_id: ok }); assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json().listings.sort(), ids.sort());
  const after = await rows('SELECT l.id, l.owner_id, l.status::text s, l.price_day, l.deposit, (SELECT array_agg(p.id ORDER BY p.id) FROM photos p WHERE p.listing_id=l.id) ph FROM listings l ORDER BY l.id');
  for (const [i, a] of after.entries()) { assert.equal(a.owner_id, ok); assert.equal(a.s, 'draft'); assert.equal(a.price_day, before[i].price_day); assert.deepEqual(a.ph, before[i].ph, 'те же фото'); }
  const p = (await rows('SELECT status, linked_user_id, linked_by FROM landlord_prospects'))[0]; assert.equal(p.status, 'linked'); assert.equal(Number(p.linked_user_id), ok); assert.equal(Number(p.linked_by), adm.user.id);
  assert.equal((await call('POST', `/api/admin/prospects/${pid}/transfer`, { user_id: ok })).statusCode, 409, 'повторная передача');
  assert.equal((await rows(`SELECT count(*)::int n FROM audit_log WHERE action='prospect.transfer'`))[0].n, 1);
  assert.equal((await rows(`SELECT count(*)::int n FROM user_roles WHERE role='landlord' AND user_id=$1`, [ok]))[0].n, 0, 'роль ещё не выдана');
  // арендодатель подтверждает: нужны правила, затем обычная модерация
  await assert.rejects(submitDraft(ok, ids[0], { acceptTerms: false }), (e: any) => e.code === 'terms_required');
  assert.equal((await submitDraft(ok, ids[0], { acceptTerms: true })).changed, true);
  assert.equal((await submitDraft(ok, ids[0], { acceptTerms: true })).changed, false, 'повтор безопасен');
  assert.equal((await rows('SELECT status::text s FROM listings WHERE id=$1', [ids[0]]))[0].s, 'pending');
  assert.equal((await rows(`SELECT count(*)::int n FROM user_roles WHERE role='landlord' AND user_id=$1`, [ok]))[0].n, 1, 'роль выдана при отправке');
  assert.equal((await rows('SELECT status::text s FROM listings WHERE id=$1', [ids[1]]))[0].s, 'draft', 'второй черновик ждёт решения владельца');
  assert.equal(await approveListing(ids[0], adm.user.id), true); assert.equal((await rows('SELECT status::text s FROM listings WHERE id=$1', [ids[0]]))[0].s, 'active');
});

test('P4: на неподтверждённый номер передать нельзя никак (accept_unverified не существует); заблокированный аккаунт — нет', async () => {
  const pid = (await prospect()).json().id; const d = uuid(40);
  await call('POST', `/api/admin/prospects/${pid}/listings`, body(d, [await photo(d, 50)]));
  const manual = await manualUser('+7 700 123 45 67');
  let r = await call('POST', `/api/admin/prospects/${pid}/transfer`, { user_id: manual }); assert.equal(r.statusCode, 409); assert.equal(r.json().error, 'unverified_phone');
  r = await call('POST', `/api/admin/prospects/${pid}/transfer`, { user_id: manual, accept_unverified: true }); assert.equal(r.statusCode, 422, 'лишнее поле отвергается, обхода нет');
  assert.equal((await rows('SELECT owner_id FROM listings WHERE prospect_id=$1', [pid]))[0].owner_id, null, 'ничего не передано');
  assert.equal((await rows(`SELECT status FROM landlord_prospects WHERE id=$1`, [pid]))[0].status, 'active');
  const p2 = (await prospect('+7 701 555 66 77')).json().id; const blocked = await verifiedUser('+77015556677'); await q('UPDATE users SET is_blocked=true WHERE id=$1', [blocked]);
  assert.equal((await call('POST', `/api/admin/prospects/${p2}/transfer`, { user_id: blocked })).statusCode, 403);
});

test('W: веб-страница админа: только cookie-сессия admin + CSRF; полный путь карточка → фото → черновик → передача', async () => {
  const base = '/api/web/admin';
  const session = await createSession(adm.user.id, { method: 'telegram_bot' });
  const csrf = { origin: 'https://taxirent.test', 'x-taxirent-client': 'web' };
  const h = { cookie: `tr_at=${session.accessToken}`, ...csrf };
  const web = (method: string, url: string, payload?: any, headers: Record<string, string> = h) => app.inject({ method: method as any, url, headers, payload });
  assert.equal((await web('GET', `${base}/prospects`, undefined, {})).statusCode, 401, 'без сессии');
  const plain = await upsertTelegramUser({ id: ++tg, username: 'p' + tg, name: 'Plain' }); const ps = await createSession(plain.id, { method: 'telegram_bot' });
  assert.equal((await web('GET', `${base}/prospects`, undefined, { cookie: `tr_at=${ps.accessToken}` })).statusCode, 403, 'не админ');
  assert.equal((await web('POST', `${base}/prospects`, { kind: 'private', name: 'X', phone: '+77001234567', consent_note: 'устно' }, { cookie: h.cookie })).statusCode, 403, 'без CSRF');
  let r = await web('POST', `${base}/prospects`, { kind: 'private', name: 'Ербол', city: 'almaty', phone: '+7 700 999 88 77', consent_note: 'согласие по телефону' }); assert.equal(r.statusCode, 201, r.body); const pid = r.json().id;
  assert.equal((await web('POST', `${base}/prospects`, { kind: 'private', name: 'Ещё', phone: '+7 700 999 88 77', consent_note: 'повтор' })).statusCode, 409, 'дубль номера');
  const d = uuid(90);
  const up = await app.inject({ method: 'POST', url: `${base}/staged-photos?draft=${d}`, headers: { ...h, 'content-type': 'image/jpeg' }, payload: await img(33) }); assert.equal(up.statusCode, 201, up.body);
  r = await web('POST', `${base}/prospects/${pid}/listings`, body(d, [up.json().photo.id])); assert.equal(r.statusCode, 201, r.body);
  assert.equal((await web('POST', `${base}/prospects/${pid}/listings`, body(d, [up.json().photo.id]))).statusCode, 200, 'повтор того же черновика не создаёт второй');
  const list = (await web('GET', `${base}/prospects`)).json().items.find((x: any) => x.id === pid); assert.equal(list.cars, 1); assert.equal(list.status_label, 'Ожидает регистрации');
  const manual = await manualUser('+7 700 999 88 77');
  assert.equal((await web('POST', `${base}/prospects/${pid}/transfer`, { user_id: manual })).statusCode, 409, 'номер не подтверждён');
  const ok = await verifiedUser('+77009998877');
  assert.equal((await web('GET', `${base}/prospects/${pid}`)).json().candidates.find((c: any) => c.user_id === ok).phone_verified, true);
  r = await web('POST', `${base}/prospects/${pid}/transfer`, { user_id: ok }); assert.equal(r.statusCode, 200, r.body);
  assert.equal((await rows('SELECT owner_id::int o FROM listings WHERE prospect_id=$1', [pid]))[0].o, ok);
  assert.equal((await web('GET', `${base}/prospects?status=linked`)).json().items[0].status_label, 'Подключён');
});

test('P5: зарегистрированный арендодатель: черновик на его аккаунте; админ правит без модерации; владелец подтверждает; чужой не может', async () => {
  const owner = await verifiedUser('+77003330011'); const other = await verifiedUser('+77003330022');
  const d = uuid(60); const ids = [await photo(d, 20)];
  const r = await call('POST', `/api/admin/users/${owner}/draft-listings`, body(d, ids)); assert.equal(r.statusCode, 201, r.body); const lid = r.json().id;
  assert.equal((await rows('SELECT owner_id, status::text s, contact_phone FROM listings WHERE id=$1', [lid]))[0].s, 'draft');
  assert.equal((await rows(`SELECT count(*)::int n FROM user_roles WHERE role='landlord' AND user_id=$1`, [owner]))[0].n, 0);
  const ph = (await rows('SELECT id FROM photos WHERE listing_id=$1', [lid])).map((x) => Number(x.id));
  const e = await call('PATCH', `/api/admin/draft-listings/${lid}`, { ...ebody(uuid(61), ph), price_day: 31000 }); assert.equal(e.statusCode, 200, e.body);
  assert.equal(e.json().moderation, 'none'); assert.equal((await rows('SELECT price_day, status::text s FROM listings WHERE id=$1', [lid]))[0].s, 'draft');
  assert.equal((await rows(`SELECT count(*)::int n FROM audit_log WHERE action='draft.edit'`))[0].n, 1);
  await assert.rejects(submitDraft(other, lid, { acceptTerms: true }), (er: any) => er.code === 'notfound');
  const stale = await rows(`SELECT md5(concat_ws('|', l.status::text, coalesce(l.price_day::text,'~'), coalesce(l.price_week::text,'~'), coalesce(l.price_month::text,'~'), l.updated_at::text)) v FROM listings l WHERE id=$1`, [lid]);
  await assert.rejects(submitDraft(owner, lid, { acceptTerms: true, expectedVersion: 'f'.repeat(32) }), (er: any) => er.code === 'stale');
  assert.equal((await submitDraft(owner, lid, { acceptTerms: true, expectedVersion: stale[0].v })).changed, true);
  assert.equal((await rows('SELECT status::text s FROM listings WHERE id=$1', [lid]))[0].s, 'pending');
  // после отправки админ черновик больше не меняет и не удаляет
  assert.equal((await call('PATCH', `/api/admin/draft-listings/${lid}`, ebody(uuid(62), ph))).statusCode, 404);
  assert.equal((await call('DELETE', `/api/admin/draft-listings/${lid}`)).statusCode, 409);
  // без фото отправить нельзя
  const d2 = uuid(63); const l2 = (await call('POST', `/api/admin/users/${owner}/draft-listings`, body(d2, []))).json().id;
  await assert.rejects(submitDraft(owner, l2, { acceptTerms: true }), (er: any) => er.code === 'photos_required');
});

test('P6: список карточек: счётчики и статусы; архив только пустой карточки; удаление черновика', async () => {
  const pid = (await prospect()).json().id; const d = uuid(70);
  const l = (await call('POST', `/api/admin/prospects/${pid}/listings`, body(d, [await photo(d, 40)]))).json().id;
  await call('POST', `/api/admin/prospects/${pid}/listings`, body(uuid(71), []));
  const list = (await call('GET', '/api/admin/prospects')).json().items[0];
  assert.equal(list.cars, 2); assert.equal(list.drafts, 2); assert.equal(list.status, 'active'); assert.equal(list.status_label, 'Ожидает регистрации');
  assert.equal((await call('POST', `/api/admin/prospects/${pid}/archive`)).statusCode, 409, 'с черновиками не архивируется');
  assert.equal((await call('DELETE', `/api/admin/draft-listings/${l}`)).statusCode, 200);
  const other = (await rows('SELECT id FROM listings'))[0].id;
  assert.equal((await call('DELETE', `/api/admin/draft-listings/${other}`)).statusCode, 200);
  assert.equal((await call('POST', `/api/admin/prospects/${pid}/archive`)).statusCode, 200);
  assert.equal((await prospect()).statusCode, 201, 'после архива номер можно использовать снова');
  const patch = await call('PATCH', `/api/admin/prospects/${pid}`, { name: 'x' }); assert.equal(patch.statusCode, 409, 'архивную не правим');
});
