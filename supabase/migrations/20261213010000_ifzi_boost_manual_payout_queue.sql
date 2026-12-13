-- Track manual IFZI boost payouts and allow their queue lifecycle statuses.
ALTER TABLE public.ton_boost_payments
  ADD COLUMN IF NOT EXISTS payout_tx_hash text;

ALTER TABLE public.ton_boost_payments
  DROP CONSTRAINT IF EXISTS ton_boost_payments_status_check;

ALTER TABLE public.ton_boost_payments
  ADD CONSTRAINT ton_boost_payments_status_check
  CHECK (status IN ('pending','verified','rejected','pending_manual','paid'));

CREATE INDEX IF NOT EXISTS ton_boost_payments_status_created_idx
  ON public.ton_boost_payments (status, created_at DESC);

-- Allow the second verified Telegram channel to have its own one-time reward.
ALTER TABLE public.task_submissions
  DROP CONSTRAINT IF EXISTS task_submissions_task_key_check;

ALTER TABLE public.task_submissions
  ADD CONSTRAINT task_submissions_task_key_check
  CHECK (task_key IN ('telegram','telegram_ifzi_token','youtube','x'));
