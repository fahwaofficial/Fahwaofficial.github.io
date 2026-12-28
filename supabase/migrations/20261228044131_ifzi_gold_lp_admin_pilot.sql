CREATE TABLE IF NOT EXISTS public.ifzi_lp_pilot_state (
  telegram_id text PRIMARY KEY,
  treasury_wallet_raw text NOT NULL,
  lp_jetton_master_raw text NOT NULL,
  baseline_lp_raw numeric(78,0) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.ifzi_lp_pilot_steps (
  telegram_id text NOT NULL REFERENCES public.ifzi_lp_pilot_state(telegram_id) ON DELETE CASCADE,
  tier smallint NOT NULL CHECK (tier BETWEEN 1 AND 5),
  step_min_lp_raw numeric(78,0) NOT NULL CHECK (step_min_lp_raw > 0),
  cumulative_min_lp_raw numeric(78,0) NOT NULL CHECK (cumulative_min_lp_raw > 0),
  deposit_ton_nano numeric(78,0) NOT NULL DEFAULT 1000000000 CHECK (deposit_ton_nano = 1000000000),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','confirmed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  confirmed_at timestamptz,
  PRIMARY KEY (telegram_id, tier)
);

ALTER TABLE public.ifzi_lp_pilot_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ifzi_lp_pilot_steps ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.ifzi_lp_pilot_state FROM anon, authenticated;
REVOKE ALL PRIVILEGES ON TABLE public.ifzi_lp_pilot_steps FROM anon, authenticated;
