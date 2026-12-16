-- Allow the existing one-time inviter signup reward to be recorded in the shared pool ledger.
-- Additive constraint expansion only; no balances or historical ledger rows are changed.
ALTER TABLE public.pool_ledger
  DROP CONSTRAINT IF EXISTS pool_ledger_event_type_check;

ALTER TABLE public.pool_ledger
  ADD CONSTRAINT pool_ledger_event_type_check
  CHECK (event_type = ANY (ARRAY[
    'mining_claim'::text,
    'referral'::text,
    'referral_signup'::text,
    'withdrawal_paid'::text,
    'withdrawal_refund'::text,
    'manual_bonus'::text,
    'boost_task'::text,
    'task_reward'::text,
    'daily_checkin'::text
  ])) NOT VALID;

ALTER TABLE public.pool_ledger
  VALIDATE CONSTRAINT pool_ledger_event_type_check;
