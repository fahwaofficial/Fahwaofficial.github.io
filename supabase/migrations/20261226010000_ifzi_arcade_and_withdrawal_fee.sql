-- IFZI arcade: compact server-authoritative game state; withdrawal fee accounting.
-- Additive only: existing balances, withdrawals and reward history are not rewritten.
ALTER TABLE public.withdrawals
  ADD COLUMN IF NOT EXISTS fee_raw text,
  ADD COLUMN IF NOT EXISTS payout_raw text;

-- Level 0 is a valid no-holding withdrawal tier; preserve all historical levels.
ALTER TABLE public.withdrawals DROP CONSTRAINT IF EXISTS withdrawals_request_level_range;
ALTER TABLE public.withdrawals ADD CONSTRAINT withdrawals_request_level_range CHECK (request_level IS NULL OR (request_level >= 0 AND request_level <= 11));

-- Permit the new server-verified arcade reward event without changing existing ledger rows.
ALTER TABLE public.pool_ledger DROP CONSTRAINT IF EXISTS pool_ledger_event_type_check;
ALTER TABLE public.pool_ledger ADD CONSTRAINT pool_ledger_event_type_check CHECK (event_type = ANY (ARRAY['mining_claim','referral','referral_signup','withdrawal_paid','withdrawal_refund','manual_bonus','boost_task','task_reward','daily_checkin','wheel_reward','wheel_jackpot','mining_rate_adjustment','arcade_reward']));

CREATE TABLE IF NOT EXISTS public.withdrawal_fee_ledger (
  id text PRIMARY KEY,
  withdrawal_id text NOT NULL UNIQUE REFERENCES public.withdrawals(id) ON DELETE RESTRICT,
  user_id text NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  fee_raw text NOT NULL CHECK (fee_raw ~ '^[0-9]+$'),
  payout_raw text NOT NULL CHECK (payout_raw ~ '^[0-9]+$'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','available','reversed','transferred')),
  distribution_tx_hash text,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS withdrawal_fee_ledger_status_created_idx
  ON public.withdrawal_fee_ledger(status, created_at DESC);

-- One compact row per player for the 7-ball / 3-hour refill state.
CREATE TABLE IF NOT EXISTS public.arcade_players (
  user_id text PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  balls_remaining smallint NOT NULL DEFAULT 7 CHECK (balls_remaining BETWEEN 0 AND 7),
  next_refill_at bigint NOT NULL DEFAULT 0,
  best_score integer NOT NULL DEFAULT 0 CHECK (best_score >= 0),
  updated_at bigint NOT NULL
);

-- One row per round, never per animation frame. A maximum of seven shot inputs
-- is retained for audit/idempotency; old balances are untouched.
CREATE TABLE IF NOT EXISTS public.arcade_rounds (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  shots_used smallint NOT NULL DEFAULT 0 CHECK (shots_used BETWEEN 0 AND 7),
  knocked_ids integer[] NOT NULL DEFAULT ARRAY[]::integer[],
  shots_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  reward_raw text NOT NULL DEFAULT '0' CHECK (reward_raw ~ '^[0-9]+$'),
  reserved_raw text NOT NULL CHECK (reserved_raw ~ '^[0-9]+$'),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','completed','expired')),
  last_shot_no smallint,
  last_result jsonb,
  expires_at bigint NOT NULL,
  created_at bigint NOT NULL,
  completed_at bigint
);
CREATE UNIQUE INDEX IF NOT EXISTS arcade_rounds_one_active_per_user
  ON public.arcade_rounds(user_id) WHERE status='active';
CREATE INDEX IF NOT EXISTS arcade_rounds_user_created_idx
  ON public.arcade_rounds(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS arcade_rounds_retention_idx
  ON public.arcade_rounds(status, created_at);

-- These records are accessed only by the authenticated Edge Function's
-- server-side database connection; no client policies are added.
ALTER TABLE public.withdrawal_fee_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.arcade_players ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.arcade_rounds ENABLE ROW LEVEL SECURITY;

-- Effective time is stamped when this additive migration is applied. Payments
-- before it retain the former reward; confirmations from then on receive 5,000.
CREATE TABLE IF NOT EXISTS public.ifzi_runtime_config (
  key text PRIMARY KEY,
  value text NOT NULL,
  updated_at bigint NOT NULL
);
INSERT INTO public.ifzi_runtime_config(key,value,updated_at)
VALUES ('boost_task_reward_effective_at',
        floor(extract(epoch from now()))::bigint::text,
        floor(extract(epoch from now()))::bigint)
ON CONFLICT (key) DO NOTHING;
ALTER TABLE public.ifzi_runtime_config ENABLE ROW LEVEL SECURITY;
