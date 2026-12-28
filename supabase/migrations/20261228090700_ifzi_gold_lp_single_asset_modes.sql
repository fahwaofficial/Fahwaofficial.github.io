ALTER TABLE public.ifzi_lp_pilot_steps
  ADD COLUMN IF NOT EXISTS deposit_mode text NOT NULL DEFAULT 'TON'
    CHECK (deposit_mode IN ('TON','IFZI')),
  ADD COLUMN IF NOT EXISTS deposit_amount_raw numeric(78,0),
  ADD COLUMN IF NOT EXISTS quote_ifzi_per_ton_raw numeric(78,0),
  ADD COLUMN IF NOT EXISTS quote_updated_at timestamptz;
