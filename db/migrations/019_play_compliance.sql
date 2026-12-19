-- 019: требования Google Play — согласие с правилами, жалобы на объявления и пользователей, запрос удаления аккаунта.
-- Таблицы users/listings не изменяются. Жалобы используют существующую таблицу reports (очередь модерации).
CREATE TABLE user_consents (
  user_id      bigint      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  doc          text        NOT NULL CHECK (doc IN ('terms')),
  version      text        NOT NULL,
  accepted_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, doc, version)
);

ALTER TABLE reports ALTER COLUMN listing_id DROP NOT NULL;
ALTER TABLE reports ADD COLUMN target_user_id bigint REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE reports ADD COLUMN details text;
ALTER TABLE reports ADD COLUMN resolved_by bigint REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE reports ADD COLUMN resolved_at timestamptz;
ALTER TABLE reports ADD CONSTRAINT reports_has_target CHECK (listing_id IS NOT NULL OR target_user_id IS NOT NULL);
CREATE INDEX reports_target_user_idx ON reports (target_user_id);
CREATE INDEX reports_resolved_by_idx ON reports (resolved_by);
CREATE INDEX reports_open_idx ON reports (created_at) WHERE status = 'open';
CREATE UNIQUE INDEX reports_open_once_listing ON reports (reporter_id, listing_id) WHERE status = 'open' AND listing_id IS NOT NULL;
CREATE UNIQUE INDEX reports_open_once_user ON reports (reporter_id, target_user_id) WHERE status = 'open' AND listing_id IS NULL;

-- Пользователь скрывает арендодателя: его объявления не показываются в каталоге, карточке и контактах этому пользователю.
CREATE TABLE user_blocks (
  id          bigserial   PRIMARY KEY,
  blocker_id  bigint      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id  bigint      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (blocker_id, blocked_id),
  CHECK (blocker_id <> blocked_id)
);
CREATE INDEX user_blocks_blocked_idx ON user_blocks (blocked_id);

-- Запрос удаления: аккаунт сразу закрывается (блокировка входа, объявления в архив); персональные данные стираются администратором (erased_at).
CREATE TABLE account_deletion_requests (
  user_id       bigint      PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  requested_at  timestamptz NOT NULL DEFAULT now(),
  erased_at     timestamptz,
  erased_by     bigint      REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX account_deletion_erased_by_idx ON account_deletion_requests (erased_by);

-- Единственное изменение защиты входа: при запросе удаления аккаунта стирание способов входа разрешено (иначе персональные данные не удалить).
CREATE OR REPLACE FUNCTION trg_auth_identities_protect_last() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.verified_at IS NULL THEN RETURN OLD; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('auth_identity:' || OLD.user_id::text, 0));
  IF EXISTS (SELECT 1 FROM users WHERE id = OLD.user_id)
     AND NOT EXISTS (SELECT 1 FROM account_deletion_requests d WHERE d.user_id = OLD.user_id)
     AND NOT EXISTS (SELECT 1 FROM auth_identities WHERE user_id = OLD.user_id AND id <> OLD.id AND verified_at IS NOT NULL) THEN
    RAISE EXCEPTION 'нельзя отвязать последний подтверждённый способ входа' USING ERRCODE = 'XT002';
  END IF;
  RETURN OLD;
END $$;
