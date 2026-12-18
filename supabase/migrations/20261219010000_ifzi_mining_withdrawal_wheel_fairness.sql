-- IFZI production fairness, wheel cadence, and anti-duplication guards.
-- Safe to re-run: tables/indexes are IF NOT EXISTS and compensation is cycle-idempotent.

CREATE TABLE IF NOT EXISTS public.mining_rate_adjustments (
  cycle_id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  original_gross_raw text NOT NULL,
  expected_gross_raw text NOT NULL,
  adjustment_raw text NOT NULL,
  reason text NOT NULL,
  created_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS mining_rate_adjustments_user_created_idx
  ON public.mining_rate_adjustments(user_id, created_at DESC);
ALTER TABLE public.mining_rate_adjustments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.mining_rate_adjustments FROM PUBLIC, anon, authenticated;

CREATE TABLE IF NOT EXISTS public.daily_task_windows (
  cycle_id text PRIMARY KEY REFERENCES public.mining_cycles(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  opened_at bigint NOT NULL,
  expires_at bigint NOT NULL,
  claimed_at bigint
);
CREATE INDEX IF NOT EXISTS daily_task_windows_user_expiry_idx
  ON public.daily_task_windows(user_id, expires_at DESC);
ALTER TABLE public.daily_task_windows ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.daily_task_windows FROM PUBLIC, anon, authenticated;

ALTER TABLE public.pool_ledger DROP CONSTRAINT IF EXISTS pool_ledger_event_type_check;
ALTER TABLE public.pool_ledger ADD CONSTRAINT pool_ledger_event_type_check
CHECK (event_type = ANY (ARRAY[
  'mining_claim','referral','referral_signup','withdrawal_paid','withdrawal_refund',
  'manual_bonus','boost_task','task_reward','daily_checkin','wheel_reward',
  'wheel_jackpot','mining_rate_adjustment'
]::text[]));

DO $$
DECLARE
  fn_def text;
  r record;
  v_adjustment numeric;
  v_available numeric;
  v_rate_tokens numeric;
  v_bonus_percent numeric;
  v_balance_tokens numeric;
BEGIN
  SELECT pg_get_functiondef('private.ifzi_spin_wheel(text,bigint,text,bigint,text)'::regprocedure)
    INTO fn_def;
  fn_def := replace(fn_def, 'p_now+86400', 'p_now+10800');
  fn_def := replace(fn_def, '24-hour cooldown', '3-hour cooldown');
  EXECUTE fn_def;

  UPDATE public.wheel_cooldowns
  SET next_spin_at = LEAST(next_spin_at, last_spin_at + 10800)
  WHERE last_spin_at IS NOT NULL AND next_spin_at > last_spin_at + 10800;

  SELECT CAST(total_raw AS numeric)-CAST(distributed_raw AS numeric)-CAST(reserved_raw AS numeric)
    INTO v_available FROM public.pool_state WHERE id=1 FOR UPDATE;

  -- Compensate only Level 11 claims made in 750-rate cycles after the first observed
  -- 60,000 IFZI/day cycle. Pre-upgrade cycles remain untouched.
  FOR r IN
    SELECT cl.cycle_id,cl.user_id,cl.gross_raw
    FROM public.claims cl
    JOIN public.mining_cycles mc ON mc.id=cl.cycle_id
    WHERE mc.level=11 AND mc.daily_rate_raw='750000000000' AND mc.status='claimed'
      AND mc.started_at >= 1797222586
      AND NOT EXISTS(SELECT 1 FROM public.mining_rate_adjustments a WHERE a.cycle_id=mc.id)
    ORDER BY mc.started_at
  LOOP
    v_adjustment := 60000000000000::numeric - CAST(r.gross_raw AS numeric);
    IF v_adjustment > 0 THEN
      IF v_available < v_adjustment THEN
        RAISE EXCEPTION 'Insufficient mining pool allocation for compensation';
      END IF;
      INSERT INTO public.mining_rate_adjustments(
        cycle_id,user_id,original_gross_raw,expected_gross_raw,adjustment_raw,reason,created_at
      ) VALUES (
        r.cycle_id,r.user_id,r.gross_raw,'60000000000000',v_adjustment::text,
        'Level 11 rate correction from the first observed 60,000 IFZI/day cycle onward',
        floor(extract(epoch from clock_timestamp()))::bigint
      ) ON CONFLICT(cycle_id) DO NOTHING;
      IF FOUND THEN
        UPDATE public.pool_state
        SET distributed_raw=(CAST(distributed_raw AS numeric)+v_adjustment)::text
        WHERE id=1
          AND CAST(total_raw AS numeric)-CAST(distributed_raw AS numeric)-CAST(reserved_raw AS numeric)>=v_adjustment;
        IF NOT FOUND THEN RAISE EXCEPTION 'Pool allocation changed during mining compensation'; END IF;

        INSERT INTO public.pool_ledger(id,event_type,user_id,amount_raw,reference_id,created_at)
        VALUES(gen_random_uuid()::text,'mining_rate_adjustment',r.user_id,v_adjustment::text,
          'mining-rate-adjustment:'||r.cycle_id,floor(extract(epoch from clock_timestamp()))::bigint);

        INSERT INTO public.reward_balances(user_id,available_raw,total_earned_raw,total_referral_raw)
        VALUES(r.user_id,v_adjustment::text,v_adjustment::text,'0')
        ON CONFLICT(user_id) DO UPDATE SET
          available_raw=(CAST(public.reward_balances.available_raw AS numeric)+CAST(EXCLUDED.available_raw AS numeric))::text,
          total_earned_raw=(CAST(public.reward_balances.total_earned_raw AS numeric)+CAST(EXCLUDED.total_earned_raw AS numeric))::text;

        INSERT INTO public.admin_audit(id,action,target_type,target_id,details,created_at)
        VALUES(gen_random_uuid()::text,'mining_rate_adjustment','mining_cycle',r.cycle_id,
          'credited_raw='||v_adjustment::text,floor(extract(epoch from clock_timestamp()))::bigint);
        v_available := v_available-v_adjustment;
      END IF;
    END IF;
  END LOOP;

  -- Correct still-running Level 11 cycles without ever reducing an earned rate.
  FOR r IN
    SELECT mc.id,mc.daily_rate_raw,
      GREATEST(COALESCE(sc.balance_raw::numeric,0),COALESCE(rb.available_raw::numeric,0)) AS balance_raw
    FROM public.mining_cycles mc
    LEFT JOIN public.reward_balances rb ON rb.user_id=mc.user_id
    LEFT JOIN public.ifzi_season_balance_cache sc ON sc.user_id=mc.user_id
    WHERE mc.status='running' AND mc.level=11 AND mc.started_at >= 1797222586
  LOOP
    v_balance_tokens := floor(r.balance_raw/1000000000);
    v_bonus_percent := LEAST(100,GREATEST(0,floor((v_balance_tokens-2000000)/100000)));
    v_rate_tokens := 60000+(600*v_bonus_percent);
    IF v_rate_tokens*1000000000 > CAST(r.daily_rate_raw AS numeric) THEN
      UPDATE public.mining_cycles
      SET daily_rate_raw=(v_rate_tokens*1000000000)::text,
          gross_reward_raw=(v_rate_tokens*1000000000)::text
      WHERE id=r.id AND status='running'
        AND CAST(daily_rate_raw AS numeric)<v_rate_tokens*1000000000;
    END IF;
  END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS mining_cycles_one_active_per_user
  ON public.mining_cycles(user_id) WHERE status IN ('running','completed');
CREATE UNIQUE INDEX IF NOT EXISTS withdrawals_one_active_per_user
  ON public.withdrawals(user_id) WHERE status IN ('pending','approved');
CREATE UNIQUE INDEX IF NOT EXISTS ton_boost_payments_one_completed_per_user
  ON public.ton_boost_payments(user_id) WHERE status IN ('pending_manual','paid','verified');
