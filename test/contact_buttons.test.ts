import './env.js';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pool, q } from '../src/db.js';
import { buildServer } from '../src/api/server.js';
import { createCarListing, createVisit, upsertTelegramUser } from '../src/services/listings.js';
import { approveListing, blockListing } from '../src/services/moderation.js';
// @ts-ignore — клиентский ES-модуль сайта (без типов), его же грузит браузер
import { createContactAction, safeContactUrl, contactErrorMessage, contactNavUrl, WA_TEXT } from '../site/assets/js/contact.js';
import { car, makeAdmin, resetDb } from './helpers.js';

const PHONE = '+77019990011', DIG = '77019990011', TG = 'owner_priv_tg';
const app = buildServer();
let admin: any, owner: any;
const post = (id: number, body: any) => app.inject({ method: 'POST', url: `/api/listings/${id}/contact`, payload: body });
const events = async (id: number) => (await q('SELECT count(*)::int n FROM contact_events WHERE listing_id=$1', [id]))[0].n as number;
const mk = async (over: any = {}, approve = true) => {
  const id = await createCarListing(owner.id, car({ contactPhone: PHONE, contactTelegram: TG, ...over }));
  if (approve) await approveListing(id, admin.user.id);
  return id;
};

before(async () => { await resetDb(); admin = await makeAdmin(); owner = await upsertTelegramUser({ id: 950001, username: 'own_c' }); });
after(async () => { await app.close(); await pool.end(); });

// ---------- клиентская логика (тот же модуль, что работает в браузере) ----------

const apiErr = (status: number) => Object.assign(new Error('x +77019990011 owner_priv_tg'), { status });
function harness(fetchContact: (k: string) => Promise<any>, cooldownMs = 20) {
  const log: any = { nav: [] as string[], fetch: 0, errors: [] as string[], starts: 0, ends: [] as boolean[], navigated: 0 };
  const run = createContactAction({
    fetchContact: async (k: string) => { log.fetch++; return fetchContact(k); },
    navigate: (u: string) => log.nav.push(u),
    onStart: () => log.starts++, onEnd: (ok: boolean) => log.ends.push(ok), onError: (m: string) => log.errors.push(m), onNavigated: () => log.navigated++, cooldownMs,
  });
  return { run, log };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('один клик — один запрос и ровно одна навигация; быстрые повторные клики игнорируются', async () => {
  const { run, log } = harness(async () => { await sleep(10); return { url: `https://wa.me/${DIG}` }; });
  const rs = await Promise.all([run('whatsapp'), run('whatsapp'), run('telegram'), run('call')]);
  assert.deepEqual(rs, [true, false, false, false]);
  assert.equal(log.fetch, 1);
  assert.deepEqual(log.nav, [`https://wa.me/${DIG}`]);
  assert.equal(log.navigated, 1);
  assert.equal(await run('whatsapp'), false, 'в паузе после перехода клик по-прежнему игнорируется');
  await sleep(40);
  assert.deepEqual(log.ends, [true]);
  assert.equal(await run('whatsapp'), true, 'после паузы можно снова');
  assert.equal(log.nav.length, 2);
});

test('ошибки 404 / 429 / сеть: нет навигации, понятный текст без контактов, кнопки сразу доступны, следующая попытка работает', async () => {
  for (const [status, re] of [[404, /недоступен/], [429, /Слишком много/], [0, /Не удалось получить/], [500, /Не удалось получить/]] as const) {
    let fail = true;
    const { run, log } = harness(async () => { if (fail) throw apiErr(status); return { url: `tel:+${DIG}` }; });
    assert.equal(await run('call'), false);
    assert.equal(log.nav.length, 0);
    assert.match(log.errors[0], re);
    assert.doesNotMatch(log.errors[0], /7701999|owner_priv|tel:|wa\.me|t\.me/);
    assert.deepEqual(log.ends, [false], 'кнопки восстановлены сразу');
    fail = false;
    assert.equal(await run('call'), true, 'после ошибки можно нажать снова');
    assert.deepEqual(log.nav, [`tel:+${DIG}`]);
  }
  assert.doesNotMatch(contactErrorMessage(apiErr(0)), /owner_priv|7701999/);
  assert.match(contactErrorMessage(undefined), /Не удалось/);
});

test('адреса перехода: только tel:+цифры, https://wa.me/цифры, https://t.me/username', () => {
  assert.equal(safeContactUrl('call', 'tel:+77019990011'), 'tel:+77019990011');
  assert.equal(safeContactUrl('whatsapp', 'https://wa.me/77019990011'), 'https://wa.me/77019990011');
  assert.equal(safeContactUrl('telegram', 'https://t.me/owner_priv_tg'), 'https://t.me/owner_priv_tg');
  const bad: [string, any][] = [
    ['call', 'javascript:alert(1)'], ['call', 'tel:+7701abc'], ['call', 'tel:77019990011'], ['call', 'tel:+7701999001122334455'], ['call', 'https://wa.me/77019990011'],
    ['whatsapp', 'http://wa.me/77019990011'], ['whatsapp', 'https://wa.me.evil.com/77019990011'], ['whatsapp', 'https://evil.com/wa.me/77019990011'], ['whatsapp', 'https://wa.me/77019990011?text=x'],
    ['telegram', 'https://t.me/a/b'], ['telegram', 'https://t.me/abcd'], ['telegram', 'https://t.me/owner?start=1'], ['telegram', 'data:text/html,x'], ['telegram', '//t.me/owner_priv_tg'],
    ['telegram', null], ['telegram', undefined], ['telegram', 42], ['sms', 'sms:+77019990011'],
  ];
  for (const [k, u] of bad) assert.equal(safeContactUrl(k, u), null, `${k} ${u}`);
});

test('ответ сервера с недопустимым адресом не приводит к навигации', async () => {
  for (const url of ['javascript:alert(1)', 'https://evil.example/x', undefined, '']) {
    const { run, log } = harness(async () => ({ url }));
    assert.equal(await run('whatsapp'), false);
    assert.equal(log.nav.length, 0);
    assert.equal(log.errors.length, 1);
  }
});

test('car.js: нет window.open (источник двойной навигации), навигация одна — location.assign; контактов в статике нет', () => {
  const js = readFileSync(new URL('../site/assets/js/car.js', import.meta.url), 'utf8').replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(js, /window\.open|[^A-Za-z.]open\(/);
  assert.equal((js.match(/location\.assign\(/g) ?? []).length, 1);
  assert.doesNotMatch(js, /location\.href\s*=/);
  assert.match(js, /createContactAction/);
  const html = readFileSync(new URL('../site/car/index.html', import.meta.url), 'utf8').replace(/<p class="ftr-contacts">.*?<\/p>/s, '');   // контакты самой платформы в подвале разрешены
  assert.doesNotMatch(html, /tel:|wa\.me|\+7\d{9}/);
  assert.deepEqual([...html.matchAll(/t\.me\/([A-Za-z0-9_]+)/g)].map((m) => m[1]).filter((u) => u !== "TaxiRent_kz_bot" && u !== "TaxiRent_kz"), [], "в HTML только бот и канал платформы (контактов владельцев нет)");
});

// ---------- сервер: приватность и статистика ----------

test('до запроса контакта телефон и username не выдаются ни в карточке, ни в списке (только флаги)', async () => {
  const id = await mk();
  const one = await app.inject({ url: `/api/listings/${id}` });
  const list = await app.inject({ url: '/api/listings' });
  for (const r of [one, list]) {
    assert.equal(r.statusCode, 200);
    assert.doesNotMatch(r.body, /7701999|owner_priv_tg|tel:|wa\.me|t\.me/);
  }
  assert.deepEqual(one.json().contacts, { call: true, whatsapp: true, telegram: true });
  assert.equal(await events(id), 0, 'просмотр карточки событий контактов не создаёт');
});

test('одно обращение — одно событие contact_events; адреса точные', async () => {
  const id = await mk();
  const r = await post(id, { kind: 'call' });
  assert.equal(r.json().url, `tel:+${DIG}`);
  assert.equal(await events(id), 1);
  assert.equal((await post(id, { kind: 'whatsapp' })).json().url, `https://wa.me/${DIG}`);
  assert.equal((await post(id, { kind: 'telegram' })).json().url, `https://t.me/${TG}`);
  assert.equal(await events(id), 3);
});

test('снятые (archived), заблокированные, занятые, на паузе и ожидающие объявления контакты не выдают и событий не пишут', async () => {
  const blocked = await mk(); await blockListing(blocked, admin.user.id, 'test');
  const pending = await mk({}, false);
  const rented = await mk(); await q(`UPDATE listings SET status='rented' WHERE id=$1`, [rented]);
  const paused = await mk(); await q(`UPDATE listings SET status='paused' WHERE id=$1`, [paused]);
  const archived = await mk(); await q(`UPDATE listings SET status='archived' WHERE id=$1`, [archived]);
  for (const id of [blocked, pending, rented, paused, archived]) {
    const r = await post(id, { kind: 'call' });
    assert.equal(r.statusCode, 404, `status ${id}`);
    assert.doesNotMatch(r.body, /7701999|owner_priv|tel:|wa\.me|t\.me/);
    assert.equal(await events(id), 0);
  }
  assert.equal((await post(999999, { kind: 'call' })).statusCode, 404);
});

test('некорректные контакты владельца: переход не выдаётся, флаг в карточке false, события нет', async () => {
  const id = await mk({ contactPhone: '123', contactTelegram: 'a/b?x=1' });
  const l = (await app.inject({ url: `/api/listings/${id}` })).json();
  assert.deepEqual(l.contacts, { call: false, whatsapp: false, telegram: false });
  for (const kind of ['call', 'whatsapp', 'telegram']) assert.equal((await post(id, { kind })).statusCode, 404);
  assert.equal(await events(id), 0);
  const only = await mk({ contactPhone: undefined, contactTelegram: '@valid_user' });
  const o = (await app.inject({ url: `/api/listings/${only}` })).json();
  assert.deepEqual(o.contacts, { call: false, whatsapp: false, telegram: true });
  assert.equal((await post(only, { kind: 'call' })).statusCode, 404);
  assert.equal((await post(only, { kind: 'telegram' })).json().url, 'https://t.me/valid_user');
});

test('вид связи и тело запроса: чужое значение отклоняется без события и без утечки в ошибке', async () => {
  const id = await mk();
  for (const body of [{ kind: 'sms' }, {}, { kind: 'call', visitId: 'not-a-uuid' }, { kind: ['call'] }]) {
    const r = await post(id, body);
    assert.ok(r.statusCode === 400 || r.statusCode === 404, JSON.stringify(body));
    assert.doesNotMatch(r.body, /7701999|owner_priv/);
  }
  assert.equal(await events(id), 0);
});

test('visit_id: существующий сохраняется, неизвестный UUID не ломает выдачу (событие без визита)', async () => {
  const id = await mk();
  const visit = await createVisit({ utm_source: 'tg' });
  assert.equal((await post(id, { kind: 'call', visitId: visit })).statusCode, 200);
  assert.equal((await post(id, { kind: 'call', visitId: '11111111-1111-4111-8111-111111111111' })).statusCode, 200);
  const rows = await q('SELECT visit_id FROM contact_events WHERE listing_id=$1 ORDER BY id', [id]);
  assert.equal(rows[0].visit_id, visit);
  assert.equal(rows[1].visit_id, null);
});

test('лимит запросов контакта срабатывает (429), события сверх лимита не пишутся', async () => {
  const id = await mk();
  const codes: number[] = [];
  for (let i = 0; i < 25; i++) codes.push((await post(id, { kind: 'call' })).statusCode);
  assert.ok(codes.includes(429), 'после 20 обращений за окно — 429');
  assert.equal(await events(id), codes.filter((c) => c === 200).length);
  assert.ok((await events(id)) <= 20);
});

test('WhatsApp: готовый текст подставляется в адрес перехода, остальные адреса не меняются', () => {
  const u = contactNavUrl('https://wa.me/77019990011');
  assert.equal(u, 'https://wa.me/77019990011?text=' + encodeURIComponent('Здравствуйте! Я пишу с сайта TaxiRent. Ваш автомобиль ещё доступен для аренды?'));
  assert.equal(new URL(u).searchParams.get('text'), WA_TEXT);
  assert.equal(contactNavUrl('https://t.me/taxirent_kz'), 'https://t.me/taxirent_kz');
  assert.equal(contactNavUrl('tel:+77019990011'), 'tel:+77019990011');
});
