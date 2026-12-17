import './env.js';
import test, { after, afterEach, before } from 'node:test';
import assert from 'node:assert/strict';
import { pool, q } from '../src/db.js';
import { config } from '../src/config.js';
import { buildServer } from '../src/api/server.js';
import { confirmChallengeByBot } from '../src/services/telegramLogin.js';
import { archiveListing, createCarListing, upsertTelegramUser } from '../src/services/listings.js';
import { approveListing, blockListing, rejectListing } from '../src/services/moderation.js';
import { setLevelClockOffset as setAuthClockOffset, DAY_MS, LEVELS, LEVEL_CAPTION, levelNumber, ownerFacts } from '../src/services/levels.js';
import { car, makeAdmin, resetDb } from './helpers.js';

config.botToken = '123456:FAKE_TOKEN_FOR_TESTS'; config.botUsername = 'taxirent_test_bot';
const app = buildServer();
const ORIGIN = 'https://taxirent.test';
let ipn = 1, tgSeq = 9_950_000;

class Browser {
  jar = new Map<string, string>(); addr = `10.66.${Math.floor(ipn / 250)}.${(ipn++ % 250) + 1}`;
  async call(method: string, url: string, payload?: any) {
    const headers: Record<string, string> = { origin: ORIGIN, 'x-requested-with': 'taxirent-web', 'sec-fetch-site': 'same-origin' };
    const ck = [...this.jar.entries()].filter(([k]) => !(k === 'tr_rt' || k.startsWith('tr_pc_')) || url.startsWith('/api/web/auth')).map(([k, v]) => `${k}=${v}`).join('; '); if (ck) headers.cookie = ck;
    const r = await app.inject({ method: method as any, url, headers, payload: method === 'GET' ? undefined : (payload ?? {}), remoteAddress: this.addr });
    for (const c of ([] as string[]).concat(r.headers['set-cookie'] ?? [])) {
      const [kv, ...attrs] = c.split(';'); const i = kv.indexOf('='); const k = kv.slice(0, i), v = kv.slice(i + 1);
      if (attrs.some((a) => /^\s*Max-Age=0$/i.test(a)) || v === '') this.jar.delete(k); else this.jar.set(k, v);
    }
    return r;
  }
  async login(tg: number, name: string) {
    await upsertTelegramUser({ id: tg, username: 'u' + tg, name });
    const b = (await this.call('POST', '/api/web/auth/challenge')).json();
    assert.equal((await confirmChallengeByBot(b.challenge_id, tg, b.match_number)).result, 'confirmed');
    assert.equal((await this.call('POST', `/api/web/auth/challenge/${b.challenge_id}/poll`)).json().status, 'ok');
  }
}
async function owner(name = 'Иван Петров') {
  const tg = ++tgSeq; const br = new Browser(); await br.login(tg, name);
  const uid = (await q<{ user_id: number }>(`SELECT user_id FROM telegram_accounts WHERE tg_id=$1`, [String(tg)]))[0].user_id;
  return { br, uid };
}
const adminId = async () => (await makeAdmin()).user.id;
const lvlOf = async (br: Browser) => (await br.call('GET', '/api/web/me/profile')).json().level;
const publicOf = async (id: number) => (await app.inject({ method: 'GET', url: `/api/listings/${id}` })).json();

before(async () => { await resetDb(); });
afterEach(() => setAuthClockOffset(0));
after(async () => { await app.close(); await pool.end(); });

test('правила: границы 0, 29, 30, 89, 90 суток (чистая функция, точное время)', () => {
  const first = new Date('2026-01-01T00:00:00.000Z');
  const at = (ms: number) => new Date(first.getTime() + ms);
  const live = { firstPublishedAt: first, hasLive: true }, dead = { firstPublishedAt: first, hasLive: false };
  assert.equal(levelNumber({ firstPublishedAt: null, hasLive: false }, at(0)), 0, 'нет публикаций');
  assert.equal(levelNumber({ firstPublishedAt: null, hasLive: true }, at(0)), 0);
  assert.equal(levelNumber(live, at(0)), 1, '0 суток — Новичок');
  assert.equal(levelNumber(live, at(29 * DAY_MS)), 1, '29 суток');
  assert.equal(levelNumber(live, at(30 * DAY_MS - 1)), 1, '30 суток без миллисекунды');
  assert.equal(levelNumber(live, at(30 * DAY_MS)), 2, '30 суток ровно — Активный');
  assert.equal(levelNumber(live, at(89 * DAY_MS)), 2, '89 суток');
  assert.equal(levelNumber(live, at(90 * DAY_MS - 1)), 2);
  assert.equal(levelNumber(live, at(90 * DAY_MS)), 3, '90 суток ровно — Опытный');
  assert.equal(levelNumber(live, at(3650 * DAY_MS)), 3, 'уровни 4 и 5 не присваиваются');
  for (const d of [0, 29, 30, 89, 90, 400]) assert.equal(levelNumber(dead, at(d * DAY_MS)), 1, `без действующего объявления выше «Новичка» нельзя (${d})`);
  assert.deepEqual(LEVELS.filter((l) => !l.available).map((l) => l.n), [4, 5]);
});

test('кабинет: до первой публикации — «Пока нет публикаций» и пояснение; отклонённое и ожидающее стажа не дают', async () => {
  const a = await adminId();
  const { br, uid } = await owner();
  let l = await lvlOf(br);
  assert.equal(l.current, null); assert.equal(l.title, 'Пока нет публикаций'); assert.match(l.empty_hint, /первой одобренной публикации/); assert.equal(l.first_published_at, null);
  assert.equal(l.next.title, 'Новичок'); assert.ok(l.need.length === 1);
  const pend = await createCarListing(uid, car({ model: 'p' })); const rej = await createCarListing(uid, car({ model: 'r' })); await rejectListing(rej, a, 'нет');
  assert.equal((await lvlOf(br)).current, null, 'pending и rejected не дают стажа'); assert.equal((await ownerFacts([uid])).get(uid)!.firstPublishedAt, null);
  assert.equal((await br.call('GET', '/api/web/me/profile')).json().public_name, 'Иван', 'имя не подменяется уровнем');
  await approveListing(pend, a);
  l = await lvlOf(br); assert.equal(l.current.level, 1); assert.equal(l.current.title, 'Новичок'); assert.equal(l.note, null); assert.equal(l.empty_hint, null);
});

test('кабинет и публичная карточка: границы по управляемому времени, совпадение уровней, список уровней 1–5', async () => {
  const a = await adminId();
  const { br, uid } = await owner('Мария Сидорова');
  const id = await createCarListing(uid, car({ model: 'lv' })); await approveListing(id, a);
  const S = 5000;                                                                       // запас на разницу часов БД и процесса
  const cases: Array<[string, number, number]> = [['0 суток', 0, 1], ['29 суток', 29 * DAY_MS, 1], ['30 суток − 5 с', 30 * DAY_MS - S, 1], ['30 суток + 5 с', 30 * DAY_MS + S, 2], ['89 суток', 89 * DAY_MS, 2], ['90 суток − 5 с', 90 * DAY_MS - S, 2], ['90 суток + 5 с', 90 * DAY_MS + S, 3], ['400 суток', 400 * DAY_MS, 3]];
  for (const [name, off, want] of cases) {
    setAuthClockOffset(off);
    const l = await lvlOf(br); const pub = await publicOf(id);
    assert.equal(l.current.level, want, `кабинет: ${name}`); assert.equal(pub.owner_level.level, want, `публично: ${name}`);
    assert.equal(pub.owner_level.title, l.current.title, 'личная и публичная карточки совпадают');
    assert.equal(l.levels.length, 5); assert.deepEqual(l.levels.map((x: any) => x.title), ['Новичок', 'Активный', 'Опытный', 'Надёжный', 'Лидер']);
    assert.deepEqual(l.levels.slice(3).map((x: any) => x.state), ['unavailable', 'unavailable'], 'Надёжный и Лидер недоступны');
    assert.ok(pub.owner_level.level <= 3);
  }
  setAuthClockOffset(10 * DAY_MS); const l10 = await lvlOf(br);
  assert.equal(l10.next.title, 'Активный'); assert.ok(l10.need.some((x: string) => /осталось 20 дн\./.test(x)), l10.need.join('|'));
  setAuthClockOffset(60 * DAY_MS); const l60 = await lvlOf(br); assert.equal(l60.next.title, 'Опытный'); assert.ok(l60.need.some((x: string) => /осталось 30 дн\./.test(x)));
  setAuthClockOffset(100 * DAY_MS); const l100 = await lvlOf(br); assert.equal(l100.next.title, 'Надёжный'); assert.equal(l100.next.available, false); assert.match(l100.need.join(' '), /отзыв/);
  assert.equal(l100.caption, LEVEL_CAPTION); assert.equal(LEVEL_CAPTION, 'Уровень отражает стаж размещения. Отзывы водителей пока не учитываются.');
});

test('публичный API: только уровень (без внутренних ID, контактов, имён, статистики); без отдельного запроса на карточку', async () => {
  const a = await adminId();
  const { uid } = await owner('Секретное Имя');
  await q(`UPDATE users SET fleet_name='Бренд Авто', phone='+77015550000' WHERE id=$1`, [uid]);
  const id = await createCarListing(uid, car({ model: 'leak', contactPhone: '+77019990000' })); await approveListing(id, a);
  setAuthClockOffset(31 * DAY_MS);
  const pub = await publicOf(id);
  assert.deepEqual(Object.keys(pub.owner_level).sort(), ['caption', 'criteria', 'key', 'level', 'title']);
  const body = JSON.stringify(pub); for (const bad of ['owner_id', '77015550000', '77019990000', 'Секретное', 'first_published', 'has_live']) assert.ok(!body.includes(bad), bad);
  assert.equal(pub.owner_name, 'Бренд Авто');
  assert.match(pub.owner_level.criteria, /не менее 30 дней/);
  const list = (await app.inject({ method: 'GET', url: '/api/listings' })).json(); assert.ok(!JSON.stringify(list).includes('owner_level'), 'в каталоге уровни не добавляются (нет N запросов)');
  const facts = await ownerFacts([uid, uid, 999999]); assert.equal(facts.size, 2, 'одним запросом сразу для нескольких владельцев');
});

test('история: архив/блокировка сохраняют стаж, «Нет действующих объявлений»; возобновление учитывает прежнюю дату', async () => {
  const a = await adminId();
  const { br, uid } = await owner();
  const l1 = await createCarListing(uid, car({ model: 'h1' })); await approveListing(l1, a);
  const l2 = await createCarListing(uid, car({ model: 'h2' })); await approveListing(l2, a);
  setAuthClockOffset(95 * DAY_MS); assert.equal((await lvlOf(br)).current.level, 3);
  await archiveListing(l1, uid); await blockListing(l2, a, 'спам');
  const l = await lvlOf(br);
  assert.equal(l.current.level, 1, 'без действующих — не выше Новичка, история сохранена'); assert.equal(l.note, 'Нет действующих объявлений'); assert.ok(l.first_published_at);
  assert.ok(l.need.some((x: string) => x.startsWith('Необходимо хотя бы одно действующее объявление')), l.need.join('|'));
  assert.match(l.short, /нужно действующее объявление/);
  const all = JSON.stringify(l); assert.ok(!/Нужно есть/.test(all) && !/есть хотя бы одно объявление/.test(all), 'прежняя некорректная формулировка не должна встречаться');
  const l3 = await createCarListing(uid, car({ model: 'h3' })); assert.equal((await lvlOf(br)).current.level, 1, 'ожидающее модерации — ещё не действующее');
  await approveListing(l3, a);
  assert.equal((await lvlOf(br)).current.level, 3, 'возобновление: учитывается прежняя дата первой публикации');
  assert.equal((await publicOf(l3)).owner_level.level, 3);
});

test('published_at перезаписывается повторным одобрением — стаж берётся из минимума с audit_log; без audit (унаследованные данные) — из published_at', async () => {
  const a = await adminId();
  const { br, uid } = await owner();
  const id = await createCarListing(uid, car({ model: 'resub' })); await approveListing(id, a);
  await q(`UPDATE listings SET published_at = now() + interval '50 days' WHERE id=$1`, [id]);          // как после повторного одобрения: дата ушла вперёд
  setAuthClockOffset(40 * DAY_MS); assert.equal((await lvlOf(br)).current.level, 2, 'стаж не обнулён повторным одобрением');
  setAuthClockOffset(0);
  const { br: br2, uid: uid2 } = await owner();
  const id2 = await createCarListing(uid2, car({ model: 'legacy' })); await approveListing(id2, a);
  await q(`DELETE FROM audit_log WHERE entity='listing' AND entity_id=$1 AND action='approve'`, [id2]);
  await q(`UPDATE listings SET published_at = now() - interval '100 days' WHERE id=$1`, [id2]);
  assert.equal((await lvlOf(br2)).current.level, 3, 'унаследованное объявление: published_at');
});

test('профиль, имя, цена, статус, тип, просмотры и число машин не влияют на уровень; одна машина = парк', async () => {
  const a = await adminId();
  const solo = await owner('Один Авто'), fleet = await owner('Парк Владелец');
  const s1 = await createCarListing(solo.uid, car({ model: 's' })); await approveListing(s1, a);
  const fl: number[] = []; for (let i = 0; i < 6; i++) { const id = await createCarListing(fleet.uid, car({ model: 'f' + i })); await approveListing(id, a); fl.push(id); }
  for (const off of [0, 31 * DAY_MS, 91 * DAY_MS]) { setAuthClockOffset(off); assert.equal((await lvlOf(solo.br)).current.level, (await lvlOf(fleet.br)).current.level, `одна машина = парк (+${off / DAY_MS} д)`); }
  setAuthClockOffset(31 * DAY_MS); const before = (await lvlOf(solo.br)).current.level; assert.equal(before, 2);
  await solo.br.call('PUT', '/api/web/me/profile', { type: 'company', company_name: 'Новый Бренд', name: 'Контакт' });
  await solo.br.call('PUT', '/api/web/me/profile', { type: 'private', name: 'Другое Имя' });
  await q('UPDATE listings SET views=1000000, price_day=1 WHERE id=$1', [s1]);
  assert.equal((await lvlOf(solo.br)).current.level, before, 'профиль/просмотры/цена не меняют уровень');
  await q(`UPDATE users SET name='Zzz', fleet_name=NULL WHERE id=$1`, [fleet.uid]);
  assert.equal((await lvlOf(fleet.br)).current.level, 2);
  assert.equal((await solo.br.call('GET', '/api/web/me/profile')).json().initials, 'ДИ', 'инициалы остаются инициалами имени, уровень — отдельно');
});

test('уровни не влияют на выдачу, контакты и модерацию', async () => {
  const a = await adminId();
  const { uid } = await owner();
  const old = await createCarListing(uid, car({ model: 'oldie' })); await approveListing(old, a);
  const { uid: nuid } = await owner();
  const fresh = await createCarListing(nuid, car({ model: 'newbie' })); await approveListing(fresh, a);
  setAuthClockOffset(120 * DAY_MS);
  const ids = (await app.inject({ method: 'GET', url: '/api/listings?limit=50' })).json().items.map((x: any) => x.id);
  const all = ids as number[]; assert.ok(all.includes(old) && all.includes(fresh), 'оба в каталоге независимо от уровня');
  assert.equal((await publicOf(old)).contacts.call, (await publicOf(fresh)).contacts.call);
  const pend = await createCarListing(uid, car({ model: 'stillpending' })); assert.equal((await q('SELECT status::text s FROM listings WHERE id=$1', [pend]))[0].s, 'pending', 'у «Опытного» новое объявление всё равно на модерации');
});
