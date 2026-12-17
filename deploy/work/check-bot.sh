#!/usr/bin/env bash
# Только чтение. Показывает состояние бота и канала БЕЗ токена: имя бота, адрес webhook, очередь, ошибки, права бота в канале.
# Ничего не меняет (не вызывает setWebhook/deleteWebhook).   bash deploy/work/check-bot.sh
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ENVF="$HERE/.env.work"
if [ -r "$ENVF" ]; then
  TOKEN="$(grep -m1 '^BOT_TOKEN=' "$ENVF" | cut -d= -f2-)"; CH="$(grep -m1 '^CHANNEL_ID=' "$ENVF" | cut -d= -f2-)"
else
  read -rsp "BOT_TOKEN (скрыто): " TOKEN; echo; read -rp "CHANNEL_ID: " CH
fi
tg() { # tg метод [key=value ...]
  local m="$1"; shift; local cfg; cfg=$(printf 'url = "https://api.telegram.org/bot%s/%s"\n' "$TOKEN" "$m")
  for kv in "$@"; do cfg+=$'\n'"data = \"$kv\""; done
  printf '%s\n' "$cfg" | curl -sS --max-time 15 --config -
}
py() { python3 -c "$1"; }
ME="$(tg getMe)"
BOTID="$(printf '%s' "$ME" | py 'import sys,json; d=json.load(sys.stdin); print(d["result"]["id"] if d.get("ok") else "")')"
[ -n "$BOTID" ] || { echo "ОШИБКА: токен не принят"; exit 1; }
printf '%s' "$ME" | py 'import sys,json; r=json.load(sys.stdin)["result"]; print("Бот: @%s"%r["username"])'
tg getWebhookInfo | py 'import sys,json; r=json.load(sys.stdin)["result"]; print("Webhook url:", r.get("url") or "(не задан)"); print("В очереди апдейтов:", r.get("pending_update_count")); print("Последняя ошибка:", r.get("last_error_message") or "нет")'
if [ -n "$CH" ]; then
  tg getChat "chat_id=$CH" | py 'import sys,json; d=json.load(sys.stdin); print("Канал:", ("%s (%s)"%(d["result"].get("title"),d["result"].get("type"))) if d.get("ok") else "НЕДОСТУПЕН: "+str(d.get("description")))'
  tg getChatMember "chat_id=$CH" "user_id=$BOTID" | py 'import sys,json; d=json.load(sys.stdin); r=d.get("result",{}); print("Роль бота в канале:", r.get("status") if d.get("ok") else "ошибка: "+str(d.get("description"))); print("Может публиковать:", r.get("can_post_messages")) if d.get("ok") else None'
fi
