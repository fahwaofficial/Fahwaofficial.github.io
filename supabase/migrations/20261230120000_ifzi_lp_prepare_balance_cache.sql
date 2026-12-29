ALTER TABLE public.ifzi_lp_user_positions
  ADD COLUMN IF NOT EXISTS verified_lp_balance_raw numeric(78,0),
  ADD COLUMN IF NOT EXISTS balance_verified_at timestamptz;

COMMENT ON COLUMN public.ifzi_lp_user_positions.verified_lp_balance_raw IS
  'Most recently verified on-chain IFZI LP Jetton balance; used only as a short-lived prepare baseline cache.';
COMMENT ON COLUMN public.ifzi_lp_user_positions.balance_verified_at IS
  'Time the cached LP Jetton balance was verified from TON Mainnet.';
