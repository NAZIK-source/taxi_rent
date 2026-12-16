/**
 * Самопроверка логики проверок БЕЗ Telegram: локальный JWKS и токены, подписанные временным ключом.
 *   npx tsx scripts/oidc-probe/selftest.ts
 */
import http from 'node:http';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import assert from 'node:assert/strict';

const { publicKey, privateKey } = await generateKeyPair('RS256');
const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
const srv = http.createServer((_q, r) => { r.setHeader('content-type', 'application/json'); r.end(JSON.stringify({ keys: [jwk] })); });
await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
process.env.OIDC_TEST_JWKS_URL = `http://127.0.0.1:${(srv.address() as any).port}/jwks`;
process.env.OIDC_TEST_CLIENT_ID = '777000'; process.env.OIDC_TEST_BOT_ID = '777000';
const { inspectIdToken } = await import('./common.js');

const now = Math.floor(Date.now() / 1000);
const mk = (c: Record<string, unknown>, o: { iss?: string; aud?: string; alg?: string; exp?: number; iat?: number } = {}) =>
  new SignJWT(c).setProtectedHeader({ alg: (o.alg ?? 'RS256') as any, kid: 'k1' }).setIssuer(o.iss ?? 'https://oauth.telegram.org').setAudience(o.aud ?? '777000').setIssuedAt(o.iat ?? now).setExpirationTime(o.exp ?? now + 3600).sign(privateKey);
const failed = (r: Awaited<ReturnType<typeof inspectIdToken>>) => r.checks.filter((c) => !c.ok).map((c) => c.name);

let r = await inspectIdToken(await mk({ sub: '1234123412341234123', id: 987654321, nonce: 'N1' }), { flow: 't', expectedNonce: 'N1', expectNonceClaim: true });
assert.deepEqual(failed(r), []); assert.equal(r.telegramId, '987654321');
assert.ok(r.findings.some((f) => f.includes('sub === String(id): false')));
r = await inspectIdToken(await mk({ sub: 'x', id: 1, nonce: 'EVIL' }), { flow: 't', expectedNonce: 'N1', expectNonceClaim: true }); assert.ok(failed(r).includes('nonce равен серверному значению'));
r = await inspectIdToken(await mk({ sub: 'x', id: 1 }), { flow: 't', expectedNonce: 'N1', expectNonceClaim: true }); assert.ok(failed(r).includes('nonce равен серверному значению'), 'нет nonce в токене');
r = await inspectIdToken(await mk({ sub: 'x', id: 1 }, { iss: 'https://evil.example' }), { flow: 't', expectedNonce: null, expectNonceClaim: false }); assert.ok(failed(r).length && !r.telegramId);
r = await inspectIdToken(await mk({ sub: 'x', id: 1 }, { aud: '999' }), { flow: 't', expectedNonce: null, expectNonceClaim: false }); assert.ok(failed(r).length && !r.telegramId);
r = await inspectIdToken(await mk({ sub: 'x', id: 1 }, { exp: now - 3600, iat: now - 7200 }), { flow: 't', expectedNonce: null, expectNonceClaim: false }); assert.ok(failed(r).length && !r.telegramId);
r = await inspectIdToken(await mk({ sub: 'x', id: 1 }, { iat: now - 3000 }), { flow: 't', expectedNonce: null, expectNonceClaim: false }); assert.ok(failed(r).includes('iat не старше OIDC_TEST_MAX_TOKEN_AGE_SEC'));
r = await inspectIdToken(await mk({ sub: 'x', id: 1 }, { iat: now + 3000, exp: now + 7200 }), { flow: 't', expectedNonce: null, expectNonceClaim: false }); assert.ok(failed(r).includes('iat не из будущего'));
r = await inspectIdToken(await mk({ sub: 'x', id: 2 ** 53 + 2 }), { flow: 't', expectedNonce: null, expectNonceClaim: false }); assert.ok(failed(r).some((n) => n.startsWith('id —')));
r = await inspectIdToken(await mk({ sub: 'x' }), { flow: 't', expectedNonce: null, expectNonceClaim: false }); assert.equal(r.telegramId, null);
r = await inspectIdToken(await mk({ sub: 'x', id: -5 }), { flow: 't', expectedNonce: null, expectNonceClaim: false }); assert.ok(failed(r).length);
// подпись чужим ключом
const other = await generateKeyPair('RS256');
r = await inspectIdToken(await new SignJWT({ id: 1 }).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer('https://oauth.telegram.org').setAudience('777000').setIssuedAt().setExpirationTime('1h').sign(other.privateKey), { flow: 't', expectedNonce: null, expectNonceClaim: false });
assert.ok(failed(r).length && !r.telegramId);
// alg=none
const none = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify({ iss: 'https://oauth.telegram.org', aud: '777000', id: 1, exp: now + 99 })).toString('base64url')}.`;
r = await inspectIdToken(none, { flow: 't', expectedNonce: null, expectNonceClaim: false }); assert.ok(failed(r).length && !r.telegramId);
// azp
r = await inspectIdToken(await mk({ sub: 'x', id: 1, azp: '777000' }), { flow: 't', expectedNonce: null, expectNonceClaim: false }); assert.deepEqual(failed(r), []);
r = await inspectIdToken(await mk({ sub: 'x', id: 1, azp: '666' }), { flow: 't', expectedNonce: null, expectNonceClaim: false }); assert.ok(failed(r).includes('azp = Client ID'));
// срок жизни токена > 24 ч
r = await inspectIdToken(await mk({ sub: 'x', id: 1 }, { exp: now + 3 * 86400 }), { flow: 't', expectedNonce: null, expectNonceClaim: false }); assert.ok(failed(r).includes('срок жизни exp−iat ≤ 24 ч и > 0'));
// Telegram ID ТОЛЬКО из id: числовой sub без id не даёт ID; при расхождении берётся id
r = await inspectIdToken(await mk({ sub: '1234123412341234123' }), { flow: 't', expectedNonce: null, expectNonceClaim: false }); assert.equal(r.telegramId, null);
r = await inspectIdToken(await mk({ sub: '1234123412341234123', id: 42 }), { flow: 't', expectedNonce: null, expectNonceClaim: false }); assert.equal(r.telegramId, '42');
// replayKey: разные токены — разные ключи; одинаковые claims — одинаковый
const { replayKey } = await import('./common.js');
assert.notEqual(replayKey({ iss: 'a', aud: 'b', sub: 's', id: 1, iat: 1, exp: 2 } as any), replayKey({ iss: 'a', aud: 'b', sub: 's', id: 1, iat: 2, exp: 3 } as any));
assert.equal(replayKey({ iss: 'a', aud: 'b', sub: 's', id: 1, iat: 1, exp: 2 } as any), replayKey({ exp: 2, id: 1, sub: 's', aud: 'b', iss: 'a', iat: 1 } as any));
console.log('selftest OK'); srv.close(); process.exit(0);
