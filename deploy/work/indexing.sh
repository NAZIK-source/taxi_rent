#!/usr/bin/env bash
# Переключатель индексации поисковиками для рабочего сайта (правит установленный конфиг, nginx -t, reload).
#   sudo bash deploy/work/indexing.sh off   — закрыть (noindex + Disallow: /)  — состояние по умолчанию
#   sudo bash deploy/work/indexing.sh on    — открыть (без noindex, robots.txt с Allow и запретом /api/)
set -euo pipefail
F=/etc/nginx/sites-available/taxirent.kz
cp -a "$F" "$F.bak"
python3 - "$1" "$F" <<'PY'
import sys,re
mode,path=sys.argv[1],sys.argv[2]; s=open(path).read()
if mode=="on":
    hdr="    #INDEX-HEADER-BEGIN\n    #INDEX-HEADER-END"
    rob='    #ROBOTS-BEGIN\n    location = /robots.txt { default_type text/plain; return 200 "User-agent: *\\nAllow: /\\nDisallow: /api/\\nDisallow: /telegram/\\n"; }\n    #ROBOTS-END'
elif mode=="off":
    hdr='    #INDEX-HEADER-BEGIN\n    add_header X-Robots-Tag "noindex, nofollow" always;\n    #INDEX-HEADER-END'
    rob='    #ROBOTS-BEGIN\n    location = /robots.txt { default_type text/plain; return 200 "User-agent: *\\nDisallow: /\\n"; }\n    #ROBOTS-END'
else: sys.exit("on|off")
s=re.sub(r"    #INDEX-HEADER-BEGIN.*?#INDEX-HEADER-END",lambda m:hdr,s,flags=re.S)
s=re.sub(r"    #ROBOTS-BEGIN.*?#ROBOTS-END",lambda m:rob,s,flags=re.S)
open(path,"w").write(s)
PY
if nginx -t; then systemctl reload nginx && echo "Готово: индексация $1"; else cp -a "$F.bak" "$F"; echo "nginx -t не прошёл, конфиг возвращён"; exit 1; fi
