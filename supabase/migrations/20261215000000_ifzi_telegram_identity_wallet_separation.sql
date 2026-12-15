-- Keep a strict one-to-one account pairing: one verified Telegram ID per account
-- and one TON wallet per account. Do not drop users_wallet_raw_key.
-- Existing user IDs, balances, mining cycles, claims and withdrawal history remain unchanged.

-- Accept all configured official task keys, including the IFZI token task.
ALTER TABLE public.task_submissions DROP CONSTRAINT IF EXISTS task_submissions_task_key_check;
ALTER TABLE public.task_submissions
  ADD CONSTRAINT task_submissions_task_key_check
  CHECK (task_key IN ('telegram','telegram_ifzi_token','youtube','x'));
