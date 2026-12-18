-- Keep IFZI application data accessible only through the authenticated Edge API.
-- The Mini App and Admin page call ifzi-api; neither uses Supabase Data API directly.
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM anon, authenticated;
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated;

-- Prevent future tables/sequences created by the migration owner from inheriting broad API grants.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL PRIVILEGES ON TABLES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL PRIVILEGES ON SEQUENCES FROM anon, authenticated;

-- This event-trigger helper must never be exposed as an RPC function.
REVOKE EXECUTE ON FUNCTION public.rls_auto_enable() FROM PUBLIC, anon, authenticated;

-- Cover foreign keys used by referral/mission/wheel lookups and deletes.
CREATE INDEX IF NOT EXISTS idx_mission_budget_ledger_advertiser_user_id
  ON public.mission_budget_ledger(advertiser_user_id);
CREATE INDEX IF NOT EXISTS idx_mission_budget_ledger_user_id
  ON public.mission_budget_ledger(user_id);
CREATE INDEX IF NOT EXISTS idx_wheel_entries_user_id
  ON public.wheel_entries(user_id);
CREATE INDEX IF NOT EXISTS idx_wheel_months_jackpot_awarded_user_id
  ON public.wheel_months(jackpot_awarded_user_id);
