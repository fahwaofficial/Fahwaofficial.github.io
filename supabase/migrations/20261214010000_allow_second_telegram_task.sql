-- The IFZI Token Telegram channel task has its own idempotency key.
-- The original fresh schema allowed only the first Telegram channel key, causing
-- PostgreSQL check-constraint violations (HTTP 500) for the second channel.
alter table public.task_submissions
  drop constraint if exists task_submissions_task_key_check;
alter table public.task_submissions
  add constraint task_submissions_task_key_check
  check (task_key in ('telegram','telegram_ifzi_token','youtube','x'));
