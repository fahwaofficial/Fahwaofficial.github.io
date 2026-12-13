-- IFZI paid advertising campaigns.
-- One successful 10 TON payment activates one public listing for 30 days.
-- No automatic wallet debit: renewals require a new TonConnect signature from the user.
create table if not exists public.ad_campaigns (
  id text primary key,
  user_id text not null references public.users(id),
  wallet_raw text not null,
  target text not null,
  target_type text not null check (target_type in ('address','link')),
  amount_nano text not null default '10000000000',
  status text not null check (status in ('awaiting_payment','active','expired','cancelled')),
  tx_hash text unique,
  created_at bigint not null,
  paid_at bigint,
  expires_at bigint not null,
  updated_at bigint
);
create index if not exists idx_ad_campaigns_active_paid
  on public.ad_campaigns(status, expires_at, paid_at desc);
create index if not exists idx_ad_campaigns_user_created
  on public.ad_campaigns(user_id, created_at desc);
alter table public.ad_campaigns enable row level security;
-- No anon/authenticated policies: reads and writes are handled by the Edge Function
-- using the server-side database connection, never directly from the browser.
