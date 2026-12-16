-- Этап 1.4 (усиление): серверный контекст запроса входа, который бот показывает пользователю перед подтверждением.
-- Свободная метка устройства от клиента (device_label) больше не показывается и не доверяется. Только добавление; идемпотентна.
ALTER TABLE auth_challenges
  ADD COLUMN IF NOT EXISTS client_kind    text CHECK (client_kind IN ('web','android','ios','unknown')),
  ADD COLUMN IF NOT EXISTS user_agent     text,
  ADD COLUMN IF NOT EXISTS client_summary text,
  ADD COLUMN IF NOT EXISTS ip_hint        text;
