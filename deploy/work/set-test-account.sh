#!/usr/bin/env bash
# Включает/выключает флаг тестового аккаунта (users.is_test) по email. Меняет ОДНУ строку users; пароль, роли и сессии не трогаются.
#   sudo bash set-test-account.sh <email> [on|off]      (по умолчанию on)
# on: отказывается, если у аккаунта есть администраторская роль или неархивные объявления (чтобы случайно не скрыть реальные); FORCE=1 — снять второе ограничение.
set -euo pipefail
EMAIL="$(printf '%s' "${1:?укажите email аккаунта}" | tr 'A-Z' 'a-z')"; MODE="${2:-on}"
[[ "$EMAIL" =~ ^[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]{2,}$ ]] || { echo "ОСТАНОВЛЕНО: некорректный email"; exit 1; }
HERE="$(cd "$(dirname "$0")" && pwd)"
dc() { docker compose --env-file "$HERE/.env.work" -f "$HERE/docker-compose.work.yml" "$@"; }
sql() { dc exec -T db psql -U taxirent_work -d taxirent_work -Atc "$1"; }
[ "$(sql "SELECT count(*) FROM information_schema.columns WHERE table_name='users' AND column_name='is_test'")" = 1 ] || { echo "ОСТАНОВЛЕНО: миграция 025 не применена"; exit 1; }
UID_="$(sql "SELECT user_id FROM auth_identities WHERE provider='email' AND provider_uid='$EMAIL' AND verified_at IS NOT NULL")"
[[ "$UID_" =~ ^[0-9]+$ ]] || { echo "ОСТАНОВЛЕНО: аккаунт с подтверждённым email не найден (сначала зарегистрируйтесь на сайте)"; exit 1; }
case "$MODE" in
  on)
    [ "$(sql "SELECT count(*) FROM user_roles WHERE user_id=$UID_ AND role IN ('admin','moderator')")" = 0 ] || { echo "ОСТАНОВЛЕНО: у аккаунта роль admin/moderator"; exit 1; }
    N="$(sql "SELECT count(*) FROM listings WHERE owner_id=$UID_ AND status <> 'archived'")"
    [ "$N" = 0 ] || [ "${FORCE:-}" = 1 ] || { echo "ОСТАНОВЛЕНО: у аккаунта неархивных объявлений: $N (реальные? скрыть их флагом можно только осознанно: FORCE=1)"; exit 1; }
    sql "UPDATE users SET is_test=true WHERE id=$UID_" >/dev/null;;
  off) sql "UPDATE users SET is_test=false WHERE id=$UID_" >/dev/null;;
  *) echo "режим: on|off"; exit 2;;
esac
echo "Аккаунт id=$UID_: is_test=$(sql "SELECT is_test FROM users WHERE id=$UID_"), объявлений с флагом: $(sql "SELECT count(*) FROM listings WHERE owner_id=$UID_ AND is_test")"
