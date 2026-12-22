-- Автоматическая модерация по правилам (без ИИ и платных сервисов).
-- Служебный пользователь «Автомодератор» (создаётся при первом решении бота): от его имени выполняются решения бота (listings.moderated_by и audit_log.actor_id ссылаются на users).
-- Он не имеет ни ролей, ни способов входа (нет auth_identities/telegram_accounts), войти под ним нельзя.
CREATE TABLE automod_actor (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  user_id   bigint NOT NULL REFERENCES users(id)
);
CREATE INDEX automod_actor_user_idx ON automod_actor (user_id);
-- Строка с самим пользователем создаётся приложением при первом использовании (миграции не пишут в users).

-- Журнал решений бота: что решил, почему и выполнено ли (shadow — только запись, без действия). Отмена решения администратором — в overridden_*.
CREATE TABLE listing_automod (
  id            bigserial PRIMARY KEY,
  listing_id    bigint NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  decision      text NOT NULL CHECK (decision IN ('approve','review','reject')),
  mode          text NOT NULL CHECK (mode IN ('shadow','on')),
  applied       boolean NOT NULL,
  moderator     text NOT NULL,
  rules_version text NOT NULL,
  reasons       jsonb NOT NULL DEFAULT '[]'::jsonb,
  overridden_by bigint REFERENCES users(id),
  overridden_at timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX listing_automod_listing_idx ON listing_automod (listing_id, id DESC);
CREATE INDEX listing_automod_overridden_by_idx ON listing_automod (overridden_by);
CREATE INDEX listing_automod_decision_idx ON listing_automod (decision, id DESC);
