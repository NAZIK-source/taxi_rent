#!/usr/bin/env bash
# Самопроверка switch-to-work.sh / rollback.sh на ПОДДЕЛЬНОМ дереве nginx (заглушки nginx, systemctl, curl, openssl).
# Реальный nginx и сервер не затрагиваются. Запуск: bash deploy/work/selftest.sh   (из любого каталога, root не нужен)
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; PASS=0; FAILN=0
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin"
cat > "$T/bin/nginx" <<'S'
#!/usr/bin/env bash
[ "$1" = -t ] || exit 0
[ -e "$T/FAIL_T_BASE" ] && exit 1
[ -e "$T/FAIL_T_NEW" ] && [ -e "$NGINX_DIR/sites-enabled/taxirent.kz.work" ] && { echo "nginx: [emerg] stub: new config invalid" >&2; exit 1; }
exit 0
S
cat > "$T/bin/systemctl" <<'S'
#!/usr/bin/env bash
echo "$*" >> "$T/systemctl.log"
[ -e "$T/FAIL_RELOAD" ] && [ -e "$NGINX_DIR/sites-enabled/taxirent.kz.work" ] && exit 1
exit 0
S
cat > "$T/bin/curl" <<'S'
#!/usr/bin/env bash
# Заглушка curl. Проверка через nginx (вызов с -D) берёт коды из очереди $T/PROBE_SEQ («403 403 200»; когда очередь пуста — 200);
# FAIL_PROBE = постоянно 403; код 000 = обрыв/таймаут. Запрос «до переключения» (-o /dev/null) и проверка API :3200 очередь не расходуют.
out=""; hdr=""; wfmt=""; args=("$@")
for ((i=0;i<${#args[@]};i++)); do case "${args[$i]}" in -o) out="${args[$((i+1))]}";; -D) hdr="${args[$((i+1))]}";; -w) wfmt="${args[$((i+1))]}";; esac; done
case "$*" in *127.0.0.1:3200*) exit 0;; esac
if [ -z "$hdr" ]; then [ -n "$wfmt" ] && printf '403'; exit 0; fi
code=200
if [ -s "$T/PROBE_SEQ" ]; then read -r code rest < "$T/PROBE_SEQ" || true; printf '%s\n' "$rest" > "$T/PROBE_SEQ"; [ -n "$code" ] || code=200
elif [ -e "$T/FAIL_PROBE" ]; then code=403; fi
if [ "$code" = 000 ]; then echo "curl: (28) Operation timed out after 5001 milliseconds" >&2; exit 28; fi
printf 'HTTP/1.1 %s X\r\nServer: nginx/1.24.0 (Ubuntu)\r\n' "$code" > "$hdr"
case "$code" in 200) printf '{"ok":true,"db":true}' > "$out";; 200db) code=200; printf '{"ok":true,"db":false}' > "$out";; *) printf '<html>%s Forbidden</html>' "$code" > "$out";; esac
printf '%s' "$code"
S
printf '#!/usr/bin/env bash\nexit 0\n' > "$T/bin/openssl"; chmod +x "$T/bin/"*
export T PATH="$T/bin:$PATH" NGINX_BIN="$T/bin/nginx" SYSTEMCTL="$T/bin/systemctl" SKIP_ROOT_CHECK=1
export NGINX_DIR="$T/nginx" STATE="$T/state" CERT="$T/cert.pem" WWW="$T/www" CACHE_DIR="$T/cache" PROBE_SLEEP=0.05
DEMO_CONF='server { listen 80; listen 443 ssl; server_name taxirent.kz www.taxirent.kz; root /var/www/demo; }'

fresh() { rm -rf "$T/nginx" "$T/state" "$T/www" "$T/cache" "$T"/FAIL_* "$T/systemctl.log" "$T/PROBE_SEQ"
  mkdir -p "$T/nginx/sites-available" "$T/nginx/sites-enabled" "$T/nginx/conf.d" "$T/www/current" "$T/cache" "$T/state"
  touch "$T/cert.pem" "$T/www/current/index.html"; }
snap() { (cd "$T/nginx" && find . -mindepth 1 \( -type f -exec md5sum {} \; -o -type l -printf 'L %p -> %l\n' -o -type d -printf 'D %p\n' \) | sort); }
ok() { if [ "$2" = 0 ]; then PASS=$((PASS+1)); echo "  [ok]   $1"; else FAILN=$((FAILN+1)); echo "  [FAIL] $1"; fi; }
sw() { bash "$HERE/switch-to-work.sh" "$@"; }
rb() { bash "$HERE/rollback.sh" "$@"; }

echo "1. Симлинк sites-enabled/taxirent.kz -> sites-available/taxirent.kz (случай, когда имя совпадало с новым): исходный файл не перезаписан"
fresh; echo "$DEMO_CONF" > "$T/nginx/sites-available/taxirent.kz"; ln -s "$T/nginx/sites-available/taxirent.kz" "$T/nginx/sites-enabled/taxirent.kz"
S0="$(snap)"; sw >/dev/null 2>&1; ok "переключение прошло" $?
[ "$(cat "$T/nginx/sites-available/taxirent.kz")" = "$DEMO_CONF" ]; ok "файл демо в sites-available не изменён" $?
[ -L "$T/nginx/sites-enabled/taxirent.kz.work" ] && [ ! -e "$T/nginx/sites-enabled/taxirent.kz" ]; ok "рабочий включён, демо-симлинк снят" $?
[ -f "$T/nginx/conf.d/taxirent-cache.conf" ]; ok "файл кэша установлен" $?
rb demo >/dev/null 2>&1; ok "rollback demo выполнен" $?
[ "$(snap)" = "$S0" ]; ok "состояние nginx после отката побайтно прежнее (симлинк, файл, нет кэша)" $?
rb demo >/dev/null 2>&1; ok "повторный rollback demo безопасен" $?; [ "$(snap)" = "$S0" ]; ok "и ничего не меняет" $?

echo "2. Демо — обычный файл в conf.d, уже существовал файл кэша"
fresh; echo "$DEMO_CONF" > "$T/nginx/conf.d/taxirent.conf"; echo "# чужой кэш" > "$T/nginx/conf.d/taxirent-cache.conf"
S0="$(snap)"; sw >/dev/null 2>&1; ok "переключение прошло" $?
[ ! -e "$T/nginx/conf.d/taxirent.conf" ]; ok "файл демо выведен из работы" $?
rb demo >/dev/null 2>&1; [ "$(snap)" = "$S0" ]; ok "откат вернул файл демо и прежний файл кэша" $?

echo "3. Общий конфиг с другим проектом — отказ, ничего не меняется"
fresh; echo 'server { server_name taxirent.kz; } server { server_name other-project.kz; }' > "$T/nginx/sites-available/shared"; ln -s "$T/nginx/sites-available/shared" "$T/nginx/sites-enabled/shared"
S0="$(snap)"; sw >"$T/out" 2>&1; [ $? != 0 ] && grep -q ОТКАЗ "$T/out"; ok "отказ" $?; [ "$(snap)" = "$S0" ]; ok "дерево не тронуто" $?
echo "   3b. общий с dev.taxirent.kz и конфиг с default_server"
fresh; echo 'server { server_name taxirent.kz dev.taxirent.kz; }' > "$T/nginx/conf.d/x.conf"; sw >"$T/out" 2>&1; [ $? != 0 ] && grep -q ОТКАЗ "$T/out"; ok "отказ при dev.taxirent.kz" $?
fresh; echo 'server { listen 443 ssl default_server; server_name taxirent.kz; }' > "$T/nginx/conf.d/x.conf"; sw >"$T/out" 2>&1; [ $? != 0 ] && grep -q default_server "$T/out"; ok "отказ при default_server" $?

echo "4. nginx -t не проходит с новым конфигом — автоматический откат"
fresh; echo "$DEMO_CONF" > "$T/nginx/conf.d/taxirent.conf"; S0="$(snap)"; touch "$T/FAIL_T_NEW"
sw >/dev/null 2>&1; [ $? != 0 ]; ok "скрипт завершился ошибкой" $?; [ "$(snap)" = "$S0" ]; ok "всё возвращено" $?

echo "5. systemctl reload nginx падает — автоматический откат"
fresh; echo "$DEMO_CONF" > "$T/nginx/sites-available/taxirent.kz"; ln -s "$T/nginx/sites-available/taxirent.kz" "$T/nginx/sites-enabled/taxirent.kz"; S0="$(snap)"; touch "$T/FAIL_RELOAD"
sw >/dev/null 2>&1; [ $? != 0 ]; ok "скрипт завершился ошибкой" $?; [ "$(snap)" = "$S0" ]; ok "всё возвращено" $?

echo "6. После reload проверка через nginx не проходит — автоматический откат"
fresh; echo "$DEMO_CONF" > "$T/nginx/conf.d/taxirent.conf"; S0="$(snap)"; touch "$T/FAIL_PROBE"
sw >/dev/null 2>&1; [ $? != 0 ]; ok "скрипт завершился ошибкой" $?; [ "$(snap)" = "$S0" ]; ok "всё возвращено" $?

echo "7. nginx не здоров ДО изменений — ничего не трогаем"
fresh; echo "$DEMO_CONF" > "$T/nginx/conf.d/taxirent.conf"; S0="$(snap)"; touch "$T/FAIL_T_BASE"
sw >/dev/null 2>&1; [ $? != 0 ]; ok "отказ" $?; [ "$(snap)" = "$S0" ]; ok "дерево не тронуто" $?

echo "8. Повторный запуск после успеха — обновляет только рабочий конфиг, бэкап демо цел"
fresh; echo "$DEMO_CONF" > "$T/nginx/conf.d/taxirent.conf"; S0="$(snap)"; sw >/dev/null 2>&1; S1="$(snap)"
sw >"$T/out" 2>&1; ok "второй запуск без ошибок" $?; grep -q "уже включён" "$T/out"; ok "распознал, что уже переключено" $?; [ "$(snap)" = "$S1" ]; ok "состояние то же" $?
rb demo >/dev/null 2>&1; [ "$(snap)" = "$S0" ]; ok "откат после повторного запуска возвращает исходное" $?
echo "   8b. повторный запуск с ошибкой reload возвращает предыдущий рабочий конфиг"
fresh; echo "$DEMO_CONF" > "$T/nginx/conf.d/taxirent.conf"; sw >/dev/null 2>&1; echo "# marker" >> "$T/nginx/sites-available/taxirent.kz.work"; S1="$(snap)"; touch "$T/FAIL_RELOAD"
sw >/dev/null 2>&1; [ $? != 0 ]; ok "ошибка сообщена" $?; [ "$(snap)" = "$S1" ]; ok "прежний рабочий конфиг возвращён" $?

echo "   8c. повторный запуск с ошибкой возвращает и рабочий конфиг, и файл кэша"
fresh; echo "$DEMO_CONF" > "$T/nginx/conf.d/taxirent.conf"; sw >/dev/null 2>&1
echo "# мой кэш-конфиг" >> "$T/nginx/conf.d/taxirent-cache.conf"; echo "# мой рабочий" >> "$T/nginx/sites-available/taxirent.kz.work"; S1="$(snap)"
for mode in FAIL_RELOAD FAIL_T_NEW FAIL_PROBE; do
  touch "$T/$mode"; sw >/dev/null 2>&1; [ $? != 0 ]; ok "ошибка ($mode) сообщена" $?
  [ "$(snap)" = "$S1" ]; ok "($mode) прежние рабочий конфиг и файл кэша возвращены побайтно" $?; rm -f "$T/$mode"
done
rb demo >/dev/null 2>&1; [ -z "$(grep -l 'мой' "$T"/nginx/conf.d/* 2>/dev/null)" ]; ok "после rollback demo наших файлов нет" $?

echo "10. indexing.sh работает с именем taxirent.kz.work"
fresh; bash "$HERE/indexing.sh" on >"$T/out" 2>&1; [ $? != 0 ] && grep -q "switch-to-work" "$T/out"; ok "без рабочего конфига — понятный отказ" $?
echo "$DEMO_CONF" > "$T/nginx/conf.d/taxirent.conf"; sw >/dev/null 2>&1; S1="$(snap)"; W="$T/nginx/sites-available/taxirent.kz.work"
grep -q 'noindex' "$W"; ok "по умолчанию индексация закрыта" $?
bash "$HERE/indexing.sh" on >/dev/null 2>&1; ok "indexing on выполнен" $?
! grep -q 'noindex' "$W" && grep -q 'Allow: /' "$W"; ok "noindex убран, robots.txt открыт" $?
[ "$(ls "$T/nginx/sites-available")" = "taxirent.kz.work" ]; ok "лишних файлов в sites-available нет (старый путь taxirent.kz не создан)" $?
grep -qE 'systemctl|reload' "$T/systemctl.log"; ok "nginx перезагружен" $?
bash "$HERE/indexing.sh" off >/dev/null 2>&1; [ "$(snap)" = "$S1" ]; ok "indexing off возвращает конфиг побайтно" $?
for mode in FAIL_T_NEW FAIL_RELOAD; do
  touch "$T/$mode"; bash "$HERE/indexing.sh" on >/dev/null 2>&1; [ $? != 0 ]; ok "($mode) ошибка сообщена" $?
  [ "$(snap)" = "$S1" ]; ok "($mode) конфиг остался прежним" $?; rm -f "$T/$mode"
done
sed -i '/#ROBOTS-BEGIN/d' "$W"; S2="$(snap)"; bash "$HERE/indexing.sh" on >/dev/null 2>&1; [ $? != 0 ]; ok "без маркеров — отказ" $?; [ "$(snap)" = "$S2" ]; ok "и файл не тронут" $?

echo "11. probe(): временный 403 → 200 проходит, остальное отказывает с точной причиной (настоящий curl, локальный HTTP-сервер)"
REALPATH="${PATH#"$T/bin:"}"
srv() { # srv коды… : отвечает кодами по очереди, последний повторяется; 200 = ok/db true, db0 = 200 с db=false, hang = зависание
  python3 - "$@" > "$T/srv.port" <<'PY' &
import sys,http.server,json,time,threading
seq=sys.argv[1:]; n=[0]
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        c=seq[min(n[0],len(seq)-1)]; n[0]+=1
        if c=="hang": time.sleep(30); return
        body={"ok":True,"db":c!="db0"} if c in("200","db0") else {"error":"x"}
        b=json.dumps(body).encode(); self.send_response(200 if c in("200","db0") else int(c)); self.send_header("Content-Length",str(len(b))); self.end_headers(); self.wfile.write(b)
    def log_message(self,*a): pass
s=http.server.ThreadingHTTPServer(("127.0.0.1",0),H); print(s.server_address[1],flush=True); s.serve_forever()
PY
  SRVPID=$!; for _ in $(seq 1 50); do [ -s "$T/srv.port" ] && break; sleep 0.1; done; PORT="$(cat "$T/srv.port")"; }
runprobe() { PATH="$REALPATH" PROBE_URL="http://127.0.0.1:$PORT/api/health" PROBE_RESOLVE="127.0.0.1:$PORT:127.0.0.1" PROBE_TRIES="${TRIES:-10}" PROBE_TIMEOUT="${TMO:-5}" PROBE_SLEEP=0.05 \
  bash -c '. "'"$HERE"'/lib.sh"; probe; rc=$?; echo "REASON: $PROBE_REASON"; exit $rc'; }
srv 200; runprobe >"$T/o" 2>&1; ok "200 {ok,db} → успех с первой попытки" $?; grep -q "проверка 1/10: HTTP 200" "$T/o"; ok "номер попытки и HTTP-код выведены" $?; kill $SRVPID 2>/dev/null
srv 403 403 200; runprobe >"$T/o" 2>&1; ok "временный 403, затем 200 → успех" $?
grep -q "проверка 1/10: HTTP 403" "$T/o" && grep -q "проверка 2/10: HTTP 403" "$T/o" && grep -q "проверка 3/10: HTTP 200.*подтверждено" "$T/o"; ok "в выводе видны попытки 1–2 (403) и 3 (200)" $?; kill $SRVPID 2>/dev/null
srv 403; runprobe >"$T/o" 2>&1; [ $? != 0 ]; ok "постоянный 403 → отказ" $?
grep -q "проверка 10/10: HTTP 403" "$T/o" && ! grep -q "11/10" "$T/o"; ok "ровно 10 попыток" $?; grep -q "REASON: за 10 попыток.*HTTP 403 вместо 200" "$T/o"; ok "причина названа точно: 10 попыток, HTTP 403" $?; kill $SRVPID 2>/dev/null
srv db0; TRIES=3 runprobe >"$T/o" 2>&1; [ $? != 0 ] && grep -q "не содержит ok=true и db=true" "$T/o"; ok "HTTP 200, но db=false → отказ с причиной" $?; kill $SRVPID 2>/dev/null
srv hang; s0=$SECONDS; TRIES=2 TMO=1 runprobe >"$T/o" 2>&1; rc=$?; el=$((SECONDS-s0)); [ $rc != 0 ] && grep -q "нет ответа за 1 с" "$T/o"; ok "зависший сервер → отказ по таймауту одной попытки" $?; [ "$el" -le 6 ]; ok "таймаут ограничен (2 попытки по 1 с заняли ${el} с)" $?; kill $SRVPID 2>/dev/null
PORT=1; TRIES=2 runprobe >"$T/o" 2>&1; [ $? != 0 ] && grep -q "ошибка соединения" "$T/o"; ok "порт закрыт → отказ: ошибка соединения" $?

echo "12. switch-to-work.sh: временный 403 после reload не вызывает откат"
fresh; echo "$DEMO_CONF" > "$T/nginx/conf.d/taxirent.conf"; echo "403 403 200" > "$T/PROBE_SEQ"
sw >"$T/out" 2>&1; ok "переключение прошло" $?
grep -q "проверка 1/10: HTTP 403" "$T/out" && grep -q "проверка 3/10: HTTP 200" "$T/out"; ok "в выводе номера попыток и коды" $?
[ -L "$T/nginx/sites-enabled/taxirent.kz.work" ]; ok "рабочий конфиг остался включён (отката не было)" $?
grep -q "Ответ прежнего (демо) конфига.*HTTP 403" "$T/out"; ok "до переключения показан ответ демо (HTTP 403)" $?
echo "   12b. сначала 000 (обрыв), потом 200"
fresh; echo "$DEMO_CONF" > "$T/nginx/conf.d/taxirent.conf"; echo "000 200" > "$T/PROBE_SEQ"; sw >"$T/out" 2>&1; ok "переключение прошло" $?; grep -q "Operation timed out" "$T/out"; ok "причина обрыва в выводе" $?
echo "13. постоянный отказ → 10 попыток, автооткат, точная причина"
fresh; echo "$DEMO_CONF" > "$T/nginx/conf.d/taxirent.conf"; S0="$(snap)"; touch "$T/FAIL_PROBE"
sw >"$T/out" 2>&1; [ $? != 0 ]; ok "скрипт завершился ошибкой" $?
grep -q "проверка 10/10: HTTP 403" "$T/out"; ok "выполнено 10 попыток" $?
grep -q "Причина: после reload .* не подтвердился: за 10 попыток.*HTTP 403 вместо 200" "$T/out"; ok "причина отката названа точно" $?
[ "$(snap)" = "$S0" ]; ok "прежнее состояние возвращено" $?
echo "   13b. сервер молчит (000) все попытки"
fresh; echo "$DEMO_CONF" > "$T/nginx/conf.d/taxirent.conf"; S0="$(snap)"; echo "000 000 000 000 000 000 000 000 000 000" > "$T/PROBE_SEQ"
sw >"$T/out" 2>&1; [ $? != 0 ]; ok "ошибка" $?; grep -q "нет ответа .* или ошибка соединения" "$T/out"; ok "причина: нет ответа/ошибка соединения" $?; [ "$(snap)" = "$S0" ]; ok "откат выполнен" $?

echo "9. rollback.sh cache очищает кэш фото"
fresh; touch "$T/cache/a" "$T/cache/b"; rb cache >/dev/null 2>&1; [ -z "$(ls -A "$T/cache")" ]; ok "кэш пуст" $?

echo; echo "Итого: ok=$PASS, ошибок=$FAILN"; [ "$FAILN" = 0 ]
