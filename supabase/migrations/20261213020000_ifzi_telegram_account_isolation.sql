-- Give each Telegram numeric ID its own IFZI account, even when two accounts use the same TON payout wallet.
-- Wallet addresses are payout destinations, not account identifiers. Existing user rows and balances are preserved.
ALTER TABLE public.users DROP CONSTRAINT IF EXISTS users_wallet_raw_key;
DROP INDEX IF EXISTS public.users_wallet_raw_key;

-- The second official Telegram task must be accepted by task_submissions.
ALTER TABLE public.task_submissions DROP CONSTRAINT IF EXISTS task_submissions_task_key_check;
ALTER TABLE public.task_submissions
  ADD CONSTRAINT task_submissions_task_key_check
  CHECK (task_key IN ('telegram','telegram_ifzi_token','youtube','x'));

CREATE INDEX IF NOT EXISTS idx_users_wallet_raw ON public.users(wallet_raw);

-- Prevent simultaneous verification clicks from creating multiple active rewards for one account/task.
CREATE UNIQUE INDEX IF NOT EXISTS idx_task_submissions_one_active_per_user_task
  ON public.task_submissions(user_id,task_key)
  WHERE status IN ('pending','approved');
