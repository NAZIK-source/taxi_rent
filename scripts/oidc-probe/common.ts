/** Общее для OIDC-проб: конфигурация, проверка id_token, отчёт. Ничего не пишет в БД; токены и секреты в отчёты не попадают. */
import { createRemoteJWKSet, jwtVerify, decodeProtectedHeader, type JWTPayload } from 'jose';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const e = (k: string, d = '') => process.env[k] ?? d;
export const cfg = {
  clientId: e('OIDC_TEST_CLIENT_ID', ''), secret: e('OIDC_TEST_CLIENT_SECRET', ''), botId: e('OIDC_TEST_BOT_ID', ''),
  origin: e('OIDC_TEST_PUBLIC_ORIGIN', ''), redirect: e('OIDC_TEST_REDIRECT_URI', ''), port: Number(e('OIDC_TEST_PORT', '8787')), jsUrl: e('OIDC_TEST_JS_URL', ''),
  issuer: e('OIDC_TEST_ISSUER', 'https://oauth.telegram.org')!, jwks: e('OIDC_TEST_JWKS_URL', 'https://oauth.telegram.org/.well-known/jwks.json')!,
  authUrl: e('OIDC_TEST_AUTH_URL', 'https://oauth.telegram.org/auth')!, tokenUrl: e('OIDC_TEST_TOKEN_URL', 'https://oauth.telegram.org/token')!,
  algs: e('OIDC_TEST_ALLOWED_ALGS', 'RS256,ES256,EdDSA,ES256K')!.split(',').map((s) => s.trim()).filter(Boolean),
  scope: e('OIDC_TEST_SCOPE', 'openid profile')!, tol: Number(e('OIDC_TEST_CLOCK_TOLERANCE_SEC', '60')), maxAge: Number(e('OIDC_TEST_MAX_TOKEN_AGE_SEC', '600')),
  dbUrl: e('OIDC_TEST_DATABASE_URL', ''),
  outDir: e('OIDC_TEST_OUT_DIR', ''),
  keepRaw: e('OIDC_TEST_KEEP_RAW', '') === '1',   // только для локальной отладки: сохранять значения id/sub без маскирования
};

export function requireTestConfig(need: ('clientId' | 'secret' | 'origin' | 'redirect')[]) {
  const miss = need.filter((k) => !cfg[k]);
  if (miss.length) { console.error('Не заполнено в .env.oidc-test:', miss.join(', ')); process.exit(2); }
  if (process.env.NODE_ENV === 'production') { console.error('Отказ: NODE_ENV=production'); process.exit(2); }
  if (!/^https:\/\//.test(cfg.origin) && need.includes('origin')) { console.error('OIDC_TEST_PUBLIC_ORIGIN должен быть https://'); process.exit(2); }
}
export function assertTestDb(url: string) {
  const name = new URL(url).pathname.replace(/^\//, '');
  if (!/_(test|audit)$/.test(name)) { console.error(`Отказ: имя БД «${name}» не оканчивается на _test/_audit`); process.exit(2); }
}

export const b64u = (b: Buffer) => b.toString('base64url');
export const newRandom = () => b64u(randomBytes(32));
export const pkceChallenge = (verifier: string) => b64u(createHash('sha256').update(verifier).digest());

/** Обезличивание: значение превращается в маску + длину + короткий хэш (хэш позволяет владельцу теста сверить своё значение). */
export const sha12 = (v: unknown) => createHash('sha256').update(String(v)).digest('hex').slice(0, 12);
export function mask(v: unknown): string {
  if (v === undefined || v === null) return 'нет';
  const t = String(v); if (cfg.keepRaw) return t;
  const m = t.length <= 4 ? '*'.repeat(t.length) : t.slice(0, 2) + '*'.repeat(Math.min(t.length - 4, 12)) + t.slice(-2);
  return `${m} (тип ${typeof v}, длина ${t.length}, sha256:${sha12(t)})`;
}
const PERSONAL = new Set(['name', 'given_name', 'family_name', 'preferred_username', 'picture', 'phone_number', 'phone_number_verified']);
const SECRETISH = new Set(['nonce']);
const IDLIKE = new Set(['id', 'sub', 'jti']);

export type Check = { name: string; ok: boolean; detail?: string };
export type Report = { at: string; flow: string; header?: Record<string, unknown>; claimKeys?: string[]; claims?: Record<string, unknown>; checks: Check[]; telegramId?: string | null; findings: string[] };

const jwks = () => createRemoteJWKSet(new URL(cfg.jwks), { timeoutDuration: 5000, cooldownDuration: 30_000 });
let keyset: ReturnType<typeof jwks> | undefined;

/** Проверка id_token. Подпись/iss/aud/exp делает jose; iat, nonce, id и связь sub↔id — вручную, результат — по пунктам. */
export async function inspectIdToken(idToken: string, opt: { flow: string; expectedNonce?: string | null; expectNonceClaim: boolean }): Promise<Report> {
  const r: Report = { at: new Date().toISOString(), flow: opt.flow, checks: [], findings: [], telegramId: null };
  const add = (name: string, ok: boolean, detail?: string) => r.checks.push({ name, ok, detail });
  try { r.header = decodeProtectedHeader(idToken) as any; } catch { add('формат JWT', false, 'не разбирается'); return r; }
  add('alg в белом списке', cfg.algs.includes(String(r.header?.alg)), `alg=${r.header?.alg} kid=${r.header?.kid}`);
  let p: JWTPayload;
  const aud = [cfg.clientId, cfg.botId].filter((x) => x) as string[];
  try {
    keyset ??= jwks();
    p = (await jwtVerify(idToken, keyset, { issuer: cfg.issuer, audience: aud.length ? aud : undefined, algorithms: cfg.algs, clockTolerance: cfg.tol })).payload;
    add('подпись (JWKS)', true); add('iss', true, String(p.iss)); add('aud ∈ {Client ID, Bot ID}', aud.length > 0, JSON.stringify(p.aud)); add('exp не истёк', true);
  } catch (err: any) { add('подпись/iss/aud/exp (jose)', false, `${err.code ?? ''} ${err.message}`); return r; }
  r.claims = { ...p }; r.claimKeys = Object.keys(p).sort();
  const now = Math.floor(Date.now() / 1000);
  add('iat число', typeof p.iat === 'number');
  if (typeof p.iat === 'number') {
    add('iat не из будущего', p.iat <= now + cfg.tol, `iat−now=${p.iat - now}s`);
    add('iat не старше OIDC_TEST_MAX_TOKEN_AGE_SEC', now - p.iat <= cfg.maxAge, `возраст=${now - p.iat}s`);
    if (typeof p.exp === 'number') r.findings.push(`Время жизни токена exp−iat = ${p.exp - p.iat} с`);
  }
  // azp: если есть — обязан быть нашим Client ID; при нескольких aud — обязателен
  if (p.azp !== undefined) add('azp = Client ID', String(p.azp) === cfg.clientId, `azp=${JSON.stringify(p.azp)}`);
  else if (Array.isArray(p.aud) && p.aud.length > 1) add('azp обязателен при нескольких aud', false);
  else r.findings.push('azp в токене отсутствует (для одного aud допустимо)');
  if (typeof p.exp === 'number' && typeof p.iat === 'number') add('срок жизни exp−iat ≤ 24 ч и > 0', p.exp - p.iat > 0 && p.exp - p.iat <= 86400, `${p.exp - p.iat}s`);
  r.findings.push(`jti ${p.jti === undefined ? 'отсутствует → ключ одноразовости строим из claims' : 'присутствует: ' + mask(p.jti)}; replayKey=${replayKey(p as any).slice(0, 16)}…`);
  // aud/Client ID/Bot ID
  const audList = Array.isArray(p.aud) ? p.aud : [p.aud];
  r.findings.push(`aud=${JSON.stringify(p.aud)}; Client ID совпадает с aud: ${audList.map(String).includes(cfg.clientId!)}; Bot ID совпадает с aud: ${cfg.botId ? audList.map(String).includes(cfg.botId) : 'OIDC_TEST_BOT_ID не задан'}`);
  // nonce
  if (opt.expectedNonce != null) add('nonce равен серверному значению', p.nonce === opt.expectedNonce, `claim nonce ${p.nonce === undefined ? 'ОТСУТСТВУЕТ' : 'присутствует'}`);
  else if (opt.expectNonceClaim) add('nonce в токене присутствует', p.nonce !== undefined);
  else r.findings.push(`Поток без серверного nonce: claim nonce ${p.nonce === undefined ? 'отсутствует' : 'присутствует (значение не контролируется сервером)'}`);
  // sub vs id (не считаем их взаимозаменяемыми)
  const rawId = (p as any).id, sub = p.sub;
  r.findings.push(`sub: ${mask(sub)}`);
  r.findings.push(`id: ${mask(rawId)}`);
  if (rawId === undefined) r.findings.push('claim id ОТСУТСТВУЕТ (нужен scope profile) — Telegram ID определить нельзя');
  else {
    const idStr = String(rawId);
    add('id — положительное целое ≤ 2^53−1 (без потери точности)', typeof rawId === 'number' ? Number.isSafeInteger(rawId) && rawId > 0 : /^[1-9][0-9]{0,18}$/.test(idStr), `тип ${typeof rawId}, длина ${idStr.length}`);
    add('id подходит под CHECK auth_identities (^[1-9][0-9]{0,18}$)', /^[1-9][0-9]{0,18}$/.test(idStr));
    r.telegramId = idStr;
  }
  if (sub !== undefined && rawId !== undefined) r.findings.push(`sub === String(id): ${String(sub) === String(rawId)}  ← если false, то sub НЕ Telegram ID и использовать его как uid нельзя`);
  if (sub !== undefined && /^[1-9][0-9]{0,18}$/.test(String(sub))) r.findings.push('ВНИМАНИЕ: sub тоже проходит CHECK на telegram-uid (число до 19 цифр) — при ошибочном использовании sub как uid БД бы это не остановила');
  return r;
}

/**
 * Ключ одноразовости токена. НЕ хэш строки JWT: подпись ECDSA (ES256/ES256K) допускает вариант (r, n−s) и неканоничную base64url-запись,
 * т.е. один и тот же токен можно «переписать» в другую валидную строку. Поэтому ключ — SHA-256 от проверенных claims
 * (iss, aud, azp, sub, id, iat, exp, nonce, jti), собранных в фиксированном порядке.
 */
export function replayKey(p: JWTPayload & Record<string, unknown>): string {
  const canon = JSON.stringify([p.iss, p.aud, p.azp ?? null, p.sub ?? null, p.id ?? null, p.iat, p.exp, p.nonce ?? null, p.jti ?? null]);
  return createHash('sha256').update(canon).digest('hex');
}

/** Безопасное для хранения представление отчёта: персональные данные и одноразовые значения не раскрываются. */
export function publicView(r: Report): Report {
  const claims: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r.claims ?? {})) {
    if (PERSONAL.has(k)) claims[k] = { present: true, length: String(v).length };
    else if (SECRETISH.has(k)) claims[k] = { present: true, length: String(v).length };
    else if (IDLIKE.has(k)) claims[k] = mask(v);
    else claims[k] = v;
  }
  return { ...r, claims, telegramId: r.telegramId ? mask(r.telegramId) : null };
}
const outBase = () => cfg.outDir || join(fileURLToPath(new URL('.', import.meta.url)), 'out');
export function saveReport(r: Report) {
  const dir = outBase(); mkdirSync(dir, { recursive: true, mode: 0o700 });
  const f = join(dir, `${r.flow.replace(/[^A-Za-z0-9._-]/g, '_')}-${Date.now()}.json`);
  writeFileSync(f, JSON.stringify(publicView(r), null, 2), { mode: 0o600 });   // без токенов, секретов, code, verifier, state и nonce; персональные данные обезличены
  return f;
}
export function printReport(r0: Report) {
  const r = publicView(r0);
  console.log(`\n=== ${r.flow} @ ${r.at}`);
  console.log('header:', JSON.stringify(r.header)); console.log('claims:', r.claimKeys?.join(', '));
  for (const c of r.checks) console.log(`${c.ok ? 'OK  ' : 'FAIL'} ${c.name}${c.detail ? ' — ' + c.detail : ''}`);
  for (const f of r.findings) console.log('•', f);
  console.log('Telegram ID (claim id):', r.telegramId ?? 'не определён');
}
