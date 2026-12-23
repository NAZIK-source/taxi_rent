import './env.js';
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { resetDb, car } from './helpers.js';
import { pool, q } from '../src/db.js';
import { config } from '../src/config.js';
import { createSpecialListing, updateSpecialListing, listOwnSpecial, NewSpecialListing } from '../src/services/specialListings.js';
import { createCarListing, getContactLink, getListing, getMeta, getPhoto, searchListings, SearchParams, upsertTelegramUser, listByOwner, ownerCounts } from '../src/services/listings.js';
import { approveListing, listPending } from '../src/services/moderation.js';
import { evaluate, loadSubject } from '../src/services/automod.js';
import { notifyAdmins } from '../src/bot/moderationNotice.js';
import { makeAdmin } from './helpers.js';
import { recordEvents } from '../src/services/listingEvents.js';

const crane = (o: object = {}) => ({ category: 'truck-crane' as const, make: 'XCMG', model: 'QY25K', year: 2020, citySlug: 'almaty', priceHour: 15000, priceShift: 100000, contactPhone: '+77010000001', specs: { capacityT: 25 }, ...o });
let owner = 0, admin = 0;
before(resetDb);
beforeEach(async () => {
  await resetDb();
  owner = (await upsertTelegramUser({ id: 1001, name: 'Владелец' })).id;
  admin = (await upsertTelegramUser({ id: 1002, name: 'Админ' })).id;
  config.specialPublic = false;
});
after(() => pool.end());

test('характеристики и тарифы проверяются по категории', () => {
  assert.equal(NewSpecialListing.safeParse(crane()).success, true);
  assert.equal(NewSpecialListing.safeParse(crane({ priceHour: undefined, priceShift: undefined })).success, false);
  assert.equal(NewSpecialListing.safeParse(crane({ specs: { bucketM3: 1 } })).success, false);
  assert.equal(NewSpecialListing.safeParse(crane({ priceMonth: 1 })).success, false);
});

test('спецтехника не попадает в такси; контакты и статистика закрыты до открытия раздела', async () => {
  const taxi = await createCarListing(owner, car());
  const { id } = await createSpecialListing(owner, crane(), { photoFileIds: ['f1'] });
  assert.equal((await q('SELECT section FROM listings WHERE id=$1', [id]))[0].section, 'special');
  assert.equal((await q('SELECT section FROM listings WHERE id=$1', [taxi]))[0].section, 'taxi');
  assert.equal((await listPending()).find((p: any) => Number(p.id) === id)?.category, 'Автокраны');
  await approveListing(taxi, admin); await approveListing(id, admin);
  assert.deepEqual((await searchListings(SearchParams.parse({}))).items.map((x: any) => Number(x.id)), [taxi]);
  assert.equal(await getListing(id), null);
  assert.equal((await getMeta()).makes.length, 1);
  assert.deepEqual((await listByOwner(owner)).map((x: any) => Number(x.id)), [taxi]);
  assert.equal((await ownerCounts(owner)).all, 1);
  assert.equal((await listOwnSpecial(owner)).length, 1);
  const photo = Number((await q('SELECT id FROM photos WHERE listing_id=$1', [id]))[0].id);
  const visitor = { ip: '10.0.0.1', userAgent: 'Mozilla/5.0 Test' };
  assert.equal(await getPhoto(photo), null);
  await assert.rejects(async () => { const r = await getContactLink(id, 'call', admin); if (!r) throw new Error('closed'); });
  assert.equal(await recordEvents('view', [id], visitor), 0);
  config.specialPublic = true;
  assert.ok(await getPhoto(photo));
  assert.equal(await recordEvents('view', [id], visitor), 1);
  assert.equal((await q('SELECT section FROM listing_events WHERE listing_id=$1', [id]))[0].section, 'special');
});

test('автомодерация: справочник авто не нужен, дубль и телефон в тексте ловятся; правка возвращает на проверку', async () => {
  const a = (await createSpecialListing(owner, crane(), { photoFileIds: ['f1'] })).id;
  assert.equal((await evaluate((await loadSubject(a))!)).decision, 'approve');
  const b = (await createSpecialListing(owner, crane(), { photoFileIds: ['f2'] })).id;
  assert.ok((await evaluate((await loadSubject(b))!)).reasons.some((r) => r.code === 'possible_duplicate'));
  await approveListing(a, admin);
  assert.equal(await updateSpecialListing(a, admin, crane()), false);
  assert.equal(await updateSpecialListing(a, owner, crane({ description: 'Звоните 87011234567' })), true);
  assert.equal((await q('SELECT status::text AS s FROM listings WHERE id=$1', [a]))[0].s, 'pending');
  assert.equal((await evaluate((await loadSubject(a))!)).decision, 'reject');
});

test('админ получает уведомление о спецтехнике с кнопками; в канал ничего не уходит', async () => {
  await makeAdmin();
  const { id } = await createSpecialListing(owner, crane(), { photoFileIds: ['f1'] });
  const sent: { m: string; args: any[] }[] = [];
  const api: any = new Proxy({}, { get: (_t, m: string) => async (...args: any[]) => { sent.push({ m, args }); return { message_id: 1 }; } });
  await notifyAdmins(api, id);
  assert.equal(sent.length, 1);
  assert.match(sent[0].args[2].caption, /Спецтехника: Автокраны[\s\S]*15000 ₸\/час/);
  assert.ok(sent[0].args[2].reply_markup);
});
