-- IFZI multi-account isolation hardening.
-- Telegram numeric ID is the stable account identity. Wallet addresses are not unique
-- account identifiers and may legitimately be connected by more than one Telegram user.
ALTER TABLE public.users DROP CONSTRAINT IF EXISTS users_wallet_raw_key;
DROP INDEX IF EXISTS public.users_wallet_raw_key;

CREATE INDEX IF NOT EXISTS idx_users_wallet_raw ON public.users(wallet_raw);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_telegram_id_unique
  ON public.users(telegram_id)
  WHERE telegram_id IS NOT NULL;

-- Keep one active mining-cycle constraint per IFZI account; the account id is
-- now resolved from the verified Telegram identity before any mining endpoint runs.
CREATE INDEX IF NOT EXISTS idx_users_telegram_id_lookup
  ON public.users(telegram_id);
