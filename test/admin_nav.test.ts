import './env.js';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { pool } from '../src/db.js';
import { config } from '../src/config.js';
import { buildServer } from '../src/api/server.js';
import { upsertTelegramUser } from '../src/services/listings.js';
import { createSession } from '../src/services/sessions.js';
import { makeAdmin, resetDb } from './helpers.js';

config.botToken = '123456:FAKE_TOKEN_FOR_TESTS';
const app = buildServer();
const site = (f: string) => readFileSync(new URL('../site/' + f, import.meta.url), 'utf8');
before(async () => { await resetDb(); });
after(async () => { await app.close(); await pool.end(); });

test('сессия: флаг admin только у администратора (только подсказка интерфейса)', async () => {
  const adm = await makeAdmin();
  const a = await createSession(adm.user.id, { method: 'telegram_bot' });
  const u = await upsertTelegramUser({ id: 9_900_001, username: 'plainnav', name: 'Plain' });
  const p = await createSession(u.id, { method: 'telegram_bot' });
  const get = (t: string) => app.inject({ method: 'GET', url: '/api/web/session', headers: { cookie: `tr_at=${t}` } });
  assert.equal((await get(a.accessToken)).json().user.admin, true);
  assert.equal((await get(p.accessToken)).json().user.admin, false);
});

test('меню аватара: пункты админа показываются только при admin===true, порядок и ссылки', () => {
  const js = site('assets/js/auth.js');
  assert.match(js, /auth\.user\.admin === true/);
  const order = ['Панель управления', 'Арендодатели', 'Объявления', 'Модерация'].map((t) => js.indexOf(`text: '${t}'`));
  assert.ok(order.every((i) => i > 0) && [...order].sort((x, y) => x - y).join() === order.join(), 'порядок пунктов');
  for (const href of ['/admin/', '/admin/landlords/', '/cars/', 'https://t.me/TaxiRent_kz_bot']) assert.ok(js.includes(`href: '${href}'`), href);
  assert.ok(js.indexOf("'Личный кабинет'") < js.indexOf('adminLinks().map') && js.indexOf('adminLinks().map') < js.indexOf("'Выйти'"), 'Личный кабинет → разделы → Выйти');
});

test('админ-страницы: общая навигация подключена, noindex, без innerHTML; ссылки ведут на существующие страницы', () => {
  for (const f of ['admin/index.html', 'admin/landlords/index.html', 'admin/whatsapp/index.html']) {
    const h = site(f);
    assert.match(h, /id="adm-nav"/, f); assert.match(h, /admin-nav\.js/, f); assert.match(h, /name="robots" content="noindex/, f);
  }
  const nav = site('assets/js/admin-nav.js'); assert.doesNotMatch(nav, /innerHTML|eval\(|document\.write/);
  assert.doesNotMatch(nav + site('admin/index.html') + site('assets/js/auth.js'), /admin\/whatsapp/i, 'WhatsApp в панели и меню не показывается');
  for (const m of site('admin/index.html').matchAll(/href="(\/[^"]*)"/g)) { const p = m[1]; if (p === '/account/') continue; assert.ok(existsSync(new URL('../site' + (p.endsWith('/') ? p + 'index.html' : p), import.meta.url)), p); }
});
