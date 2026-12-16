/**
 * Сквозная проверка пробы БЕЗ Telegram: поднимает ПОДДЕЛЬНЫЙ OIDC-провайдер (auth/token/JWKS) и настоящий server.ts,
 * проходит сценарии A (JS), B (code flow, с nonce и без), C (native), затем ищет утечки секретов в stdout/stderr и отчётах.
 *   npx tsx scripts/oidc-probe/e2e-fake.ts
 * OIDC_TEST_JS_URL намеренно НЕ задан — проверяется, что сценарий B работает без него.
 */
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import assert from 'node:assert/strict';

const SECRET = 'FAKE_SECRET_9f8e7d6c5b4a3210', CLIENT = '777000', RAW_ID = '5551234567', RAW_SUB = '1234123412341234123', NAME = 'Иван Секретов', PIC = 'https://t.me/i/userpic/320/secretpic.jpg';
const PROBE_PORT = 18791, ORIGIN = 'https://oidc-test.example.invalid';
const { publicKey, privateKey } = await generateKeyPair('RS256');
const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
const sign = (c: Record<string, unknown>) => new SignJWT(c).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer('https://oauth.telegram.org').setAudience(CLIENT).setIssuedAt().setExpirationTime('1h').sign(privateKey);
const secrets = new Set<string>([SECRET, Buffer.from(`${CLIENT}:${SECRET}`).toString('base64'), RAW_ID, RAW_SUB, NAME, 'secretpic']);
const codes = new Map<string, string>();

const provider = http.createServer(async (req, res) => {
  const u = new URL(req.url!, 'http://x');
  if (u.pathname === '/jwks') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ keys: [jwk] })); }
  if (u.pathname === '/auth') {
    const q = u.searchParams; assert.equal(q.get('client_id'), CLIENT); assert.equal(q.get('code_challenge_method'), 'S256'); assert.equal(q.get('redirect_uri'), `${ORIGIN}/callback`);
    const code = 'CODE_' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2); codes.set(code, q.get('code_challenge')!);
    secrets.add(code); secrets.add(q.get('state')!); if (q.get('nonce')) secrets.add(q.get('nonce')!);
    res.writeHead(302, { location: `${q.get('redirect_uri')}?code=${code}&state=${q.get('state')}` }); return res.end();
  }
  if (u.pathname === '/token' && req.method === 'POST') {
    let b = ''; for await (const c of req) b += c; const f = new URLSearchParams(b);
    if (req.headers.authorization !== 'Basic ' + Buffer.from(`${CLIENT}:${SECRET}`).toString('base64')) { res.writeHead(401); return res.end('{}'); }
    const ch = codes.get(f.get('code')!); codes.delete(f.get('code')!);
    const v = f.get('code_verifier')!; secrets.add(v);
    if (!ch || createHash('sha256').update(v).digest('base64url') !== ch) { res.writeHead(400); return res.end('{"error":"invalid_grant"}'); }
    const idt = await sign({ sub: RAW_SUB, id: Number(RAW_ID), name: NAME, preferred_username: 'ivan_s', picture: PIC }); const at = 'AT_' + Math.random().toString(36).slice(2);
    secrets.add(idt); secrets.add(at); res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ access_token: at, token_type: 'Bearer', expires_in: 3600, id_token: idt }));
  }
  res.writeHead(404); res.end();
});
await new Promise<void>((ok) => provider.listen(0, '127.0.0.1', ok));
const pp = (provider.address() as any).port;
const outDir = mkdtempSync(join(tmpdir(), 'oidc-e2e-'));
let log = '';
const child = spawn('npx', ['tsx', 'scripts/oidc-probe/server.ts'], { env: { PATH: process.env.PATH!, HOME: process.env.HOME!, OIDC_TEST_CLIENT_ID: CLIENT, OIDC_TEST_CLIENT_SECRET: SECRET, OIDC_TEST_BOT_ID: CLIENT,
  OIDC_TEST_PUBLIC_ORIGIN: ORIGIN, OIDC_TEST_REDIRECT_URI: `${ORIGIN}/callback`, OIDC_TEST_PORT: String(PROBE_PORT), OIDC_TEST_ALLOWED_ALGS: 'RS256',
  OIDC_TEST_AUTH_URL: `http://127.0.0.1:${pp}/auth`, OIDC_TEST_TOKEN_URL: `http://127.0.0.1:${pp}/token`, OIDC_TEST_JWKS_URL: `http://127.0.0.1:${pp}/jwks`, OIDC_TEST_OUT_DIR: outDir }, detached: true });
child.stdout.on('data', (d) => (log += d)); child.stderr.on('data', (d) => (log += d));
for (let i = 0; i < 100 && !log.includes('OIDC probe:'); i++) await new Promise((r) => setTimeout(r, 100));
assert.ok(log.includes('OIDC probe:'), 'сервер не запустился: ' + log);

let ok = true; const say = (b: boolean, m: string) => { ok &&= b; console.log(`${b ? 'OK  ' : 'FAIL'} ${m}`); };
const base = `http://127.0.0.1:${PROBE_PORT}`;
try {
  say((await fetch(`${base}/healthz`)).status === 200, '/healthz отвечает на GET');
  // страница без OIDC_TEST_JS_URL
  const page = await (await fetch(`${base}/`)).text();
  say(page.includes('Сценарий A отключён') && page.includes('disabled') && page.includes('/code/start'), 'без OIDC_TEST_JS_URL страница открывается, A отключён, ссылка B есть');
  // B: code flow (с nonce и без)
  for (const q of ['', '?nonce=0']) {
    const s = await fetch(`${base}/code/start${q}`, { redirect: 'manual' }); say(s.status === 302, `B${q}: /code/start → 302 на /auth`);
    const a = await fetch(s.headers.get('location')!, { redirect: 'manual' }); const cb = new URL(a.headers.get('location')!);
    const c = await fetch(`${base}/callback${cb.search}`, { redirect: 'manual' }); say(c.status === 303 && /^\/r\//.test(c.headers.get('location')!), `B${q}: /callback → 303 на одноразовую страницу результата (code не остаётся в URL)`);
    const r1 = await fetch(base + c.headers.get('location')!), t = await r1.text(); if (q === '') say(r1.status === 200 && (t.match(/FAIL/g) ?? []).length === 1 && t.includes('FAIL nonce равен') && t.includes('ОТСУТСТВУЕТ'), 'B(с параметром nonce): провайдер nonce не вернул → ровно одна проверка (nonce) FAIL и явная находка — это и есть диагностика');
    else say(r1.status === 200 && t.includes('подпись (JWKS)') && !t.includes('FAIL'), `B${q}: результат — все проверки OK`);
    say((await fetch(base + c.headers.get('location')!)).status === 404, `B${q}: страница результата одноразовая`);
    say((await fetch(`${base}/callback${cb.search}`)).status === 400, `B${q}: повтор того же code/state отклонён`);
  }
  say((await fetch(`${base}/callback?code=x&state=nope`)).status === 400, 'callback с чужим state отклонён');
  // A: /verify с токеном, содержащим серверный nonce из страницы
  const html = await (await fetch(`${base}/`)).text(); const flow = /flow=("[^"]+")/.exec(html)![1].slice(1, -1), nonce = /nonce=("[^"]+")/.exec(html)![1].slice(1, -1); secrets.add(nonce);
  const tok = await sign({ sub: RAW_SUB, id: Number(RAW_ID), name: NAME, nonce }); secrets.add(tok);
  const v = await fetch(`${base}/verify`, { method: 'POST', body: JSON.stringify({ flow, id_token: tok, client_user: { id: Number(RAW_ID), name: NAME } }) }); const vt = await v.text();
  say(v.status === 200 && !vt.includes('FAIL'), 'A: /verify — nonce совпал, проверки OK'); say((await fetch(`${base}/verify`, { method: 'POST', body: JSON.stringify({ flow, id_token: tok }) })).status === 400, 'A: повтор flow (одноразовый nonce) отклонён');
  const flow2 = /flow=("[^"]+")/.exec(await (await fetch(`${base}/`)).text())![1].slice(1, -1);
  const bad = await (await fetch(`${base}/verify`, { method: 'POST', body: JSON.stringify({ flow: flow2, id_token: await sign({ sub: 'x', id: 1, nonce: 'EVIL' }) }) })).text(); say(bad.includes('FAIL'), 'A: чужой nonce — FAIL');
  // C: native
  const nt = await sign({ sub: RAW_SUB, id: Number(RAW_ID), name: NAME }); secrets.add(nt);
  const n = await (await fetch(`${base}/native`, { method: 'POST', body: JSON.stringify({ id_token: nt, platform: 'android' }) })).json() as any; say(n.checks.every((c: any) => c.ok), 'C: /native — проверки OK'); say(String(n.telegram_id).includes('*') && !String(n.telegram_id).includes(RAW_ID), 'C: telegram_id в ответе замаскирован');
  secrets.add(JSON.stringify(RAW_ID));

  // утечки: stdout/stderr + отчёты + ответы
  await new Promise((r) => setTimeout(r, 300));
  const files = readdirSync(outDir); say(files.length >= 5, `отчётов сохранено: ${files.length}`);
  say((statSync(outDir).mode & 0o777) === 0o700 && files.every((f) => (statSync(join(outDir, f)).mode & 0o777) === 0o600), 'права: каталог 0700, отчёты 0600');
  const blob = files.map((f) => readFileSync(join(outDir, f), 'utf8')).join('\n');
  for (const [where, text] of [['stdout/stderr сервера', log], ['отчёты', blob], ['ответ /verify', vt], ['ответ /native', JSON.stringify(n)], ['страница результата', await (await fetch(`${base}/`)).text()]] as const) {
    const leaked = [...secrets].filter((x) => x && text.includes(x));
    say(leaked.length === 0, `нет утечек в: ${where}` + (leaked.length ? ` ← найдено: ${leaked.map((l) => l.slice(0, 6) + '…').join(', ')}` : ''));
  }
  say(!/"name":|"picture":|preferred_username":\s*"/.test(blob) || /"name": \{/.test(blob), 'персональные поля в отчётах — только present/length');
  console.log('\nпример отчёта (фрагмент):\n' + blob.slice(0, 700));
} finally { try { process.kill(-child.pid!); } catch { /* уже завершён */ } provider.close(); rmSync(outDir, { recursive: true, force: true }); }
console.log(ok ? '\ne2e OK' : '\ne2e: ЕСТЬ ОШИБКИ'); process.exit(ok ? 0 : 1);
