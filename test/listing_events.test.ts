import './env.js';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { pool, q } from '../src/db.js';
import { buildServer } from '../src/api/server.js';
import { createCarListing, getContactLink, upsertTelegramUser } from '../src/services/listings.js';
import { approveListing } from '../src/services/moderation.js';
import { recordEvents } from '../src/services/listingEvents.js';
import { car, makeAdmin, resetDb } from './helpers.js';

const app = buildServer();
let owner: any, other: any, admin: any, id: number;
const UA = 'Mozilla/5.0 (Linux; Android 14) Chrome/130';
const person = { ip: '10.0.0.1', userAgent: UA };
const rows = (type: string) => q<any>('SELECT * FROM listing_events WHERE type=$1 ORDER BY id', [type]);

before(async () => {
  await resetDb();
  owner = await upsertTelegramUser({ id: 910001, username: 'ev_owner', name: 'O' });
  other = await upsertTelegramUser({ id: 910002, username: 'ev_other', name: 'X' });
  admin = await makeAdmin();
  id = await createCarListing(owner.id, car({ citySlug: 'almaty', contactPhone: '+77010000000' }) as any);
  await approveListing(id, admin.user.id);
});
after(async () => { await app.close(); await pool.end(); });

test('боты, владелец и администратор не считаются', async () => {
  assert.equal(await recordEvents('view', [id], { ...person, userAgent: 'TelegramBot (like TwitterBot)' }), 0);
  assert.equal(await recordEvents('view', [id], { ...person, userId: owner.id }), 0);
  assert.equal(await recordEvents('view', [id], { ...person, userId: admin.user.id }), 0);
});

test('технический дубль отбрасывается, даже параллельный', async () => {
  const n = await Promise.all([1, 2, 3].map(() => recordEvents('view', [id, id], person)));
  assert.equal(n.reduce((a, b) => a + b), 1);
});

test('контакты: общие и уникальные за 30 минут', async () => {
  const click = () => getContactLink(id, { kind: 'whatsapp' }, null, person);
  const age = (min: number) => q(`UPDATE listing_events SET created_at = created_at - make_interval(mins => $1) WHERE type='contact'`, [min]);
  await click(); await age(1); await click(); await age(31); await click();
  assert.deepEqual((await rows('contact')).map((r) => r.is_unique), [true, false, true]);
});

test('бот: источник telegram, своё объявление не считается', async () => {
  await getContactLink(id, { kind: 'call' }, other.id);
  await getContactLink(id, { kind: 'call' }, owner.id);
  const t = (await rows('contact')).filter((r) => r.source === 'telegram');
  assert.equal(t.length, 1);
});

test('API: показы и клики пачкой, источник android, лишние поля и типы отклоняются', async () => {
  const post = (payload: object, ua = `${UA} TaxiRentApp/0.2.6`) => app.inject({ method: 'POST', url: '/api/events/catalog', headers: { 'user-agent': ua }, payload });
  assert.equal((await post({ type: 'impression', ids: [id, 999999] })).statusCode, 202);
  assert.equal((await post({ type: 'click', ids: [id] })).statusCode, 202);
  assert.equal((await post({ type: 'view', ids: [id] })).statusCode, 400);
  const [imp] = await rows('impression');
  assert.equal(imp.source, 'android');
  assert.equal(imp.section, 'taxi');
  assert.equal(Number(imp.owner_id), Number(owner.id));
  assert.equal((await rows('click')).length, 1);
});
