import './env.js';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pool, q } from '../src/db.js';
import { buildServer } from '../src/api/server.js';
import { createCarListing, upsertTelegramUser } from '../src/services/listings.js';
import { approveListing } from '../src/services/moderation.js';
import { approveCatalogRequest, normTerm, rejectCatalogRequest, searchCatalog } from '../src/services/carCatalog.js';
import { car, makeAdmin, resetDb } from './helpers.js';

const app = buildServer();
let owner: any, admin: any;
const get = (url: string, headers?: any) => app.inject({ url, headers }).then((r) => ({ status: r.statusCode, body: r.json() }));
const search = async (qs: string) => (await get(`/api/catalog/search?${qs}`)).body;

before(async () => {
  await resetDb();
  owner = await upsertTelegramUser({ id: 910001, username: 'cat_owner', name: 'Owner' });
  admin = await makeAdmin(910002);
});
after(async () => { await q(`DELETE FROM car_models WHERE slug LIKE 'testmake-%'`); await q(`DELETE FROM car_makes WHERE slug LIKE 'testmake%'`); await app.close(); await pool.end(); });

test('миграция и сид: достаточно марок и моделей, включая китайские; стабильные slug; генерация актуальна', async () => {
  const makes = (await q('SELECT count(*)::int n FROM car_makes'))[0].n, models = (await q('SELECT count(*)::int n FROM car_models'))[0].n;
  assert.ok(makes >= 80 && models >= 700, `${makes}/${models}`);
  for (const s of ['byd', 'chery', 'haval', 'geely', 'changan', 'jetour', 'exeed', 'omoda', 'jaecoo', 'tank', 'toyota', 'hyundai', 'lada']) assert.ok((await q('SELECT 1 FROM car_makes WHERE slug=$1', [s])).length, s);
  assert.equal((await q('SELECT slug FROM car_models WHERE slug=$1', ['toyota-camry'])).length, 1);
  // все модели привязаны к марке, дублей имён внутри марки нет (UNIQUE), термины не пустые
  assert.equal((await q('SELECT count(*)::int n FROM car_models d LEFT JOIN car_makes m ON m.id=d.make_id WHERE m.id IS NULL'))[0].n, 0);
  assert.equal((await q(`SELECT count(*)::int n FROM car_search_terms WHERE term_norm=''`))[0].n, 0);
  execFileSync('node', ['scripts/gen-car-catalog.mjs', '--check'], { cwd: process.cwd() });   // миграция соответствует сид-файлу
});

test('normTerm совпадает с генератором: ё→е, регистр, знаки', () => {
  assert.equal(normTerm('  Ёлка-Ё  Land_Cruiser '), 'елка е land cruiser');
  const t = (async () => (await q(`SELECT term_norm FROM car_search_terms WHERE term='Land Cruiser' AND kind='d' AND term_norm LIKE '% %' LIMIT 1`))[0]?.term_norm)();
  return t.then((v) => assert.equal(v, 'land cruiser'));
});

test('поиск: русские и английские названия, алиасы, слитное написание, опечатка', async () => {
  const names = async (qs: string, k: 'makes' | 'models') => (await search(qs))[k].map((x: any) => x.name_en);
  assert.equal((await names('q=тойота&kind=make', 'makes'))[0], 'Toyota');
  assert.equal((await names('q=toyo&kind=make', 'makes'))[0], 'Toyota');
  assert.equal((await names('q=Хендай&kind=make', 'makes'))[0], 'Hyundai');
  assert.equal((await names('q=мерс&kind=make', 'makes'))[0], 'Mercedes-Benz');
  assert.equal((await names('q=чери&kind=make', 'makes'))[0], 'Chery');
  assert.equal((await names('q=хавал&kind=make', 'makes'))[0], 'Haval');
  assert.equal((await names('q=Ёж&kind=make', 'makes')).length >= 0, true);
  const camry = (await search('q=камри&kind=model')).models[0];
  assert.equal(camry.name_en, 'Camry'); assert.equal(camry.make_slug, 'toyota');
  assert.equal((await names('q=landcruiser&kind=model&make=toyota', 'models'))[0], 'Land Cruiser');
  assert.ok((await names('q=прадо&kind=model&make=toyota', 'models')).includes('Land Cruiser Prado'));
  assert.ok((await names('q=camri&kind=model&make=toyota', 'models')).includes('Camry'), 'опечатка (триграммы)');
  assert.ok((await names('q=tiggo&kind=model&make=chery', 'models')).every((n: string) => n.startsWith('Tiggo')));
  assert.equal((await names('q=Camry&kind=model&make=kia', 'models')).length, 0, 'модель чужой марки не подсказывается');
});

test('выбор модели по марке и пустой запрос (популярные); неизвестная марка → 404', async () => {
  const m = await get('/api/catalog/makes/toyota/models');
  assert.equal(m.status, 200); assert.ok(m.body.items.length >= 20); assert.equal(m.body.items[0].make_slug, 'toyota');
  assert.equal((await get('/api/catalog/makes/nope-nope/models')).status, 404);
  const top = await get('/api/catalog/search?q=&kind=make&limit=5'); assert.equal(top.body.makes.length, 5);
  assert.equal((await get('/api/catalog/makes')).body.items.length >= 80, true);
  assert.equal((await get('/api/catalog/search?q=' + 'x'.repeat(200))).status, 400, 'слишком длинный запрос отклонён');
  assert.equal((await searchCatalog({ q: "'; DROP TABLE car_makes;--" })).makes.length, 0);
  assert.equal((await q('SELECT count(*)::int n FROM car_makes'))[0].n >= 80, true);
});

test('создание объявления: русский ввод приводится к справочнику, ссылки и канонические названия', async () => {
  const id = await createCarListing(owner.id, car({ make: 'Тойота', model: 'камри' }));
  const a = (await q('SELECT a.make, a.model, a.make_id, a.model_id, l.title, l.slug FROM car_attrs a JOIN listings l ON l.id=a.listing_id WHERE listing_id=$1', [id]))[0];
  assert.equal(a.make, 'Toyota'); assert.equal(a.model, 'Camry'); assert.ok(a.make_id && a.model_id);
  assert.equal(a.title, 'Toyota Camry 2021'); assert.equal(a.slug, 'toyota-camry-2021');
  assert.equal((await q('SELECT count(*)::int n FROM car_catalog_requests'))[0].n, 0, 'для известной модели заявки нет');
});

test('создание: id из справочника (клиент) проверяется на сервере; чужая модель/неактивная не принимаются', async () => {
  const mk = (await q(`SELECT id FROM car_makes WHERE slug='kia'`))[0].id, md = (await q(`SELECT id FROM car_models WHERE slug='kia-rio'`))[0].id;
  const id = await createCarListing(owner.id, car({ make: 'kia', model: 'rio', makeId: mk, modelId: md }));
  assert.deepEqual((await q('SELECT make, model, make_id, model_id FROM car_attrs WHERE listing_id=$1', [id]))[0], { make: 'Kia', model: 'Rio', make_id: mk, model_id: md });
  // modelId от другой марки игнорируется, берётся распознавание по тексту
  const camryId = (await q(`SELECT id FROM car_models WHERE slug='toyota-camry'`))[0].id;
  const id2 = await createCarListing(owner.id, car({ make: 'kia', model: 'rio', modelId: camryId }));
  assert.equal((await q('SELECT model FROM car_attrs WHERE listing_id=$1', [id2]))[0].model, 'Rio');
  const id3 = await createCarListing(owner.id, car({ make: 'kia', model: 'rio', makeId: 99999999, modelId: 99999999 }));
  assert.equal((await q('SELECT make_id FROM car_attrs WHERE listing_id=$1', [id3]))[0].make_id, mk);
});

test('несовместимость исключена: неизвестные марка/модель сохраняются текстом, создаётся ОДНА открытая заявка', async () => {
  const id = await createCarListing(owner.id, car({ make: 'testmake', model: 'xyz one' }));
  const id2 = await createCarListing(owner.id, car({ make: 'TESTMAKE', model: 'Xyz One' }));
  const a = (await q('SELECT make, model, make_id, model_id FROM car_attrs WHERE listing_id=$1', [id]))[0];
  assert.deepEqual(a, { make: 'Testmake', model: 'Xyz One', make_id: null, model_id: null });
  const reqs = await q(`SELECT * FROM car_catalog_requests WHERE status='pending' AND lower(make_text)='testmake'`);
  assert.equal(reqs.length, 1, 'дубль заявки не создаётся'); assert.equal(reqs[0].listing_id, id); assert.ok(id2);
  // известная марка, неизвестная модель
  const id3 = await createCarListing(owner.id, car({ make: 'toyota', model: 'zzmodel' }));
  const r3 = (await q(`SELECT make_id FROM car_catalog_requests WHERE listing_id=$1`, [id3]))[0];
  assert.equal(r3.make_id, (await q(`SELECT id FROM car_makes WHERE slug='toyota'`))[0].id);
  assert.equal((await q('SELECT make_id, model_id FROM car_attrs WHERE listing_id=$1', [id3]))[0].model_id, null);
});

test('модерация заявок: только персонал; одобрение создаёт марку и модель, привязывает объявления, пишет аудит; повтор — 404', async () => {
  const pending = await get('/api/admin/catalog/requests', admin.headers);
  assert.equal(pending.status, 200);
  const req = pending.body.items.find((r: any) => r.make_text.toLowerCase() === 'testmake');
  assert.ok(req && req.listings === 2, JSON.stringify(req));
  assert.equal((await app.inject({ url: '/api/admin/catalog/requests' })).statusCode, 401);
  const ok = await app.inject({ method: 'POST', url: `/api/admin/catalog/requests/${req.id}/approve`, headers: admin.headers, payload: { makeNameEn: 'Testmake', modelNameEn: 'Xyz One', modelNameRu: 'Икс Уан' } });
  assert.equal(ok.statusCode, 200); assert.equal(ok.json().linked, 2);
  assert.equal((await q(`SELECT count(*)::int n FROM car_attrs WHERE make_id IS NOT NULL AND model_id IS NOT NULL AND make='Testmake'`))[0].n, 2);
  assert.equal((await app.inject({ method: 'POST', url: `/api/admin/catalog/requests/${req.id}/approve`, headers: admin.headers, payload: {} })).statusCode, 404);
  assert.equal((await q(`SELECT count(*)::int n FROM audit_log WHERE action='catalog_approve' AND entity_id=$1`, [req.id]))[0].n, 1);
  assert.equal((await search('q=икс уан&kind=model')).models[0].name_en, 'Xyz One', 'после одобрения модель ищется по-русски');
  // следующее объявление с этой моделью — без новой заявки
  const id = await createCarListing(owner.id, car({ make: 'testmake', model: 'xyz one' }));
  assert.ok((await q('SELECT model_id FROM car_attrs WHERE listing_id=$1', [id]))[0].model_id);
  assert.equal((await q(`SELECT count(*)::int n FROM car_catalog_requests WHERE listing_id=$1`, [id]))[0].n, 0);
  // отклонение
  const id4 = await createCarListing(owner.id, car({ make: 'junkbrand', model: 'junk' }));
  const r4 = (await q(`SELECT id FROM car_catalog_requests WHERE listing_id=$1`, [id4]))[0].id;
  assert.equal((await app.inject({ method: 'POST', url: `/api/admin/catalog/requests/${r4}/reject`, headers: admin.headers, payload: { reason: 'не автомобиль' } })).statusCode, 200);
  assert.equal(await rejectCatalogRequest(r4, admin.user.id, 'x'), false);
  assert.equal(await approveCatalogRequest(r4, admin.user.id), null);
  assert.equal((await q('SELECT make FROM car_attrs WHERE listing_id=$1', [id4]))[0].make, 'Junkbrand', 'объявление не пострадало');
});

test('фильтр каталога: справочные id и текст находят и новые, и старые (непривязанные) объявления', async () => {
  const legacy = await createCarListing(owner.id, car({ make: 'toyota', model: 'camry' }));
  await q('UPDATE car_attrs SET make_id=NULL, model_id=NULL, make=$2, model=$3 WHERE listing_id=$1', [legacy, 'Toyota', 'Camry']);   // имитация объявления до справочника
  const fresh = await createCarListing(owner.id, car({ make: 'тойота', model: 'камри' }));
  await approveListing(legacy, admin.user.id); await approveListing(fresh, admin.user.id);
  const ids = async (qs: string) => (await get(`/api/listings?limit=50&${qs}`)).body.items.map((i: any) => i.id);
  const byText = await ids('make=Toyota&model=cam'); assert.ok(byText.includes(legacy) && byText.includes(fresh));
  const ruMake = await ids('make=' + encodeURIComponent('Тойота') + '&model=Camry'); assert.ok(ruMake.includes(legacy) && ruMake.includes(fresh), 'русская марка находит и старые объявления');
  const mk = (await q(`SELECT id FROM car_makes WHERE slug='toyota'`))[0].id, md = (await q(`SELECT id FROM car_models WHERE slug='toyota-camry'`))[0].id;
  const byId = await ids(`makeId=${mk}&modelId=${md}`); assert.ok(byId.includes(fresh) && !byId.includes(legacy), 'по id — только привязанные');
  assert.ok(!(await ids('make=Kia')).includes(fresh));
});

test('привязка существующих объявлений в миграции (SQL): точное совпадение, несовпавшее остаётся текстом', async () => {
  const sql = readFileSync('db/migrations/013_car_catalog.sql', 'utf8'); const tail = sql.slice(sql.indexOf('-- Привязка существующих'));
  const a = await createCarListing(owner.id, car({ make: 'kia', model: 'rio' })), b = await createCarListing(owner.id, car({ make: 'qqqq', model: 'wwww' }));
  await q(`UPDATE car_attrs SET make_id=NULL, model_id=NULL, make='Хендай', model='Солярис' WHERE listing_id=$1`, [a]);
  await q(tail);
  const ra = (await q('SELECT make_id, model_id, make, model FROM car_attrs WHERE listing_id=$1', [a]))[0], rb = (await q('SELECT make_id, model_id FROM car_attrs WHERE listing_id=$1', [b]))[0];
  assert.ok(ra.make_id && ra.model_id && ra.make === 'Хендай' && ra.model === 'Солярис', 'ссылки проставлены, текст не изменён: ' + JSON.stringify(ra));
  assert.deepEqual(rb, { make_id: null, model_id: null });
});
