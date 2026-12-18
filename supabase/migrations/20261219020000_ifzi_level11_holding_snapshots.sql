-- Persist the one-time holding snapshot for each mining cycle.
ALTER TABLE public.mining_cycles
  ADD COLUMN IF NOT EXISTS holding_bonus_percent integer NOT NULL DEFAULT 0;
ALTER TABLE public.mining_cycles
  ADD COLUMN IF NOT EXISTS balance_snapshot_raw text NOT NULL DEFAULT '0';
ALTER TABLE public.mining_cycles
  ADD COLUMN IF NOT EXISTS holding_snapshot_at bigint NOT NULL DEFAULT 0;

-- Current active Level 11 cycles with a recent verified chain cache (or an
-- already-sufficient internal IFZI balance) receive their snapshot now.
UPDATE public.mining_cycles mc
SET balance_snapshot_raw=GREATEST(COALESCE(sc.balance_raw::numeric,0),COALESCE(rb.available_raw::numeric,0))::text,
    holding_bonus_percent=LEAST(100,GREATEST(0,FLOOR((FLOOR(GREATEST(COALESCE(sc.balance_raw::numeric,0),COALESCE(rb.available_raw::numeric,0))/1000000000)-2000000)/100000)))::integer,
    holding_snapshot_at=FLOOR(EXTRACT(EPOCH FROM clock_timestamp()))::bigint
FROM public.users u
LEFT JOIN public.reward_balances rb ON rb.user_id=u.id
LEFT JOIN public.ifzi_season_balance_cache sc ON sc.user_id=u.id
WHERE mc.user_id=u.id
  AND mc.status='running'
  AND mc.level=11
  AND mc.started_at>=1797222586
  AND mc.holding_snapshot_at=0
  AND (
    (sc.verified_at IS NOT NULL AND sc.verified_at>=FLOOR(EXTRACT(EPOCH FROM clock_timestamp()))::bigint-86400)
    OR COALESCE(rb.available_raw::numeric,0)>=2000000000000000
  );
