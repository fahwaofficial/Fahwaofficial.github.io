-- User-selected Mini App language and resumable Telegram broadcasts.
-- Additive only; no existing user, reward, or transaction records are modified.
CREATE TABLE IF NOT EXISTS public.telegram_user_preferences (
  telegram_id text PRIMARY KEY CHECK (telegram_id ~ '^[0-9]{5,20}
    CHECK (preferred_language IN ('en','fa','ar','ru','es','fr','de','zh','tr')),
  updated_at bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS public.telegram_broadcast_jobs (
  id text PRIMARY KEY,
  job_key text UNIQUE,
  target text NOT NULL CHECK (target IN ('all','approved')),
  message_en text NOT NULL,
  message_fa text,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sending','completed')),
  total_target integer NOT NULL DEFAULT 0 CHECK (total_target >= 0),
  sent_count integer NOT NULL DEFAULT 0 CHECK (sent_count >= 0),
  failed_count integer NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS telegram_broadcast_jobs_created_idx
  ON public.telegram_broadcast_jobs(created_at DESC);

ALTER TABLE public.telegram_user_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.telegram_broadcast_jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.telegram_user_preferences FROM anon, authenticated;
REVOKE ALL ON public.telegram_broadcast_jobs FROM anon, authenticated;
),
  preferred_language text NOT NULL DEFAULT 'en'
    CHECK (preferred_language IN ('en','fa','ar','ru','es','fr','de','zh','tr')),
  updated_at bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS public.telegram_broadcast_jobs (
  id text PRIMARY KEY,
  job_key text UNIQUE,
  target text NOT NULL CHECK (target IN ('all','approved')),
  message_en text NOT NULL,
  message_fa text,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sending','completed')),
  total_target integer NOT NULL DEFAULT 0 CHECK (total_target >= 0),
  sent_count integer NOT NULL DEFAULT 0 CHECK (sent_count >= 0),
  failed_count integer NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS telegram_broadcast_jobs_created_idx
  ON public.telegram_broadcast_jobs(created_at DESC);

ALTER TABLE public.user_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.telegram_broadcast_jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.user_preferences FROM anon, authenticated;
REVOKE ALL ON public.telegram_broadcast_jobs FROM anon, authenticated;
