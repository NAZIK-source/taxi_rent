-- Защита от повторной обработки событий WhatsApp: только хэш ключа события, без содержимого и номеров.
CREATE TABLE IF NOT EXISTS whatsapp_webhook_events (
  key         text PRIMARY KEY,
  received_at timestamptz NOT NULL DEFAULT now()
);
