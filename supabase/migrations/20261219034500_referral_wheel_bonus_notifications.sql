CREATE TABLE IF NOT EXISTS public.wheel_bonus_spins (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  referred_user_id text NOT NULL UNIQUE REFERENCES public.users(id) ON DELETE CASCADE,
  credited_at bigint NOT NULL,
  consumed_at bigint,
  used_spin_id text UNIQUE
);
CREATE INDEX IF NOT EXISTS wheel_bonus_spins_user_available_idx
  ON public.wheel_bonus_spins(user_id,credited_at) WHERE consumed_at IS NULL;

CREATE TABLE IF NOT EXISTS public.user_notifications (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  event_key text NOT NULL UNIQUE,
  kind text NOT NULL,
  title text NOT NULL,
  body text NOT NULL,
  amount_tokens text,
  created_at bigint NOT NULL,
  shown_at bigint
);
CREATE INDEX IF NOT EXISTS user_notifications_unread_idx
  ON public.user_notifications(user_id,created_at) WHERE shown_at IS NULL;

ALTER TABLE public.wheel_bonus_spins ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_notifications ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.wheel_bonus_spins FROM anon, authenticated;
REVOKE ALL ON public.user_notifications FROM anon, authenticated;

CREATE OR REPLACE FUNCTION private.ifzi_referral_link_reward()
RETURNS trigger LANGUAGE plpgsql
SET search_path TO 'pg_catalog','public','private'
AS $$
DECLARE
  v_now bigint;
  v_invitee text;
BEGIN
  IF OLD.referred_by IS NULL AND NEW.referred_by IS NOT NULL THEN
    v_now := COALESCE(NEW.updated_at,NEW.created_at,extract(epoch from now())::bigint);
    v_invitee := COALESCE(NULLIF(NEW.telegram_username,''),NEW.telegram_id,'کاربر جدید');
    INSERT INTO public.wheel_bonus_spins(id,user_id,referred_user_id,credited_at)
    VALUES(gen_random_uuid()::text,NEW.referred_by,NEW.id,v_now)
    ON CONFLICT(referred_user_id) DO NOTHING;
    INSERT INTO public.user_notifications(id,user_id,event_key,kind,title,body,created_at)
    VALUES(gen_random_uuid()::text,NEW.referred_by,'referral:'||NEW.id,'referral','دعوت موفق',
      'دعوت '+v_invitee+' با موفقیت ثبت شد؛ ۱ چرخش هدیه به گردونه اضافه شد.',v_now)
    ON CONFLICT(event_key) DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS ifzi_referral_link_reward ON public.users;
CREATE TRIGGER ifzi_referral_link_reward
AFTER UPDATE OF referred_by ON public.users
FOR EACH ROW EXECUTE FUNCTION private.ifzi_referral_link_reward();

CREATE OR REPLACE FUNCTION private.ifzi_spin_wheel_with_bonus(
  p_user_id text,p_reward_tokens bigint,p_spin_id text,p_now bigint,p_month_key text
) RETURNS jsonb
LANGUAGE plpgsql
SET search_path TO 'pg_catalog','public','private'
AS $$
DECLARE
  v_next_spin bigint;
  v_bonus_id text;
  v_result jsonb;
  v_remaining integer;
BEGIN
  SELECT next_spin_at INTO v_next_spin
  FROM public.wheel_cooldowns WHERE user_id=p_user_id FOR UPDATE;
  IF FOUND AND v_next_spin>p_now THEN
    SELECT id INTO v_bonus_id
    FROM public.wheel_bonus_spins
    WHERE user_id=p_user_id AND consumed_at IS NULL
    ORDER BY credited_at,id LIMIT 1 FOR UPDATE SKIP LOCKED;
    IF v_bonus_id IS NULL THEN
      RETURN private.ifzi_spin_wheel(p_user_id,p_reward_tokens,p_spin_id,p_now,p_month_key);
    END IF;
    UPDATE public.wheel_bonus_spins
    SET consumed_at=p_now,used_spin_id=p_spin_id
    WHERE id=v_bonus_id AND consumed_at IS NULL;
    UPDATE public.wheel_cooldowns SET next_spin_at=p_now WHERE user_id=p_user_id;
    v_result := private.ifzi_spin_wheel(p_user_id,p_reward_tokens,p_spin_id,p_now,p_month_key);
    UPDATE public.wheel_cooldowns SET next_spin_at=v_next_spin,last_spin_at=p_now WHERE user_id=p_user_id;
    SELECT COUNT(*) INTO v_remaining FROM public.wheel_bonus_spins WHERE user_id=p_user_id AND consumed_at IS NULL;
    RETURN v_result || jsonb_build_object('bonus_spin_used',true,'bonus_spins_remaining',v_remaining);
  END IF;
  v_result := private.ifzi_spin_wheel(p_user_id,p_reward_tokens,p_spin_id,p_now,p_month_key);
  SELECT COUNT(*) INTO v_remaining FROM public.wheel_bonus_spins WHERE user_id=p_user_id AND consumed_at IS NULL;
  RETURN v_result || jsonb_build_object('bonus_spin_used',false,'bonus_spins_remaining',v_remaining);
END;
$$;
