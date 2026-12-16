#!/usr/bin/env node
// Локальный запуск сайта: статика из site/ + прокси /api на API (единый origin, как на production).
// Только для разработки: слушает 127.0.0.1. Ничего не выкладывает.
//   API_URL=http://127.0.0.1:3000 SITE_PORT=5173 node scripts/site-dev.mjs
// SITE_DEV_PHOTOS_DIR=<каталог> — ТОЛЬКО для локального предпросмотра: /api/photos/<id> отдаёт <каталог>/<id>.jpg,
// если файл есть (в локальной БД нет Telegram, откуда обычно приходят фото).
import http from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('../site', import.meta.url)));
const API = new URL(process.env.API_URL || 'http://127.0.0.1:3000');
const PORT = Number(process.env.SITE_PORT || 5173);
const PHOTOS = process.env.SITE_DEV_PHOTOS_DIR ? resolve(process.env.SITE_DEV_PHOTOS_DIR) : null;
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8' };

function send(res, code, body, type = 'text/plain; charset=utf-8') { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); }
function file(res, path) {
  res.writeHead(200, { 'Content-Type': MIME[extname(path)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  createReadStream(path).pipe(res);
}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const photo = PHOTOS && /^\/api\/photos\/(\d+)$/.exec(url.pathname);
  if (photo) { const f = join(PHOTOS, photo[1] + '.jpg'); if (existsSync(f)) return file(res, f); }

  if (url.pathname.startsWith('/api/')) {
    const up = http.request({ host: API.hostname, port: API.port, path: req.url, method: req.method, headers: { ...req.headers, host: API.host } }, (r) => {
      res.writeHead(r.statusCode || 502, r.headers); r.pipe(res);
    });
    up.on('error', () => send(res, 502, JSON.stringify({ error: 'API недоступен' }), 'application/json'));
    return req.pipe(up);
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method Not Allowed');
  let rel; try { rel = normalize(decodeURIComponent(url.pathname)); } catch { return send(res, 400, 'Bad Request'); }
  let path = join(ROOT, rel);
  if (path !== ROOT && !path.startsWith(ROOT + sep)) return send(res, 403, 'Forbidden');
  if (existsSync(path) && statSync(path).isDirectory()) {
    if (!url.pathname.endsWith('/')) { res.writeHead(301, { Location: url.pathname + '/' + url.search }); return res.end(); }
    path = join(path, 'index.html');
  }
  if (!existsSync(path)) return send(res, 404, '404 — страница не найдена');
  file(res, path);
}).listen(PORT, '127.0.0.1', () => console.log(`Сайт: http://127.0.0.1:${PORT}  (API → ${API.origin}${PHOTOS ? ', фото из ' + PHOTOS : ''})`));
