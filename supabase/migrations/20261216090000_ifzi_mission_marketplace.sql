CREATE TABLE IF NOT EXISTS public.mission_campaigns (
 id text PRIMARY KEY, advertiser_user_id text NOT NULL REFERENCES public.users(id), advertiser_wallet_raw text NOT NULL,
 title text NOT NULL CHECK (char_length(title) BETWEEN 5 AND 80), description text NOT NULL CHECK (char_length(description) BETWEEN 10 AND 500),
 task_type text NOT NULL CHECK (task_type IN ('telegram','youtube','x','website','other')), target_url text NOT NULL,
 reward_raw text NOT NULL, total_budget_raw text NOT NULL, funded_raw text NOT NULL DEFAULT '0', remaining_raw text NOT NULL DEFAULT '0',
 max_completions integer NOT NULL CHECK (max_completions BETWEEN 1 AND 10000), completed_count integer NOT NULL DEFAULT 0,
 status text NOT NULL DEFAULT 'awaiting_funding' CHECK (status IN ('awaiting_funding','funding_review','active','completed','expired','funding_rejected','cancelled')),
 funding_tx_hash text, funding_note text, created_at bigint NOT NULL, updated_at bigint NOT NULL, expires_at bigint
);
CREATE TABLE IF NOT EXISTS public.mission_submissions (
 id text PRIMARY KEY, campaign_id text NOT NULL REFERENCES public.mission_campaigns(id), user_id text NOT NULL REFERENCES public.users(id),
 proof_url text, proof_note text, reward_raw text NOT NULL, status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
 review_note text, created_at bigint NOT NULL, reviewed_at bigint, UNIQUE (campaign_id,user_id)
);
CREATE TABLE IF NOT EXISTS public.mission_budget_ledger (
 id text PRIMARY KEY, campaign_id text NOT NULL REFERENCES public.mission_campaigns(id), advertiser_user_id text NOT NULL REFERENCES public.users(id),
 user_id text REFERENCES public.users(id), event_type text NOT NULL CHECK (event_type IN ('funding','payout','refund')),
 amount_raw text NOT NULL, reference_id text NOT NULL, tx_hash text, created_at bigint NOT NULL, UNIQUE (event_type,reference_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_mission_funding_tx_unique ON public.mission_campaigns(funding_tx_hash) WHERE funding_tx_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_mission_campaigns_public ON public.mission_campaigns(status,expires_at,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mission_campaigns_advertiser ON public.mission_campaigns(advertiser_user_id,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mission_submissions_review ON public.mission_submissions(status,created_at);
CREATE INDEX IF NOT EXISTS idx_mission_submissions_user ON public.mission_submissions(user_id,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mission_ledger_campaign ON public.mission_budget_ledger(campaign_id,created_at DESC);
ALTER TABLE public.mission_campaigns ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mission_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mission_budget_ledger ENABLE ROW LEVEL SECURITY;
