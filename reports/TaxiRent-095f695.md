Task: tasks/REVIEW-3124e3d.md
FormatTask: tasks/REPORT-095f695.md
Base: 3124e3d19e7d22bec015219c788876dcd18e95ea
Head: 095f6955a1a3ccad5b52150d61d3600c32ad8cc8
Branch: fix/bot-link-session-guard
Status: ready

Только оформление: код, тесты и сборка не перезапускались. Ниже — итоги из логов исходного прогона на 095f695 (ZIP: reports/TaxiRent-095f695.zip, оригинал в истории ec3682a).

**Изменено**
- auth.js: ошибки сессии (сеть, 429, 5xx, битый JSON, ошибка refresh/повторного GET) = неопределённость, бот заблокирован; гость только при достоверном ответе. Счётчик проверок против запоздалых ответов, BFCache, смена привязки между вкладками.
- Ссылки «Разместить» в исходном HTML и ui.js ведут на /account/?place=1; прямой адрес бота ставит JS после подтверждения. Observer следит за href, петли нет. goBot: ровно 1 запрос и 1 вкладка. Noscript-сообщение.
- test/auth_jwt.test.ts: исправлен флак срока Access Token (допуски и TTL не ослаблены).
- Файлы: auth.js, ui.js, index/cars/car/account HTML, cabinet.js, bot_link_guard_e2e.ts, auth_jwt.test.ts. Миграций нет.

**Проверки (из логов)**
- bot_link_guard ДО (статика main): ok=50 fail=52; ПОСЛЕ: ok=127 fail=0.
- typecheck, build, asset-versions + --check: OK. npm test 478/478.
- Браузерные без падений: email_login 112, avatar 70, auth 432, cabinet 74, cabinet_review 17, levels 42, levels_live 48, toast 20, cabinet_cache 14.

**Ограничения**
Headless Chrome, заглушки Telegram/почты, тестовая БД. Реальный Telegram/SMTP/DEV/production не затрагивались; второй владелец вживую не воспроизводился; GitHub Actions не проверялись.

**ZIP:** в REPORT.md добавлена строка «Формат отчёта выполнен по tasks/REPORT-095f695.md»; остальные файлы идентичны оригиналу (побайтно, cmp).
