ALTER TABLE public.mission_campaigns
  ADD COLUMN IF NOT EXISTS verification_mode text NOT NULL DEFAULT 'owner_review',
  ADD COLUMN IF NOT EXISTS telegram_chat_id text,
  ADD COLUMN IF NOT EXISTS invite_code text;
UPDATE public.mission_campaigns
SET invite_code = upper(substr(replace(id,'-',''),1,10))
WHERE invite_code IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_mission_campaign_invite_code
  ON public.mission_campaigns(invite_code) WHERE invite_code IS NOT NULL;
ALTER TABLE public.mission_campaigns
  DROP CONSTRAINT IF EXISTS mission_campaigns_verification_mode_check;
ALTER TABLE public.mission_campaigns
  ADD CONSTRAINT mission_campaigns_verification_mode_check
  CHECK (verification_mode IN ('telegram_auto','owner_review'));
ALTER TABLE public.mission_campaigns
  ADD CONSTRAINT mission_campaigns_telegram_target_check
  CHECK ((verification_mode='telegram_auto' AND task_type='telegram' AND telegram_chat_id IS NOT NULL)
      OR (verification_mode='owner_review' AND telegram_chat_id IS NULL));
CREATE INDEX IF NOT EXISTS idx_mission_submissions_campaign_status
  ON public.mission_submissions(campaign_id,status,created_at DESC);
