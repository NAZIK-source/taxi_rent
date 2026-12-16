/**
 * Локальный сервер пробы OIDC для ТЕСТОВОГО бота. Ничего не пишет в БД проекта. Запуск:
 *   npx tsx --env-file=.env.oidc-test scripts/oidc-probe/server.ts
 * Сценарии:
 *   A  «JS-библиотека»: сервер заранее создаёт nonce → Telegram.Login.init({nonce}) → id_token на /verify (проверка nonce);
 *   B  «Code flow»: state + PKCE S256 (+ необязательный параметр nonce, чтобы узнать, возвращает ли его Telegram) → /callback → обмен кода;
 *   C  «Нативный SDK»: приложение присылает ТОЛЬКО id_token на POST /native — проверяем, что в нём есть и чего нет (nonce).
 */
import http from 'node:http';
import { cfg, requireTestConfig, newRandom, pkceChallenge, inspectIdToken, saveReport, printReport, publicView } from './common.js';

requireTestConfig(['clientId', 'secret', 'origin', 'redirect']);
type Flow = { nonce: string; verifier?: string; kind: 'js' | 'code'; sentNonceInCode?: boolean; used: boolean; at: number };
const flows = new Map<string, Flow>();      // ключ — state (code) или flow-id (js). Только в памяти.
const results = new Map<string, { html: string; at: number }>();   // одноразовые страницы результата, чтобы code/state не оставались в адресной строке и истории
const TTL = 10 * 60_000;
const gc = () => { for (const [k, f] of flows) if (Date.now() - f.at > TTL) flows.delete(k); for (const [k, v] of results) if (Date.now() - v.at > 5 * 60_000) results.delete(k); };
const send = (res: http.ServerResponse, code: number, body: string, type = 'text/html; charset=utf-8') => { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body); };
const readBody = (req: http.IncomingMessage) => new Promise<string>((ok, no) => { let s = ''; req.on('data', (c) => { s += c; if (s.length > 20_000) { no(new Error('big')); req.destroy(); } }); req.on('end', () => ok(s)); });
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

http.createServer(async (req, res) => {
  try {
    gc();
    const u = new URL(req.url!, cfg.origin);
    if (req.method === 'GET' && u.pathname === '/healthz') return send(res, 200, 'ok', 'text/plain');
    if (req.method === 'GET' && u.pathname.startsWith('/r/')) {                 // одноразовый показ результата code flow
      const k = u.pathname.slice(3), v = results.get(k); results.delete(k);
      return v ? send(res, 200, v.html) : send(res, 404, 'not found');
    }
    if (req.method === 'GET' && u.pathname === '/') {
      const id = newRandom(), nonce = newRandom();
      flows.set(id, { nonce, kind: 'js', used: false, at: Date.now() });
      return send(res, 200, `<!doctype html><meta charset=utf-8><title>OIDC probe</title>
<h3>OIDC probe (тестовый бот)</h3>
<p><button id=a ${cfg.jsUrl ? '' : 'disabled title="OIDC_TEST_JS_URL не задан"'}>A. JS-библиотека (nonce от сервера)</button> <a href="/code/start">B. Code flow (PKCE)</a></p><pre id=out></pre>
${cfg.jsUrl ? `<script src="${esc(cfg.jsUrl)}"></script>` : '<p>Сценарий A отключён: OIDC_TEST_JS_URL не задан. Сценарий B (code flow) работает без него.</p>'}
<script>
const flow=${JSON.stringify(id)}, nonce=${JSON.stringify(nonce)};
document.getElementById('a').onclick=()=>{
  if(typeof Telegram==='undefined'){document.getElementById('out').textContent='telegram-login.js не загружен';return;}
  Telegram.Login.auth({client_id:${Number(cfg.clientId)}, nonce, scope:['profile']}, async (d)=>{
    document.getElementById('out').textContent='callback keys: '+Object.keys(d||{}).join(', ');
    if(!d||!d.id_token) return;
    const r=await fetch('/verify',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({flow,id_token:d.id_token,client_user:d.user||null})});
    document.getElementById('out').textContent+='\\n'+await r.text();
  });
};
</script>`);
    }
    if (req.method === 'POST' && u.pathname === '/verify') {            // сценарий A
      const b = JSON.parse(await readBody(req));
      const f = flows.get(String(b.flow));
      if (!f || f.kind !== 'js' || f.used) return send(res, 400, 'flow неизвестен/использован');
      f.used = true;                                                      // одноразовость nonce
      const rep = await inspectIdToken(String(b.id_token), { flow: 'A-js-library', expectedNonce: f.nonce, expectNonceClaim: true });
      if (b.client_user && rep.claims) rep.findings.push(`callback.user совпадает с claims: ${JSON.stringify(b.client_user) === JSON.stringify(rep.claims)}; ключи callback.user: ${Object.keys(b.client_user).join(',')}`);
      printReport(rep); const path = saveReport(rep);
      return send(res, 200, `report: ${path}\n` + rep.checks.map((c) => `${c.ok ? 'OK  ' : 'FAIL'} ${c.name} ${c.detail ?? ''}`).join('\n') + '\n' + rep.findings.join('\n'), 'text/plain; charset=utf-8');
    }
    if (req.method === 'GET' && u.pathname === '/code/start') {          // сценарий B
      const state = newRandom(), nonce = newRandom(), verifier = newRandom();
      const sendNonce = u.searchParams.get('nonce') !== '0';
      flows.set(state, { nonce, verifier, kind: 'code', sentNonceInCode: sendNonce, used: false, at: Date.now() });
      const a = new URL(cfg.authUrl);
      a.search = new URLSearchParams({ client_id: cfg.clientId!, redirect_uri: cfg.redirect!, response_type: 'code', scope: cfg.scope, state, code_challenge: pkceChallenge(verifier), code_challenge_method: 'S256', ...(sendNonce ? { nonce } : {}) }).toString();
      res.writeHead(302, { location: a.toString(), 'cache-control': 'no-store' }); return res.end();
    }
    if (req.method === 'GET' && u.pathname === '/callback') {
      const f = flows.get(u.searchParams.get('state') ?? '');
      if (!f || f.kind !== 'code' || f.used) return send(res, 400, 'state неизвестен/использован (защита от CSRF/replay)');
      f.used = true;
      const code = u.searchParams.get('code'); if (!code) return send(res, 400, 'нет code: ' + esc((u.searchParams.get('error') ?? '').slice(0, 60)));
      const t = await fetch(cfg.tokenUrl, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: 'Basic ' + Buffer.from(`${cfg.clientId}:${cfg.secret}`).toString('base64') },
        body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: cfg.redirect!, client_id: cfg.clientId!, code_verifier: f.verifier! }) });
      const j: any = await t.json().catch(() => ({}));
      console.log('token endpoint:', t.status, 'поля ответа:', Object.keys(j).join(','));
      if (!j.id_token) return send(res, 502, `token endpoint ${t.status}, поля: ${Object.keys(j).join(',')}`);
      const rep = await inspectIdToken(j.id_token, { flow: f.sentNonceInCode ? 'B-code-flow-nonce-param' : 'B-code-flow', expectedNonce: f.sentNonceInCode ? f.nonce : null, expectNonceClaim: false });
      rep.findings.push(`ответ /token: HTTP ${t.status}, поля: ${Object.keys(j).join(',')}, token_type=${j.token_type}, expires_in=${j.expires_in}`);
      if (f.sentNonceInCode) rep.findings.push(`Параметр nonce в /auth был отправлен; claim nonce в токене: ${rep.claims?.nonce === undefined ? 'ОТСУТСТВУЕТ (Telegram его не возвращает в code flow)' : 'присутствует'}`);
      printReport(rep); const path = saveReport(rep);
      const rid = newRandom();
      results.set(rid, { at: Date.now(), html: `<pre>report: ${esc(path)}\n` + esc(rep.checks.map((c) => `${c.ok ? 'OK  ' : 'FAIL'} ${c.name} ${c.detail ?? ''}`).join('\n') + '\n' + rep.findings.join('\n')) + '</pre>' });
      res.writeHead(303, { location: `/r/${rid}`, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }); return res.end();
    }
    if (req.method === 'POST' && u.pathname === '/native') {            // сценарий C: id_token от Android/iOS SDK
      const b = JSON.parse(await readBody(req));
      const rep = await inspectIdToken(String(b.id_token), { flow: `C-native-${String(b.platform ?? 'unknown').replace(/[^a-z]/gi, '')}`, expectedNonce: null, expectNonceClaim: false });
      printReport(rep); const path = saveReport(rep);
      return send(res, 200, JSON.stringify({ report: path, checks: rep.checks, findings: rep.findings, telegram_id: publicView(rep).telegramId }, null, 2), 'application/json');
    }
    send(res, 404, 'not found');
  } catch (err: any) { console.error('ошибка обработчика:', err?.name, err?.code ?? ''); send(res, 500, 'error'); }   // без err.message/stack: в них могут быть URL с code и claims
}).listen(cfg.port, '127.0.0.1', () => console.log(`OIDC probe: http://127.0.0.1:${cfg.port}  (публично: ${cfg.origin})`));
