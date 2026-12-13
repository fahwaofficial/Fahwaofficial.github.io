-- Track the outgoing manual IFZI transfer for each paid 0.05 TON boost request.
ALTER TABLE public.ton_boost_payments
  ADD COLUMN IF NOT EXISTS payout_tx_hash text;

CREATE INDEX IF NOT EXISTS ton_boost_payments_status_created_idx
  ON public.ton_boost_payments (status, created_at DESC);
