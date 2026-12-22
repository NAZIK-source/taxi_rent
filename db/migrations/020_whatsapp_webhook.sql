-- Защита от повторной обработки событий WhatsApp: только хэш ключа события, без содержимого и номеров.
CREATE TABLE IF NOT EXISTS whatsapp_webhook_events (
  key         text PRIMARY KEY,
  received_at timestamptz NOT NULL DEFAULT now()
);

-- Переписка с клиентами. Номер и текст зашифрованы приложением (AES-256-GCM), для поиска беседы — HMAC номера.
CREATE TABLE IF NOT EXISTS whatsapp_messages (
  id          bigserial PRIMARY KEY,
  contact     text NOT NULL,
  phone_enc   bytea NOT NULL,
  direction   text NOT NULL CHECK (direction IN ('in','out')),
  kind        text NOT NULL,
  body_enc    bytea NOT NULL,
  wamid_hash  text,
  status      text NOT NULL CHECK (status IN ('received','draft','sending','sent','delivered','read','failed','unknown','cancelled')),
  created_by  bigint REFERENCES users(id),
  sent_by     bigint REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  sent_at     timestamptz
);
CREATE INDEX IF NOT EXISTS whatsapp_messages_contact_idx ON whatsapp_messages (contact, id);
CREATE INDEX IF NOT EXISTS whatsapp_messages_wamid_idx ON whatsapp_messages (wamid_hash) WHERE wamid_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS whatsapp_messages_created_by_idx ON whatsapp_messages (created_by);
CREATE INDEX IF NOT EXISTS whatsapp_messages_sent_by_idx ON whatsapp_messages (sent_by);
