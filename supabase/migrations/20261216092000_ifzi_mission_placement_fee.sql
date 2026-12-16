ALTER TABLE public.mission_campaigns ADD COLUMN IF NOT EXISTS placement_order_id text REFERENCES public.ad_campaigns(id);
ALTER TABLE public.mission_campaigns ADD COLUMN IF NOT EXISTS placement_paid_at bigint;
ALTER TABLE public.mission_campaigns DROP CONSTRAINT IF EXISTS mission_campaigns_status_check;
ALTER TABLE public.mission_campaigns ADD CONSTRAINT mission_campaigns_status_check CHECK (status IN ('awaiting_placement','awaiting_funding','funding_review','active','completed','expired','funding_rejected','cancelled'));
CREATE UNIQUE INDEX IF NOT EXISTS idx_mission_placement_order_unique ON public.mission_campaigns(placement_order_id) WHERE placement_order_id IS NOT NULL;
