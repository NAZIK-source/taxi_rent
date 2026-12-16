import { SignJWT, jwtVerify, errors as joseErrors, type JWTVerifyGetKey } from 'jose';
import { config, parseJwtKeys } from '../config.js';
import { authNow } from './clock.js';

/**
 * Access Token: JWT HS256, 15 минут. Claims: sub (user id), sid (id сессии), iat, exp, kid (+ iss/aud против переноса токенов между сервисами).
 * Роли в токен НЕ кладутся: права читаются из БД на каждом запросе.
 */
export const ACCESS_TTL_SEC = 15 * 60;
const ISSUER = 'taxirent';
const AUDIENCE = 'taxirent-api';
const CLOCK_TOLERANCE_SEC = 5;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type Keyring = { signKid: string; keys: Map<string, Uint8Array> };
const enc = (s: string) => new TextEncoder().encode(s);
function buildKeyring(list: { kid: string; secret: string }[]): Keyring {
  return { signKid: list[0].kid, keys: new Map(list.map((k) => [k.kid, enc(k.secret)])) };
}
let ring: Keyring | null = config.authJwtKeys.length ? buildKeyring(config.authJwtKeys) : null;

/** Смена набора ключей без перезапуска (используется тестами ротации; в проде набор берётся из AUTH_JWT_KEYS при старте). */
export function configureJwtKeys(spec: string) { ring = buildKeyring(parseJwtKeys(spec)); }
const need = (): Keyring => { if (!ring) throw new Error('AUTH_JWT_KEYS не настроен'); return ring; };

export type AccessClaims = { userId: number; sessionId: string; kid: string; iat: number; exp: number };

export async function signAccessToken(userId: number, sessionId: string): Promise<{ token: string; expiresIn: number; exp: number }> {
  const r = need();
  const iat = Math.floor(authNow().getTime() / 1000);
  const exp = iat + ACCESS_TTL_SEC;
  const token = await new SignJWT({ sid: sessionId, kid: r.signKid })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT', kid: r.signKid })
    .setSubject(String(userId)).setIssuer(ISSUER).setAudience(AUDIENCE)
    .setIssuedAt(iat).setExpirationTime(exp)
    .sign(r.keys.get(r.signKid)!);
  return { token, expiresIn: ACCESS_TTL_SEC, exp };
}

export type VerifyFailure = 'malformed' | 'expired' | 'invalid';
/** Проверка подписи (алгоритм зафиксирован), kid, срока и всех обязательных claims. Любая неудача → null (причина только для тестов/метрик). */
export async function verifyAccessToken(token: string): Promise<{ ok: true; claims: AccessClaims } | { ok: false; reason: VerifyFailure }> {
  const r = need();
  if (typeof token !== 'string' || token.length > 2048 || token.split('.').length !== 3) return { ok: false, reason: 'malformed' };
  const getKey: JWTVerifyGetKey = async (header) => {
    const k = typeof header.kid === 'string' ? r.keys.get(header.kid) : undefined;
    if (!k) throw new joseErrors.JWSSignatureVerificationFailed('неизвестный kid');
    return k;
  };
  try {
    const { payload, protectedHeader } = await jwtVerify(token, getKey, {
      algorithms: ['HS256'], issuer: ISSUER, audience: AUDIENCE,
      requiredClaims: ['sub', 'sid', 'iat', 'exp', 'kid'], clockTolerance: CLOCK_TOLERANCE_SEC, currentDate: authNow(),
    });
    if (payload.kid !== protectedHeader.kid) return { ok: false, reason: 'invalid' };           // kid в claims должен совпадать с заголовком
    const sub = String(payload.sub);
    if (!/^[1-9][0-9]{0,15}$/.test(sub)) return { ok: false, reason: 'invalid' };
    if (typeof payload.sid !== 'string' || !UUID_RE.test(payload.sid)) return { ok: false, reason: 'invalid' };
    if (typeof payload.iat !== 'number' || typeof payload.exp !== 'number' || payload.exp - payload.iat !== ACCESS_TTL_SEC) return { ok: false, reason: 'invalid' };
    return { ok: true, claims: { userId: Number(sub), sessionId: payload.sid.toLowerCase(), kid: String(payload.kid), iat: payload.iat, exp: payload.exp } };
  } catch (e) {
    return { ok: false, reason: e instanceof joseErrors.JWTExpired ? 'expired' : 'invalid' };
  }
}
