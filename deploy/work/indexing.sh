#!/usr/bin/env bash
# Переключатель индексации поисковиками для рабочего сайта. Правит ТОЛЬКО установленный рабочий конфиг taxirent.kz.work
# (его ставит switch-to-work.sh), проверяет nginx -t, перезагружает; при ошибке возвращает файл как был.
#   sudo bash deploy/work/indexing.sh off   — закрыть (noindex + Disallow: /)  — состояние по умолчанию
#   sudo bash deploy/work/indexing.sh on    — открыть (без noindex, robots.txt с Allow и запретом /api/ и /telegram/)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
. "$HERE/lib.sh"
MODE="${1:-}"; [ "$MODE" = on ] || [ "$MODE" = off ] || { echo "Использование: indexing.sh on|off"; exit 2; }
F="$NEW_AV"
[ -f "$F" ] || { echo "Нет $F — рабочий конфиг ещё не установлен (сначала switch-to-work.sh)"; exit 1; }
mkdir -p "$STATE"; BAK="$STATE/indexing.$(date +%Y%m%d-%H%M%S).bak"; cp -a "$F" "$BAK"
python3 - "$MODE" "$F" <<'PY'
import sys,re
mode,path=sys.argv[1],sys.argv[2]; s=open(path).read()
if mode=="on":
    hdr="    #INDEX-HEADER-BEGIN\n    #INDEX-HEADER-END"
    rob='    #ROBOTS-BEGIN\n    location = /robots.txt { default_type text/plain; return 200 "User-agent: *\\nAllow: /\\nDisallow: /api/\\nDisallow: /telegram/\\n"; }\n    #ROBOTS-END'
else:
    hdr='    #INDEX-HEADER-BEGIN\n    add_header X-Robots-Tag "noindex, nofollow" always;\n    #INDEX-HEADER-END'
    rob='    #ROBOTS-BEGIN\n    location = /robots.txt { default_type text/plain; return 200 "User-agent: *\\nDisallow: /\\n"; }\n    #ROBOTS-END'
n1=len(re.findall(r"#INDEX-HEADER-BEGIN",s)); n2=len(re.findall(r"#ROBOTS-BEGIN",s))
if n1!=1 or n2!=1: sys.exit("В конфиге нет маркеров INDEX-HEADER/ROBOTS (файл правили вручную?) — ничего не изменено")
s=re.sub(r"    #INDEX-HEADER-BEGIN.*?#INDEX-HEADER-END",lambda m:hdr,s,flags=re.S)
s=re.sub(r"    #ROBOTS-BEGIN.*?#ROBOTS-END",lambda m:rob,s,flags=re.S)
open(path,"w").write(s)
PY
if "$NGINX_BIN" -t && "$SYSTEMCTL" reload nginx; then echo "Готово: индексация $MODE ($F)"; else
  cp -a "$BAK" "$F"; { "$NGINX_BIN" -t && "$SYSTEMCTL" reload nginx; } || echo "ВНИМАНИЕ: проверьте nginx вручную"
  echo "Не удалось применить, конфиг возвращён как был"; exit 1
fi
