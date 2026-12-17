-- IFZI live mining leaderboard and server-authoritative daily reward wheel.
-- Wheel prizes are paid from the existing IFZI community pool and recorded in pool_ledger.
-- One spin per 24 hours; one monthly jackpot entry per unique user.

CREATE SCHEMA IF NOT EXISTS private;

CREATE TABLE IF NOT EXISTS public.wheel_months (
  month_key text PRIMARY KEY,
  spin_budget_raw text NOT NULL DEFAULT '400000000000000',
  spin_distributed_raw text NOT NULL DEFAULT '0',
  jackpot_reserved_raw text NOT NULL DEFAULT '0',
  jackpot_awarded_user_id text REFERENCES public.users(id),
  jackpot_awarded_at bigint,
  jackpot_drawn_at bigint,
  created_at bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS public.wheel_entries (
  month_key text NOT NULL REFERENCES public.wheel_months(month_key),
  user_id text NOT NULL REFERENCES public.users(id),
  created_at bigint NOT NULL,
  PRIMARY KEY (month_key, user_id)
);

CREATE TABLE IF NOT EXISTS public.wheel_spins (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES public.users(id),
  month_key text NOT NULL REFERENCES public.wheel_months(month_key),
  reward_tokens bigint NOT NULL CHECK (reward_tokens IN (10,20,50,100,1000,10000,50000)),
  reward_raw text NOT NULL,
  spin_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS wheel_spins_user_time_idx ON public.wheel_spins(user_id, spin_at DESC);
CREATE INDEX IF NOT EXISTS wheel_spins_month_idx ON public.wheel_spins(month_key, spin_at DESC);

CREATE TABLE IF NOT EXISTS public.wheel_cooldowns (
  user_id text PRIMARY KEY REFERENCES public.users(id),
  next_spin_at bigint NOT NULL,
  last_spin_at bigint NOT NULL
);

ALTER TABLE public.wheel_months ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.wheel_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.wheel_spins ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.wheel_cooldowns ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.wheel_months, public.wheel_entries, public.wheel_spins, public.wheel_cooldowns FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.wheel_months, public.wheel_entries, public.wheel_spins, public.wheel_cooldowns TO postgres, service_role;

ALTER TABLE public.pool_ledger DROP CONSTRAINT IF EXISTS pool_ledger_event_type_check;
ALTER TABLE public.pool_ledger
  ADD CONSTRAINT pool_ledger_event_type_check
  CHECK (event_type = ANY (ARRAY[
    'mining_claim','referral','referral_signup','withdrawal_paid','withdrawal_refund',
    'manual_bonus','boost_task','task_reward','daily_checkin','wheel_reward','wheel_jackpot'
  ]::text[]));

REVOKE ALL ON SCHEMA private FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA private TO postgres, service_role;

CREATE OR REPLACE FUNCTION private.ifzi_spin_wheel(
  p_user_id text,p_reward_tokens bigint,p_spin_id text,p_now bigint,p_month_key text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public, private
AS $function$
DECLARE
  v_reward_raw numeric;
  v_jackpot_raw numeric := 100000000000000;
  v_month record;
  v_old record;
  v_winner text;
  v_winner_tg text;
  v_awards jsonb := '[]'::jsonb;
  v_next_spin bigint;
  v_rows integer;
BEGIN
  IF p_reward_tokens NOT IN (10,20,50,100,1000,10000,50000) THEN RAISE EXCEPTION 'WHEEL_INVALID_PRIZE'; END IF;
  IF p_month_key !~ '^\\d{4}-\\d{2}$' THEN RAISE EXCEPTION 'WHEEL_INVALID_MONTH'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext(p_user_id));

  INSERT INTO public.wheel_months(month_key,spin_budget_raw,spin_distributed_raw,jackpot_reserved_raw,created_at)
  VALUES(p_month_key,'400000000000000','0','0',p_now) ON CONFLICT(month_key) DO NOTHING;
  SELECT * INTO v_month FROM public.wheel_months WHERE month_key=p_month_key FOR UPDATE;

  IF v_month.jackpot_reserved_raw='0' AND v_month.jackpot_awarded_user_id IS NULL THEN
    UPDATE public.pool_state
    SET reserved_raw=(CAST(reserved_raw AS NUMERIC)+v_jackpot_raw)::text
    WHERE id=1 AND CAST(total_raw AS NUMERIC)-CAST(distributed_raw AS NUMERIC)-CAST(reserved_raw AS NUMERIC)>=v_jackpot_raw;
    GET DIAGNOSTICS v_rows=ROW_COUNT;
    IF v_rows=1 THEN
      UPDATE public.wheel_months SET jackpot_reserved_raw=v_jackpot_raw::text WHERE month_key=p_month_key;
      SELECT * INTO v_month FROM public.wheel_months WHERE month_key=p_month_key FOR UPDATE;
    END IF;
  END IF;

  IF CAST(v_month.jackpot_reserved_raw AS NUMERIC)>0 THEN
    INSERT INTO public.wheel_entries(month_key,user_id,created_at)
    VALUES(p_month_key,p_user_id,p_now) ON CONFLICT(month_key,user_id) DO NOTHING;
  END IF;

  FOR v_old IN
    SELECT month_key,jackpot_reserved_raw FROM public.wheel_months
    WHERE month_key<p_month_key AND jackpot_awarded_user_id IS NULL
      AND CAST(jackpot_reserved_raw AS NUMERIC)>0
    ORDER BY month_key FOR UPDATE
  LOOP
    SELECT e.user_id INTO v_winner
    FROM public.wheel_entries e JOIN public.users u ON u.id=e.user_id AND u.wallet_status='approved'
    WHERE e.month_key=v_old.month_key ORDER BY gen_random_uuid() LIMIT 1;

    IF v_winner IS NOT NULL THEN
      SELECT telegram_id INTO v_winner_tg FROM public.users WHERE id=v_winner;
      UPDATE public.wheel_months
      SET jackpot_awarded_user_id=v_winner,jackpot_awarded_at=p_now,jackpot_drawn_at=p_now,jackpot_reserved_raw='0'
      WHERE month_key=v_old.month_key AND jackpot_awarded_user_id IS NULL;
      GET DIAGNOSTICS v_rows=ROW_COUNT;
      IF v_rows=1 THEN
        UPDATE public.pool_state
        SET reserved_raw=(CAST(reserved_raw AS NUMERIC)-CAST(v_old.jackpot_reserved_raw AS NUMERIC))::text,
            distributed_raw=(CAST(distributed_raw AS NUMERIC)+CAST(v_old.jackpot_reserved_raw AS NUMERIC))::text
        WHERE id=1 AND CAST(reserved_raw AS NUMERIC)>=CAST(v_old.jackpot_reserved_raw AS NUMERIC);
        GET DIAGNOSTICS v_rows=ROW_COUNT;
        IF v_rows<>1 THEN RAISE EXCEPTION 'WHEEL_JACKPOT_RESERVE_MISMATCH'; END IF;
        INSERT INTO public.pool_ledger(id,event_type,user_id,amount_raw,reference_id,created_at)
        VALUES(gen_random_uuid()::text,'wheel_jackpot',v_winner,v_old.jackpot_reserved_raw,'wheel-jackpot:'||v_old.month_key,p_now);
        INSERT INTO public.reward_balances(user_id,available_raw,total_earned_raw,total_referral_raw)
        VALUES(v_winner,v_old.jackpot_reserved_raw,v_old.jackpot_reserved_raw,'0')
        ON CONFLICT(user_id) DO UPDATE SET
          available_raw=(CAST(public.reward_balances.available_raw AS NUMERIC)+CAST(EXCLUDED.available_raw AS NUMERIC))::text,
          total_earned_raw=(CAST(public.reward_balances.total_earned_raw AS NUMERIC)+CAST(EXCLUDED.total_earned_raw AS NUMERIC))::text;
        v_awards := v_awards || jsonb_build_array(jsonb_build_object(
          'month_key',v_old.month_key,'user_id',v_winner,'telegram_id',v_winner_tg,'reward_tokens',100000
        ));
      END IF;
    ELSE
      UPDATE public.wheel_months SET jackpot_drawn_at=p_now,jackpot_reserved_raw='0'
      WHERE month_key=v_old.month_key AND jackpot_awarded_user_id IS NULL;
      GET DIAGNOSTICS v_rows=ROW_COUNT;
      IF v_rows=1 THEN
        UPDATE public.pool_state
        SET reserved_raw=(CAST(reserved_raw AS NUMERIC)-CAST(v_old.jackpot_reserved_raw AS NUMERIC))::text
        WHERE id=1 AND CAST(reserved_raw AS NUMERIC)>=CAST(v_old.jackpot_reserved_raw AS NUMERIC);
        GET DIAGNOSTICS v_rows=ROW_COUNT;
        IF v_rows<>1 THEN RAISE EXCEPTION 'WHEEL_JACKPOT_RELEASE_MISMATCH'; END IF;
      END IF;
    END IF;
  END LOOP;

  SELECT next_spin_at INTO v_next_spin FROM public.wheel_cooldowns WHERE user_id=p_user_id FOR UPDATE;
  IF FOUND AND v_next_spin>p_now THEN RAISE EXCEPTION 'WHEEL_COOLDOWN:%',v_next_spin; END IF;

  SELECT * INTO v_month FROM public.wheel_months WHERE month_key=p_month_key FOR UPDATE;
  v_reward_raw := p_reward_tokens::numeric*1000000000;
  IF CAST(v_month.spin_distributed_raw AS NUMERIC)+v_reward_raw>CAST(v_month.spin_budget_raw AS NUMERIC) THEN
    RAISE EXCEPTION 'WHEEL_MONTHLY_BUDGET_EXHAUSTED';
  END IF;

  UPDATE public.pool_state
  SET distributed_raw=(CAST(distributed_raw AS NUMERIC)+v_reward_raw)::text
  WHERE id=1 AND CAST(total_raw AS NUMERIC)-CAST(distributed_raw AS NUMERIC)-CAST(reserved_raw AS NUMERIC)>=v_reward_raw;
  GET DIAGNOSTICS v_rows=ROW_COUNT;
  IF v_rows<>1 THEN RAISE EXCEPTION 'WHEEL_POOL_EXHAUSTED'; END IF;

  UPDATE public.wheel_months
  SET spin_distributed_raw=(CAST(spin_distributed_raw AS NUMERIC)+v_reward_raw)::text
  WHERE month_key=p_month_key;

  INSERT INTO public.wheel_spins(id,user_id,month_key,reward_tokens,reward_raw,spin_at)
  VALUES(p_spin_id,p_user_id,p_month_key,p_reward_tokens,v_reward_raw::text,p_now);
  INSERT INTO public.pool_ledger(id,event_type,user_id,amount_raw,reference_id,created_at)
  VALUES(gen_random_uuid()::text,'wheel_reward',p_user_id,v_reward_raw::text,p_spin_id,p_now);

  INSERT INTO public.reward_balances(user_id,available_raw,total_earned_raw,total_referral_raw)
  VALUES(p_user_id,v_reward_raw::text,v_reward_raw::text,'0')
  ON CONFLICT(user_id) DO UPDATE SET
    available_raw=(CAST(public.reward_balances.available_raw AS NUMERIC)+CAST(EXCLUDED.available_raw AS NUMERIC))::text,
    total_earned_raw=(CAST(public.reward_balances.total_earned_raw AS NUMERIC)+CAST(EXCLUDED.total_earned_raw AS NUMERIC))::text;

  INSERT INTO public.wheel_cooldowns(user_id,next_spin_at,last_spin_at)
  VALUES(p_user_id,p_now+86400,p_now)
  ON CONFLICT(user_id) DO UPDATE SET next_spin_at=EXCLUDED.next_spin_at,last_spin_at=EXCLUDED.last_spin_at;

  RETURN jsonb_build_object(
    'ok',true,'spin_id',p_spin_id,'month_key',p_month_key,'reward_tokens',p_reward_tokens,
    'reward_raw',v_reward_raw::text,'next_spin_at',p_now+86400,
    'monthly_jackpot_reserved',CAST(v_month.jackpot_reserved_raw AS NUMERIC)>0,
    'monthly_jackpot',100000,'jackpot_awards',v_awards
  );
END;
$function$;

REVOKE ALL ON FUNCTION private.ifzi_spin_wheel(text,bigint,text,bigint,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.ifzi_spin_wheel(text,bigint,text,bigint,text) TO postgres, service_role;
