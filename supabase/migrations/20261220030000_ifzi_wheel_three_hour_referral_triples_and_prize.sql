-- IFZI wheel hardening: exactly 3 hours per spin, 3 bonus spins per valid referral,
-- and permit the configured 100,000 IFZI wheel prize in both SQL guards.
BEGIN;

ALTER TABLE public.wheel_spins
  DROP CONSTRAINT IF EXISTS wheel_spins_reward_tokens_check;
ALTER TABLE public.wheel_spins
  ADD CONSTRAINT wheel_spins_reward_tokens_check
  CHECK (reward_tokens = ANY (ARRAY[10,20,50,100,1000,10000,50000,100000]::bigint[]));

DO $migration$
DECLARE
  v_definition text;
  v_updated text;
BEGIN
  v_definition := pg_get_functiondef(
    'private.ifzi_spin_wheel(text,bigint,text,bigint,text)'::regprocedure
  );
  v_updated := replace(
    v_definition,
    'p_reward_tokens NOT IN (10,20,50,100,1000,10000,50000)',
    'p_reward_tokens NOT IN (10,20,50,100,1000,10000,50000,100000)'
  );
  IF v_updated = v_definition THEN
    RAISE EXCEPTION 'Could not safely update IFZI wheel prize allow-list';
  END IF;
  EXECUTE v_updated;
END;
$migration$;

-- One referral must be able to own three separate, independently consumable spins.
ALTER TABLE public.wheel_bonus_spins
  DROP CONSTRAINT IF EXISTS wheel_bonus_spins_referred_user_id_key;

-- Existing valid referrals already have one unused spin; add two more for each.
WITH current_counts AS (
  SELECT user_id,referred_user_id,MIN(credited_at) AS credited_at,COUNT(*)::integer AS spin_count
  FROM public.wheel_bonus_spins
  GROUP BY user_id,referred_user_id
), missing_spins AS (
  SELECT c.user_id,c.referred_user_id,c.credited_at
  FROM current_counts c
  CROSS JOIN LATERAL generate_series(1,GREATEST(0,3-c.spin_count))
)
INSERT INTO public.wheel_bonus_spins(id,user_id,referred_user_id,credited_at)
SELECT gen_random_uuid()::text,user_id,referred_user_id,credited_at
FROM missing_spins;

CREATE OR REPLACE FUNCTION private.ifzi_referral_link_reward()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'pg_catalog','public','private'
AS $function$
DECLARE
  v_now bigint;
  v_invitee text;
BEGIN
  IF OLD.referred_by IS NULL AND NEW.referred_by IS NOT NULL THEN
    v_now := COALESCE(NEW.updated_at,NEW.created_at,extract(epoch from now())::bigint);
    v_invitee := COALESCE(NULLIF(NEW.telegram_username,''),NEW.telegram_id,'کاربر جدید');

    INSERT INTO public.wheel_bonus_spins(id,user_id,referred_user_id,credited_at)
    SELECT gen_random_uuid()::text,NEW.referred_by,NEW.id,v_now
    FROM generate_series(1,3);

    INSERT INTO public.user_notifications(id,user_id,event_key,kind,title,body,created_at)
    VALUES(
      gen_random_uuid()::text,
      NEW.referred_by,
      'referral:'||NEW.id,
      'referral',
      'دعوت موفق',
      'دعوت '||v_invitee||' با موفقیت ثبت شد؛ ۳ چرخش هدیه به گردونه اضافه شد.',
      v_now
    )
    ON CONFLICT(event_key) DO NOTHING;
  END IF;
  RETURN NEW;
END;
$function$;

UPDATE public.user_notifications
SET body=replace(replace(body,'۱ چرخش هدیه','۳ چرخش هدیه'),'1 bonus spin','3 bonus spins')
WHERE event_key LIKE 'referral:%';

COMMIT;
