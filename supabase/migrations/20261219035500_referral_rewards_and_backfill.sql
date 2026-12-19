CREATE OR REPLACE FUNCTION private.ifzi_reward_notification()
RETURNS trigger LANGUAGE plpgsql
SET search_path TO 'pg_catalog','public','private'
AS $$
DECLARE
  v_amount text;
  v_title text;
  v_body text;
BEGIN
  IF NEW.event_type NOT IN ('referral','wheel_jackpot','manual_bonus','mission_campaign_reward') THEN
    RETURN NEW;
  END IF;
  IF COALESCE(NEW.amount_raw,'0') !~ '^\\d+$' OR CAST(NEW.amount_raw AS numeric)<=0 THEN
    RETURN NEW;
  END IF;
  v_amount := trim_scale((CAST(NEW.amount_raw AS numeric)/1000000000)::numeric)::text;
  v_title := CASE NEW.event_type
    WHEN 'referral' THEN 'پاداش دعوت'
    WHEN 'wheel_jackpot' THEN 'برندهٔ جایزه ویژه'
    WHEN 'manual_bonus' THEN 'پاداش IFZI'
    ELSE 'پاداش کمپین'
  END;
  v_body := 'مقدار '||v_title||' به موجودی شما اضافه شد: '||v_amount||' IFZI.';
  INSERT INTO public.user_notifications(id,user_id,event_key,kind,title,body,amount_tokens,created_at)
  VALUES(gen_random_uuid()::text,NEW.user_id,'ledger:'||NEW.id,NEW.event_type,v_title,v_body,v_amount,NEW.created_at)
  ON CONFLICT(event_key) DO NOTHING;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS ifzi_reward_notification ON public.pool_ledger;
CREATE TRIGGER ifzi_reward_notification
AFTER INSERT ON public.pool_ledger
FOR EACH ROW EXECUTE FUNCTION private.ifzi_reward_notification();

-- Existing successful referrals also receive their one-time bonus spin.
INSERT INTO public.wheel_bonus_spins(id,user_id,referred_user_id,credited_at)
SELECT gen_random_uuid()::text,u.referred_by,u.id,
       COALESCE(u.updated_at,u.created_at,extract(epoch from now())::bigint)
FROM public.users u
WHERE u.referred_by IS NOT NULL
ON CONFLICT(referred_user_id) DO NOTHING;

-- One-time notices for historical referral links, so inviters see the credit on next open.
INSERT INTO public.user_notifications(id,user_id,event_key,kind,title,body,created_at)
SELECT gen_random_uuid()::text,u.referred_by,'referral:'||u.id,'referral','دعوت موفق',
       'دعوت '||COALESCE(NULLIF(u.telegram_username,''),u.telegram_id,'کاربر جدید')||
       ' با موفقیت ثبت شد؛ ۱ چرخش هدیه به گردونه اضافه شد.',
       COALESCE(u.updated_at,u.created_at,extract(epoch from now())::bigint)
FROM public.users u
WHERE u.referred_by IS NOT NULL
ON CONFLICT(event_key) DO NOTHING;
