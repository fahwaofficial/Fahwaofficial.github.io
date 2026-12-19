CREATE OR REPLACE FUNCTION private.ifzi_reward_notification()
RETURNS trigger LANGUAGE plpgsql
SET search_path TO 'pg_catalog','public','private'
AS $$
DECLARE
  v_amount text;
  v_title text;
  v_body text;
BEGIN
  IF NEW.event_type NOT IN ('referral','wheel_jackpot','manual_bonus','mission_campaign_reward','boost_task') THEN
    RETURN NEW;
  END IF;
  IF COALESCE(NEW.amount_raw,'0') !~ '^[0-9]+$' OR CAST(NEW.amount_raw AS numeric)<=0 THEN
    RETURN NEW;
  END IF;
  v_amount := trim_scale((CAST(NEW.amount_raw AS numeric)/1000000000)::numeric)::text;
  v_title := CASE NEW.event_type
    WHEN 'referral' THEN 'پاداش دعوت'
    WHEN 'wheel_jackpot' THEN 'برندهٔ جایزه ویژه'
    WHEN 'manual_bonus' THEN 'پاداش IFZI'
    WHEN 'boost_task' THEN 'پاداش تسک ۰٫۰۵ TON'
    ELSE 'پاداش کمپین'
  END;
  v_body := 'مقدار '||v_title||' به موجودی شما اضافه شد: '||v_amount||' IFZI.';
  INSERT INTO public.user_notifications(id,user_id,event_key,kind,title,body,amount_tokens,created_at)
  VALUES(gen_random_uuid()::text,NEW.user_id,'ledger:'||NEW.id,NEW.event_type,v_title,v_body,v_amount,NEW.created_at)
  ON CONFLICT(event_key) DO NOTHING;
  RETURN NEW;
END;
$$;