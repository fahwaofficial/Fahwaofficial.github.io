-- Give every verified Telegram account its own IFZI profile.
-- A TON wallet is a payout destination and may be shared by multiple Telegram accounts.
-- Existing user IDs, balances, mining cycles, claims and withdrawal history are preserved.
ALTER TABLE public.users DROP CONSTRAINT IF EXISTS users_wallet_raw_key;
DROP INDEX IF EXISTS public.users_wallet_raw_key;
CREATE INDEX IF NOT EXISTS idx_users_wallet_raw ON public.users(wallet_raw);

-- Accept all configured official task keys, including the IFZI token task.
ALTER TABLE public.task_submissions DROP CONSTRAINT IF EXISTS task_submissions_task_key_check;
ALTER TABLE public.task_submissions
  ADD CONSTRAINT task_submissions_task_key_check
  CHECK (task_key IN ('telegram','telegram_ifzi_token','youtube','x'));

-- Prevent duplicate active submissions for one account and task.
CREATE UNIQUE INDEX IF NOT EXISTS idx_task_submissions_one_active_per_user_task
  ON public.task_submissions(user_id,task_key)
  WHERE status IN ('pending','approved');
