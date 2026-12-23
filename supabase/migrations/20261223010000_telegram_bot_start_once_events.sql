CREATE TABLE IF NOT EXISTS public.telegram_bot_events (
  telegram_id text NOT NULL,
  event_key text NOT NULL,
  chat_id text NOT NULL,
  created_at bigint NOT NULL,
  PRIMARY KEY (telegram_id, event_key)
);

ALTER TABLE public.telegram_bot_events ENABLE ROW LEVEL SECURITY;
