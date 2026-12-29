select cron.schedule(
  'ifzi-mining-ready-reminders',
  '*/2 * * * *',
  $job$
    select net.http_post(
      url := 'https://ujaohrvinlqyicnkqjwi.supabase.co/functions/v1/ifzi-api/api/cron/mining-ready-reminders',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-ifzi-cron-secret',
        (select value from public.ifzi_runtime_config where key = 'telegram_daily_reminder_secret')
      ),
      body := '{}'::jsonb,
      timeout_milliseconds := 10000
    );
  $job$
);