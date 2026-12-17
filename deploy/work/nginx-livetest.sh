#!/usr/bin/env bash
# Проверка на НАСТОЯЩЕМ nginx (нужен установленный nginx, лучше 1.24 из Ubuntu 24.04; без него тест пропускается): синтаксис конфигов,
# реальный switch-to-work.sh с демо, которое отвечает 403 на /api/health, откат, кэш фото, webhook, редиректы, HTTP/2.
# Всё в отдельной временной папке и на высоких портах (18080/18443/13200); системный nginx и /etc не затрагиваются. root не нужен.
#   bash deploy/work/nginx-livetest.sh
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; REPO="$(cd "$HERE/../.." && pwd)"
NG="$(command -v nginx || echo /usr/sbin/nginx)"; for c in "$NG" openssl python3 curl; do command -v "$c" >/dev/null 2>&1 || [ -x "$c" ] || { echo "ПРОПУЩЕНО: нет $c"; exit 0; }; done
T="$(mktemp -d)"; chmod 755 "$T"; PASS=0; FAILN=0; PIDS=()
cleanup() { [ -f "$T/nginx.pid" ] && kill "$(cat "$T/nginx.pid")" 2>/dev/null; for p in "${PIDS[@]:-}"; do kill "$p" 2>/dev/null; done; rm -rf "$T"; }; trap cleanup EXIT
ok() { if [ "$2" = "$3" ]; then PASS=$((PASS+1)); echo "  [ok]   $1"; else FAILN=$((FAILN+1)); echo "  [FAIL] $1: ожидали «$3», получили «$2»"; fi; }
echo "nginx: $("$NG" -v 2>&1)"
mkdir -p "$T"/{etc/conf.d,etc/sites-available,etc/sites-enabled,prefix,bin,www/current,cache,state,dw}
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=taxirent.kz" -addext "subjectAltName=DNS:taxirent.kz,DNS:www.taxirent.kz" -keyout "$T/key.pem" -out "$T/cert.pem" 2>/dev/null
echo work > "$T/www/current/index.html"; chmod -R a+rX "$T/www"; chmod 777 "$T/cache" "$T/prefix"   # воркеры nginx работают от www-data, а не от текущего пользователя
# копия скриптов с портами/путями песочницы (IPv6-listen убираем только потому, что в контейнерах его часто нет)
cp -r "$HERE/." "$T/dw/"; rm -f "$T/dw/.env.work"
sed -i -e 's/listen 80;/listen 18080;/; s/listen 443 ssl;/listen 18443 ssl;/; /\[::\]/d' -e "s#/etc/letsencrypt/live/taxirent.kz/fullchain.pem#$T/cert.pem#; s#/etc/letsencrypt/live/taxirent.kz/privkey.pem#$T/key.pem#" \
  -e "s#/var/www/taxirent/current#$T/www/current#; s#127.0.0.1:3200#127.0.0.1:13200#g" "$T/dw/nginx/taxirent.kz.conf"
sed -i "s#/var/cache/nginx/taxirent_photos#$T/cache#" "$T/dw/nginx/taxirent-cache.conf"
cat > "$T/etc/nginx.conf" <<C
worker_processes 2; pid $T/nginx.pid; error_log $T/error.log notice;
events { worker_connections 256; }
http { access_log $T/access.log; include $(dirname "$NG")/../conf/mime.types;
  client_body_temp_path $T/prefix/cb; proxy_temp_path $T/prefix/pt; fastcgi_temp_path $T/prefix/fc; uwsgi_temp_path $T/prefix/uw; scgi_temp_path $T/prefix/sc;
  include $T/etc/conf.d/*.conf; include $T/etc/sites-enabled/*; }
C
[ -f /etc/nginx/mime.types ] && sed -i "s#include .*mime.types;#include /etc/nginx/mime.types;#" "$T/etc/nginx.conf"
printf '#!/usr/bin/env bash\nexec %s -c %s/etc/nginx.conf -p %s/prefix "$@"\n' "$NG" "$T" "$T" > "$T/bin/nginx"
printf '#!/usr/bin/env bash\n[ "$1" = reload ] && exec %s/bin/nginx -s reload\nexit 0\n' "$T" > "$T/bin/systemctl"; chmod +x "$T/bin/"*

echo "== 1. nginx -t для конфигов репозитория (рабочий, dev, bootstrap)"
for f in "$REPO/deploy/work/nginx/taxirent.kz.conf" "$REPO/deploy/dev/nginx/dev.taxirent.kz.conf" "$REPO/deploy/dev/nginx/dev.taxirent.kz.bootstrap.conf"; do
  n="$(basename "$f")"; sed -e "s#/etc/letsencrypt/live/[^/]*/fullchain.pem#$T/cert.pem#; s#/etc/letsencrypt/live/[^/]*/privkey.pem#$T/key.pem#" -e "s#root /var/www/[a-z/-]*;#root $T/www/current;#" -e '/\[::\]/d' "$f" > "$T/t-$n"
  printf 'worker_processes 1; pid %s/t.pid; error_log %s/t.log;\nevents{}\nhttp{ include %s/etc/conf.d/*.conf; include %s/t-%s; }\n' "$T" "$T" "$T" "$T" "$n" > "$T/t-main.conf"
  sed "s#/var/cache/nginx/taxirent_photos#$T/cache#" "$HERE/nginx/taxirent-cache.conf" > "$T/etc/conf.d/taxirent-cache.conf"
  "$NG" -t -c "$T/t-main.conf" -p "$T/prefix" >"$T/t.out" 2>&1; ok "nginx -t: $n" "$?" 0
done; rm -f "$T/etc/conf.d/taxirent-cache.conf"
git -C "$REPO" show e6f7ff1:deploy/dev/nginx/dev.taxirent.kz.conf >/dev/null 2>&1 && {
  git -C "$REPO" show e6f7ff1:deploy/dev/nginx/dev.taxirent.kz.conf | sed -e "s#/etc/letsencrypt/live/[^/]*/fullchain.pem#$T/cert.pem#; s#/etc/letsencrypt/live/[^/]*/privkey.pem#$T/key.pem#" -e '/\[::\]/d' > "$T/old.conf"
  printf 'worker_processes 1; pid %s/t.pid; error_log %s/t.log;\nevents{}\nhttp{ include %s/old.conf; }\n' "$T" "$T" "$T" > "$T/old-main.conf"
  "$NG" -t -c "$T/old-main.conf" -p "$T/prefix" >"$T/t.out" 2>&1; grep -q 'duplicate "pid" variable' "$T/t.out"; ok "контроль: старый dev-конфиг (e6f7ff1) действительно падает на «duplicate pid»" "$?" 0; }

echo "== 2. Демо (отвечает 403 на /api/health) → реальный switch-to-work.sh → откат"
cat > "$T/etc/sites-available/taxirent.kz" <<C
server { listen 18443 ssl reuseport; server_name taxirent.kz www.taxirent.kz; ssl_certificate $T/cert.pem; ssl_certificate_key $T/key.pem;
  root $T/www/current; location = /api/health { return 403; } location / { try_files \$uri \$uri/ =404; } }
C
ln -s "$T/etc/sites-available/taxirent.kz" "$T/etc/sites-enabled/taxirent.kz"
cat > "$T/backend.py" <<'PY'
import http.server, json, collections, sys
cnt=collections.Counter()
class H(http.server.BaseHTTPRequestHandler):
    def reply(self,code,body=b'{}',cc=None):
        self.send_response(code); self.send_header('Content-Type','image/jpeg' if cc else 'application/json'); self.send_header('Content-Length',str(len(body)))
        if cc: self.send_header('Cache-Control',cc)
        self.end_headers(); self.wfile.write(body)
    def do_GET(self):
        p=self.path; cnt[p]+=1
        if p=='/__count': return self.reply(200,json.dumps(cnt).encode())
        if p=='/api/health': return self.reply(200,b'{"ok":true,"db":true}')
        if p=='/api/photos/1': return self.reply(200,b'\xff\xd8\xff','public, max-age=300')
        if p=='/api/photos/2': return self.reply(200,b'\xff\xd8\xff','private, no-store')
        if p=='/api/photos/5': return self.reply(200,b'\xff\xd8\xff','public, max-age=2')
        if p.startswith('/api/photos/'): return self.reply(404,b'{"error":"x"}')
        if p.startswith('/api/admin/photos/'): return self.reply(200,b'\xff\xd8\xff','private, no-store')
        return self.reply(200)
    def do_POST(self):
        cnt[self.path]+=1
        return self.reply(401 if self.path=='/telegram/webhook' else 200)
    def log_message(self,*a): pass
http.server.ThreadingHTTPServer(('127.0.0.1',13200),H).serve_forever()
PY
python3 "$T/backend.py" & BPID=$!; PIDS+=("$BPID"); sleep 1
"$T/bin/nginx"; sleep 1
R=(--noproxy '*' --cacert "$T/cert.pem" --resolve taxirent.kz:18443:127.0.0.1 --resolve www.taxirent.kz:18443:127.0.0.1 --resolve taxirent.kz:18080:127.0.0.1)
B=https://taxirent.kz:18443
code() { curl -s -o /dev/null -w '%{http_code}' "${R[@]}" "$@"; }
hd() { curl -s -D - -o /dev/null "${R[@]}" "$@" | tr -d '\r'; }
ok "демо: /api/health = 403" "$(code $B/api/health)" 403
export SKIP_ROOT_CHECK=1 NGINX_DIR="$T/etc" NGINX_BIN="$T/bin/nginx" SYSTEMCTL="$T/bin/systemctl" STATE="$T/state" CERT="$T/cert.pem" WWW="$T/www" CACHE_DIR="$T/cache" \
  APP_HEALTH_URL=http://127.0.0.1:13200/api/health PROBE_URL=$B/api/health PROBE_RESOLVE=taxirent.kz:18443:127.0.0.1 PROBE_CURL_OPTS="--cacert $T/cert.pem" PROBE_SLEEP=0.2
bash "$T/dw/switch-to-work.sh" >"$T/sw.out" 2>&1; ok "switch-to-work.sh завершился успешно (без отката)" "$?" 0
sed -n '/Reload выполнен/,/Готово/p' "$T/sw.out" | sed 's/^/     /' | cut -c1-160
sleep 0.5; ok "после переключения /api/health = 200" "$(code $B/api/health)" 200
bash "$T/dw/switch-to-work.sh" >"$T/sw2.out" 2>&1; ok "повторный запуск безопасен" "$?" 0
bash "$T/dw/rollback.sh" demo >"$T/rb.out" 2>&1; ok "rollback.sh demo выполнен" "$?" 0
sleep 0.5   # старые воркеры ещё отвечают после reload (то самое окно гонки)
ok "после отката демо снова отвечает 403" "$(code $B/api/health)" 403
[ -L "$T/etc/sites-enabled/taxirent.kz" ] && [ ! -e "$T/etc/conf.d/taxirent-cache.conf" ]; ok "симлинк демо возвращён, файла кэша нет" "$?" 0
bash "$T/dw/switch-to-work.sh" >"$T/sw3.out" 2>&1; ok "повторное переключение после отката" "$?" 0
sleep 0.5

echo "== 3. Рабочий конфиг на живом nginx"
xc() { hd "$@" | grep -i '^x-cache-status' | awk '{print $2}'; }
cnt() { curl -s --noproxy '*' "http://127.0.0.1:13200/__count" | python3 -c "import sys,json; print(json.load(sys.stdin).get('$1',0))"; }
ok "фото 1: первый запрос MISS" "$(xc $B/api/photos/1)" MISS
ok "фото 1: второй запрос HIT" "$(xc $B/api/photos/1)" HIT
ok "фото 1: приложение вызвано один раз" "$(cnt /api/photos/1)" 1
ok "фото 1: браузеру Cache-Control приложения (300 с)" "$(hd $B/api/photos/1 | grep -i '^cache-control' | cut -d' ' -f2-)" "public, max-age=300"
xc $B/api/photos/2 >/dev/null; xc $B/api/photos/2 >/dev/null
ok "private,no-store от приложения не кэшируется (2 запроса — 2 вызова)" "$(cnt /api/photos/2)" 2
code $B/api/photos/4 >/dev/null; code $B/api/photos/4 >/dev/null
ok "404 не кэшируется" "$(cnt /api/photos/4)" 2
code $B/api/admin/photos/1 >/dev/null; code $B/api/admin/photos/1 >/dev/null
ok "/api/admin/photos/… не кэшируется nginx" "$(cnt /api/admin/photos/1)" 2
loc() { hd "$@" | grep -i '^location' | cut -d' ' -f2 | sed -E 's#^https://[^/]+##'; }
ok "старый адрес из канала → 302" "$(code $B/almaty/byd-destroyer-05-2025/1)" 302
ok "старый адрес → /car/?id=1" "$(loc $B/almaty/byd-destroyer-05-2025/1)" "/car/?id=1"
ok "старый адрес со слэшем в конце → тот же редирект" "$(loc $B/almaty/x/12/)" "/car/?id=12"
mkdir -p "$T/www/current/car" "$T/www/current/assets/js"; echo card > "$T/www/current/car/index.html"; chmod -R a+rX "$T/www"
ok "карточка /car/?id=1 открывается (200)" "$(code "$B/car/?id=1")" 200
ok "/api/… не перехватывается (доходит до приложения)" "$(code $B/api/listings/1)" 200
ok "/api/admin/photos/1 не перехватывается" "$(code $B/api/admin/photos/1)" 200
ok "/assets/… не перехватывается (404 файла, не редирект)" "$(code $B/assets/js/1)" 404
ok "/telegram/… не перехватывается" "$(code $B/telegram/x/1)" 404
ok "/car/x/1 не перехватывается" "$(code $B/car/x/1)" 404
ok "нецифровой id и верхний регистр не перехватываются" "$(code $B/almaty/x/abc)$(code $B/Almaty/x/1)" 404404
ok "четыре сегмента не перехватываются" "$(code $B/a/b/c/1)" 404
ok "webhook: GET закрыт" "$(code $B/telegram/webhook)" 403
ok "webhook: POST доходит до приложения" "$(curl -s -o /dev/null -w '%{http_code}' -X POST "${R[@]}" $B/telegram/webhook)" 401
ok "www → 301 на основной домен" "$(hd https://www.taxirent.kz:18443/x | grep -i '^location' | cut -d' ' -f2)" "https://taxirent.kz/x"
ok "http → 301 на https" "$(hd 'http://taxirent.kz:18080/a?b=1' | grep -i '^location' | cut -d' ' -f2)" "https://taxirent.kz/a?b=1"
ok "robots.txt закрыт" "$(curl -s "${R[@]}" $B/robots.txt | tr '\n' ' ')" "User-agent: * Disallow: / "
ok "X-Robots-Tag: noindex" "$(hd $B/ | grep -ic 'x-robots-tag: noindex')" 1
ok "главная 200" "$(code $B/)" 200
ok "в error.log нет «protocol options redefined»" "$(grep -c 'protocol options redefined' "$T/error.log")" 0
ok "в выводе switch-to-work.sh нет «protocol options redefined»" "$(cat "$T"/sw*.out | grep -c 'protocol options redefined')" 0
# контроль: тот же конфиг с «http2» на общем сокете с reuseport реально даёт это предупреждение (воспроизведение журнала сервера)
sed 's/listen 18443 ssl;/listen 18443 ssl http2;/' "$T/etc/sites-available/taxirent.kz.work" > "$T/ctl.conf"
printf 'worker_processes 1; pid %s/c.pid; error_log %s/c.log;\nevents{}\nhttp{ include %s/etc/conf.d/*.conf; include %s/etc/sites-available/taxirent.kz; include %s/ctl.conf; }\n' "$T" "$T" "$T" "$T" "$T" > "$T/ctl-main.conf"
"$NG" -t -c "$T/ctl-main.conf" -p "$T/prefix" >"$T/ctl.out" 2>&1; grep -q 'protocol options redefined' "$T/ctl.out"; ok "контроль: с «ssl http2» предупреждение воспроизводится" "$?" 0
xc $B/api/photos/5 >/dev/null; ok "фото с max-age=2: второй запрос из кэша" "$(xc $B/api/photos/5)" HIT
sleep 3; kill "$BPID" 2>/dev/null; sleep 0.5
ok "после истечения срока и недоступного приложения — 502, устаревшее фото не отдаётся" "$(code $B/api/photos/5)" 502
echo; echo "Итого: ok=$PASS, ошибок=$FAILN"; [ "$FAILN" = 0 ]
