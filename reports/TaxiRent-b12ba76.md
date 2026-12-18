Task: tasks/REVIEW-095f695.md
Base: 095f6955a1a3ccad5b52150d61d3600c32ad8cc8
Head: b12ba76ccdfe4b8a55b5e00a1156336c5ad36994
Branch: fix/bot-link-session-guard
Status: ready

Правка: в auth.js sessionKind ответ authenticated=true принимается как «вошёл» только если user.has_telegram — булево. Отсутствует/null/"false" → неопределённость: бот заблокирован, href внутренний, показан диалог повтора, place=1 не ведёт в бот; после корректного ответа (повтор) — обычный поток. Версии статики обновлены. Миграций нет.
Тесты: в bot_link_guard_e2e добавлено 4 сценария (первый GET: без поля / null / "false"; повторный GET после refresh 200 без поля) с проверкой href, Ctrl+click, клика, восстановления.
Результаты: до правки (check-before.log) — FAIL на новых сценариях; после — bot_link_guard 143/143, auth_e2e 432/432, cabinet_e2e 74/74, typecheck и build ок, asset-versions --check ок, static_assets 7/7.
npm test: 476/478 в полном прогоне — 2 падения (проверка версий статики) были из-за временно устаревших версий после возврата файла в ходе «до/после»; после пересчёта версий static_assets.test.ts 7/7. Полный npm test после этого не перезапускался.
Не запускались: остальные браузерные наборы (avatar, toast, contact и др.). Chrome 127 не отдельно. Тестовая роль Postgres создана локально в песочнице.
