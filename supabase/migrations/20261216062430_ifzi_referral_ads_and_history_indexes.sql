-- Add indexes for the invite dashboard, claim aggregation, withdrawal history, and paid-ad listing.
-- These are additive indexes; no user or reward data is modified.
CREATE INDEX IF NOT EXISTS idx_users_referred_by
  ON public.users (referred_by)
  WHERE referred_by IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_claims_user_referral
  ON public.claims (user_id, referral_user_id);

CREATE INDEX IF NOT EXISTS idx_withdrawals_user_created
  ON public.withdrawals (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ad_campaigns_active_paid
  ON public.ad_campaigns (status, expires_at, paid_at DESC);
