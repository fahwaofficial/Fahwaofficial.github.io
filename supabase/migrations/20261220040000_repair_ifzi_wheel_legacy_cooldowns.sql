-- Repair legacy wheel cooldown rows that were created without last_spin_at.
-- A real previous spin is reconstructed from wheel_spins; users with no spin
-- history are immediately eligible. No reward balances or spin history change.
BEGIN;

UPDATE public.wheel_cooldowns AS c
SET last_spin_at=COALESCE(latest.last_spin_at,0),
    next_spin_at=CASE
      WHEN latest.last_spin_at IS NULL THEN 0
      ELSE latest.last_spin_at+10800
    END
FROM (
  SELECT c2.user_id,MAX(s.spin_at) AS last_spin_at
  FROM public.wheel_cooldowns c2
  LEFT JOIN public.wheel_spins s ON s.user_id=c2.user_id
  GROUP BY c2.user_id
) AS latest
WHERE c.user_id=latest.user_id
  AND (
    c.last_spin_at IS DISTINCT FROM COALESCE(latest.last_spin_at,0)
    OR c.next_spin_at IS DISTINCT FROM CASE
      WHEN latest.last_spin_at IS NULL THEN 0
      ELSE latest.last_spin_at+10800
    END
  );

COMMIT;
