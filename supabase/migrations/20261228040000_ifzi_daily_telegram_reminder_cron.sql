-- Daily IFZI Telegram reminder.
-- The Edge Function checks the secret stored below and sends language-aware
-- messages in resumable batches. The job starts at 14:30 UTC (18:00 Tehran).
-- This migration is additive; it does not change balances or token transfers.

INSERT INTO public.ifzi_runtime_config(key,value,updated_at)
VALUES (
  'telegram_daily_reminder_secret',
  replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
  floor(extract(epoch from now()))::bigint
)
ON CONFLICT (key) DO NOTHING;

CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;

-- Avoid duplicate schedules if this migration is manually re-applied.
SELECT cron.unschedule(jobid)
FROM cron.job
WHERE jobname = 'ifzi-daily-telegram-reminder';

SELECT cron.schedule(
  'ifzi-daily-telegram-reminder',
  '* * * * *',
  $$
    SELECT net.http_post(
      url := 'https://ujaohrvinlqyicnkqjwi.supabase.co/functions/v1/ifzi-api/api/cron/telegram/daily-reminder',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-ifzi-cron-secret',
        (SELECT value FROM public.ifzi_runtime_config WHERE key = 'telegram_daily_reminder_secret')
      ),
      body := '{}'::jsonb,
      timeout_milliseconds := 10000
    ) AS request_id;
  $$
);
