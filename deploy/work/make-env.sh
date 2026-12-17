#!/usr/bin/env bash
# Создаёт deploy/work/.env.work (права 600). Все секреты генерируются на сервере и нигде не печатаются.
# Токен бота вводится скрыто в этом терминале и сразу проверяется у Telegram (печатается только имя бота).
#   bash deploy/work/make-env.sh
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="$HERE/.env.work"
SITE="${SITE_URL:-https://taxirent.kz}"
[ -e "$OUT" ] && { echo "Файл .env.work уже есть — не перезаписываю. Чтобы создать заново: удалите его вручную (и помните, что пароль БД в томе останется старым)."; exit 1; }
for c in openssl curl python3; do command -v "$c" >/dev/null || { echo "Не найдено: $c"; exit 1; }; done

read -rsp "BOT_TOKEN бота (ввод скрыт): " TOKEN; echo
[ -n "$TOKEN" ] || { echo "Пустой токен"; exit 1; }
read -rp "CHANNEL_ID (@username канала или -100…): " CH
read -rp "ADMIN_TG_IDS (ваш числовой Telegram id; несколько — через запятую): " ADM
[[ "$CH" =~ ^(@[A-Za-z][A-Za-z0-9_]{4,31}|-100[0-9]{5,})$ ]] || { echo "CHANNEL_ID выглядит неверно"; exit 1; }
[[ "$ADM" =~ ^[0-9]+(,[0-9]+)*$ ]] || { echo "ADMIN_TG_IDS: только цифры, через запятую"; exit 1; }

# Токен не попадает в аргументы процесса: curl читает конфиг из stdin.
ME="$(printf 'url = "https://api.telegram.org/bot%s/getMe"\n' "$TOKEN" | curl -sS --max-time 15 --config -)" || { echo "Нет связи с api.telegram.org"; exit 1; }
BOTNAME="$(printf '%s' "$ME" | python3 -c 'import sys,json; d=json.load(sys.stdin); print(d["result"]["username"] if d.get("ok") else "")')"
[ -n "$BOTNAME" ] || { echo "Telegram не принял токен"; exit 1; }
echo "Токен принят, бот: @$BOTNAME"
[ "${BOTNAME,,}" = "taxirent_kz_bot" ] || { echo "Ожидался @TaxiRent_kz_bot — остановлено, файл не создан"; exit 1; }

umask 077
{
  echo "# Создано make-env.sh. Не коммитить, не пересылать, не печатать."
  echo "NODE_ENV=production"
  echo "PORT=3000"
  echo "SITE_URL=$SITE"
  echo "TRUST_PROXY=true"
  echo "CORS_ORIGINS="
  echo "DB_PASSWORD=$(openssl rand -hex 24)"
  echo "VIEW_SALT=$(openssl rand -hex 16)"
  echo "BOT_TOKEN=$TOKEN"
  echo "BOT_USERNAME=$BOTNAME"
  echo "CHANNEL_ID=$CH"
  echo "ADMIN_TG_IDS=$ADM"
  echo "BOT_MODE=webhook"
  echo "WEBHOOK_URL=$SITE/telegram/webhook"
  echo "WEBHOOK_SECRET=$(openssl rand -hex 24)"
  echo "CHANNEL_SHOW_PHONE=false"
  echo "AUTH_JWT_KEYS=k1:$(openssl rand -hex 32)"
  echo "AUTH_REFRESH_KEY=$(openssl rand -hex 32)"
} > "$OUT"
chmod 600 "$OUT"
unset TOKEN ME
echo "Готово: $OUT (600). Значения не показаны. Названия переменных:"
grep -v "^#" "$OUT" | cut -d= -f1 | tr '\n' ' '; echo
