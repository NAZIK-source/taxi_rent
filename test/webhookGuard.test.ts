import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkForeignWebhook, maskUrl } from '../src/services/webhookGuard.js';

const api = (url?: string) => ({ getWebhookInfo: async () => ({ url }) });
const OWN = 'https://taxirent.kz/telegram/webhook';

test('webhook не задан — можно продолжать', async () => {
  assert.deepEqual(await checkForeignWebhook(api(''), OWN, false), { ok: true, existing: '', overwrite: false });
  assert.deepEqual(await checkForeignWebhook(api(undefined), OWN, false), { ok: true, existing: '', overwrite: false });
});
test('наш же адрес — перезапуск приложения разрешён', async () => {
  const r = await checkForeignWebhook(api(OWN), OWN, false);
  assert.equal(r.ok, true);
});
test('чужой webhook блокирует запуск, секреты в сообщении скрыты', async () => {
  const foreign = 'https://user:pass@old.example.kz:8443/hook/SECRET123?token=SECRET456';
  const r = await checkForeignWebhook(api(foreign), OWN, false);
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.match(r.reason, /old\.example\.kz:8443/);
    for (const s of ['SECRET123', 'SECRET456', 'user', 'pass', '/hook']) assert.ok(!r.reason.includes(s), `в сообщении утёк фрагмент «${s}»`);
  }
});
test('явное разрешение позволяет заменить чужой webhook', async () => {
  const r = await checkForeignWebhook(api('https://old.example.kz/x'), OWN, true);
  assert.deepEqual(r, { ok: true, existing: 'https://old.example.kz/x', overwrite: true });
});
test('polling (ownUrl пустой): любой установленный webhook — чужой, deleteWebhook не должен его снести', async () => {
  assert.equal((await checkForeignWebhook(api(OWN), '', false)).ok, false);
  assert.equal((await checkForeignWebhook(api(''), '', false)).ok, true);
});
test('maskUrl не падает на мусоре', () => {
  assert.equal(maskUrl('не адрес'), '(адрес нечитаем)');
  assert.equal(maskUrl('https://a.kz/p?q=1'), 'https://a.kz/…');
});
