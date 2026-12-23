#!/usr/bin/env bash
# Готовит релиз сайта под состояние раздела спецтехники (вызывается из publish-site.sh).
# SPECIAL_PUBLIC=true: пункт меню на страницах основного сайта и индексация /special/. Иначе релиз не меняется.
#   bash deploy/work/special-site.sh <каталог релиза> <env-файл>
set -euo pipefail
REL="${1:?каталог релиза}"; ENVF="${2:?env-файл}"
grep -qE '^SPECIAL_PUBLIC=true[[:space:]]*$' "$ENVF" 2>/dev/null || { echo "Спецтехника: раздел закрыт (меню и индексация не включены)"; exit 0; }
[ -f "$REL/special/index.html" ] || { echo "Нет $REL/special/index.html" >&2; exit 1; }
# в шапке, мобильном меню и подвале — после «Каталог», если там ещё нет ссылки на раздел
find "$REL" -name '*.html' ! -path "$REL/special/*" ! -path "$REL/admin/*" -print0 |
  xargs -0 sed -i -E 's#(<a href="/cars/"( aria-current="page")?>Каталог</a>)(<a href="/\#how">)#\1<a class="nav-x" href="/special/">Аренда спецтехники</a>\3#g; /class="nav"/,/<\/nav>/ s#^([[:space:]]*)<a href="/cars/"( aria-current="page")?>Каталог</a>$#&\n\1<a class="nav-x" href="/special/">Аренда спецтехники</a>#'
# заметная кнопка перехода в раздел спецтехники для телефона (на компьютере она в шапке): сразу под шапкой, на тех же страницах
find "$REL" -name '*.html' ! -path "$REL/special/*" ! -path "$REL/admin/*" -print0 |
  { xargs -0 grep -lZ 'class="nav-x"' || true; } | xargs -0 -r sed -i '0,/<\/header>/s#</header>#</header>\n<div class="xsw-bar"><div class="wrap"><a class="nav-x" href="/special/">Аренда спецтехники</a></div></div>#'
sed -i '/<meta name="robots" content="noindex, nofollow">/d' "$REL/special/index.html"
grep -q 'href="/special/"' "$REL/index.html" || { echo "Пункт меню не вставлен в главную" >&2; exit 1; }
echo "Спецтехника: раздел открыт — меню и индексация включены"
