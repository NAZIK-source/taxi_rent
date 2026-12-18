import './env.js';
import test, { after, afterEach, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import { pool } from '../src/db.js';
import { configureJwtKeys, signAccessToken, verifyAccessToken, ACCESS_TTL_SEC } from '../src/services/jwt.js';
import { setAuthClockOffset } from '../src/services/clock.js';
import { parseJwtKeys } from '../src/config.js';
import { resetDb } from './helpers.js';

const K1 = 'a'.repeat(40), K2 = 'b'.repeat(40);
const ORIG = 'test-k1:' + K1;
const SID = randomUUID();
const enc = new TextEncoder();
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const forge = (kid: string, secret: string, claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}) => {
  const iat = Math.floor(Date.now() / 1000);
  return new SignJWT({ sid: SID, kid, ...claims }).setProtectedHeader({ alg: 'HS256', kid, ...header })
    .setSubject('42').setIssuer('taxirent').setAudience('taxirent-api').setIssuedAt(iat).setExpirationTime(iat + ACCESS_TTL_SEC).sign(enc.encode(secret));
};

before(async () => { await resetDb(); });
afterEach(() => { setAuthClockOffset(0); configureJwtKeys(ORIG); });
after(async () => { await pool.end(); });

test('Access Token: HS256, claims sub/sid/iat/exp/kid, срок ровно 15 минут, роли в токене нет', async () => {
  const { token } = await signAccessToken(42, SID);
  const [h, p] = token.split('.').slice(0, 2).map((x) => JSON.parse(Buffer.from(x, 'base64url').toString()));
  assert.equal(h.alg, 'HS256'); assert.equal(h.kid, 'test-k1');
  assert.equal(p.sub, '42'); assert.equal(p.sid, SID); assert.equal(p.kid, 'test-k1'); assert.equal(p.exp - p.iat, 900);
  assert.ok(!('role' in p) && !('roles' in p));
  const v = await verifyAccessToken(token);
  assert.ok(v.ok && v.claims.userId === 42 && v.claims.sessionId === SID);
});

test('истечение Access Token: действует до 15 минут (+допуск 5 с), после — expired', async () => {
  const { token } = await signAccessToken(42, SID);
  // exp в токене — целые секунды, а токен подписан в произвольный момент секунды: привязываем часы к фактическому exp,
  // иначе границы +4 с / +6 с «плавают» на дробную часть секунды и на задержку прогона (нестабильность была именно здесь).
  const exp = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).exp as number;
  assert.equal(exp - Math.floor(Date.now() / 1000) <= 15 * 60 && exp - Math.floor(Date.now() / 1000) >= 15 * 60 - 3, true, 'TTL токена = 15 минут');
  const at = (secAfterExp: number) => setAuthClockOffset(exp * 1000 + secAfterExp * 1000 - Date.now());
  at(-60); assert.equal((await verifyAccessToken(token)).ok, true);
  at(4); assert.equal((await verifyAccessToken(token)).ok, true);
  at(6); assert.deepEqual(await verifyAccessToken(token), { ok: false, reason: 'expired' });
});

test('подмена: изменённый payload (sub/sid), чужая подпись, обрезка — отклоняются', async () => {
  const { token } = await signAccessToken(42, SID);
  const [h, p, s] = token.split('.');
  const pl = JSON.parse(Buffer.from(p, 'base64url').toString());
  for (const patch of [{ sub: '1' }, { sid: randomUUID() }, { exp: pl.exp + 99999 }, { kid: 'other' }]) {
    const forged = `${h}.${b64({ ...pl, ...patch })}.${s}`;
    assert.equal((await verifyAccessToken(forged)).ok, false, JSON.stringify(patch));
  }
  assert.equal((await verifyAccessToken(`${h}.${p}.${s.slice(0, -2)}AA`)).ok, false);
  assert.equal((await verifyAccessToken(`${h}.${p}`)).ok, false);
  assert.equal((await verifyAccessToken('')).ok, false);
  assert.equal((await verifyAccessToken('a'.repeat(5000))).ok, false);
  assert.equal((await verifyAccessToken(await forge('test-k1', 'x'.repeat(40)))).ok, false, 'подпись чужим секретом');
});

test('алгоритм зафиксирован: alg=none, HS512 и несоответствие kid отклоняются', async () => {
  const iat = Math.floor(Date.now() / 1000);
  const none = `${b64({ alg: 'none', typ: 'JWT', kid: 'test-k1' })}.${b64({ sub: '42', sid: SID, kid: 'test-k1', iss: 'taxirent', aud: 'taxirent-api', iat, exp: iat + 900 })}.`;
  assert.equal((await verifyAccessToken(none)).ok, false);
  const hs512 = await new SignJWT({ sid: SID, kid: 'test-k1' }).setProtectedHeader({ alg: 'HS512', kid: 'test-k1' }).setSubject('42').setIssuer('taxirent').setAudience('taxirent-api').setIssuedAt(iat).setExpirationTime(iat + 900).sign(enc.encode(K1));
  assert.equal((await verifyAccessToken(hs512)).ok, false);
  assert.equal((await verifyAccessToken(await forge('test-k1', K1, { kid: 'test-k9' }))).ok, false, 'kid в claims ≠ kid в заголовке');
  assert.equal((await verifyAccessToken(await forge('test-k1', K1))).ok, true, 'контроль: корректно собранный токен проходит');
});

test('обязательные claims и их формат: без sid/sub/kid, не-UUID sid, нечисловой sub, другой срок, чужие iss/aud — отклоняются', async () => {
  const iat = Math.floor(Date.now() / 1000);
  const mk = (claims: any, mut?: (j: SignJWT) => SignJWT) => {
    let j = new SignJWT(claims).setProtectedHeader({ alg: 'HS256', kid: 'test-k1' }).setIssuer('taxirent').setAudience('taxirent-api').setIssuedAt(iat).setExpirationTime(iat + 900);
    if (claims.__sub !== null) j = j.setSubject(claims.__sub ?? '42');
    return (mut ? mut(j) : j).sign(enc.encode(K1));
  };
  assert.equal((await verifyAccessToken(await mk({ kid: 'test-k1' }))).ok, false, 'нет sid');
  assert.equal((await verifyAccessToken(await mk({ sid: SID }))).ok, false, 'нет kid');
  assert.equal((await verifyAccessToken(await mk({ sid: SID, kid: 'test-k1', __sub: null }))).ok, false, 'нет sub');
  assert.equal((await verifyAccessToken(await mk({ sid: 'not-uuid', kid: 'test-k1' }))).ok, false);
  assert.equal((await verifyAccessToken(await mk({ sid: SID, kid: 'test-k1', __sub: 'abc' }))).ok, false);
  assert.equal((await verifyAccessToken(await mk({ sid: SID, kid: 'test-k1', __sub: '0' }))).ok, false);
  assert.equal((await verifyAccessToken(await mk({ sid: SID, kid: 'test-k1' }, (j) => j.setExpirationTime(iat + 86400 * 365)))).ok, false, 'срок ≠ 15 минут');
  assert.equal((await verifyAccessToken(await mk({ sid: SID, kid: 'test-k1' }, (j) => j.setAudience('other')))).ok, false);
  assert.equal((await verifyAccessToken(await mk({ sid: SID, kid: 'test-k1' }, (j) => j.setIssuer('other')))).ok, false);
  assert.equal((await verifyAccessToken(await mk({ sid: SID, kid: 'test-k1' }))).ok, true, 'контроль');
});

test('ротация ключей: новый ключ подписывает, старый ещё проверяется; после удаления старого его токены отклоняются', async () => {
  const old = (await signAccessToken(42, SID)).token;                            // подписан test-k1
  configureJwtKeys(`k2:${K2},test-k1:${K1}`);                                    // добавили k2 первым
  const fresh = (await signAccessToken(42, SID)).token;
  assert.equal(JSON.parse(Buffer.from(fresh.split('.')[0], 'base64url').toString()).kid, 'k2');
  assert.equal((await verifyAccessToken(old)).ok, true, 'старый токен действует на время перехода');
  assert.equal((await verifyAccessToken(fresh)).ok, true);
  configureJwtKeys(`k2:${K2}`);                                                  // старый ключ выведен из оборота
  assert.equal((await verifyAccessToken(old)).ok, false);
  assert.equal((await verifyAccessToken(fresh)).ok, true);
  configureJwtKeys(`test-k1:${K1}`);                                             // откат на k1: токен k2 не проходит
  assert.equal((await verifyAccessToken(fresh)).ok, false);
  assert.equal((await verifyAccessToken(old)).ok, true);
});

test('конфигурация ключей: короткий секрет, дубликат kid, плохой kid, пустой список отклоняются', () => {
  assert.throws(() => parseJwtKeys('k:short'));
  assert.throws(() => parseJwtKeys(`a:${K1},a:${K2}`));
  assert.throws(() => parseJwtKeys(`bad kid:${K1}`));
  assert.throws(() => parseJwtKeys(''));
  assert.deepEqual(parseJwtKeys(`n:${K2}, o:${K1}`).map((k) => k.kid), ['n', 'o']);
});
