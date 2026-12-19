-- Keep the three-hour cooldown anchored to the most recent successful wheel spin,
-- including referral bonus spins. The wrapper temporarily clears the cooldown
-- to authorize a bonus spin; after that spin it must start a fresh 3-hour timer.
CREATE OR REPLACE FUNCTION private.ifzi_spin_wheel_with_bonus(
  p_user_id text,
  p_reward_tokens bigint,
  p_spin_id text,
  p_now bigint,
  p_month_key text
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'public', 'private'
AS $function$
DECLARE
  v_next_spin bigint;
  v_bonus_id text;
  v_result jsonb;
  v_remaining integer;
BEGIN
  SELECT next_spin_at INTO v_next_spin
  FROM public.wheel_cooldowns
  WHERE user_id=p_user_id
  FOR UPDATE;

  IF FOUND AND v_next_spin>p_now THEN
    SELECT id INTO v_bonus_id
    FROM public.wheel_bonus_spins
    WHERE user_id=p_user_id AND consumed_at IS NULL
    ORDER BY credited_at,id
    LIMIT 1
    FOR UPDATE SKIP LOCKED;

    IF v_bonus_id IS NULL THEN
      RETURN private.ifzi_spin_wheel(p_user_id,p_reward_tokens,p_spin_id,p_now,p_month_key);
    END IF;

    UPDATE public.wheel_bonus_spins
    SET consumed_at=p_now,used_spin_id=p_spin_id
    WHERE id=v_bonus_id AND consumed_at IS NULL;

    UPDATE public.wheel_cooldowns
    SET next_spin_at=p_now
    WHERE user_id=p_user_id;

    v_result := private.ifzi_spin_wheel(p_user_id,p_reward_tokens,p_spin_id,p_now,p_month_key);

    UPDATE public.wheel_cooldowns
    SET next_spin_at=p_now+10800,last_spin_at=p_now
    WHERE user_id=p_user_id;

    SELECT COUNT(*) INTO v_remaining
    FROM public.wheel_bonus_spins
    WHERE user_id=p_user_id AND consumed_at IS NULL;

    RETURN v_result || jsonb_build_object(
      'bonus_spin_used',true,
      'bonus_spins_remaining',v_remaining,
      'next_spin_at',p_now+10800
    );
  END IF;

  v_result := private.ifzi_spin_wheel(p_user_id,p_reward_tokens,p_spin_id,p_now,p_month_key);

  SELECT COUNT(*) INTO v_remaining
  FROM public.wheel_bonus_spins
  WHERE user_id=p_user_id AND consumed_at IS NULL;

  RETURN v_result || jsonb_build_object(
    'bonus_spin_used',false,
    'bonus_spins_remaining',v_remaining
  );
END;
$function$;

-- Repair existing rows to use exactly three hours from the latest spin.
UPDATE public.wheel_cooldowns
SET next_spin_at=last_spin_at+10800
WHERE last_spin_at>0
  AND next_spin_at IS DISTINCT FROM last_spin_at+10800;
