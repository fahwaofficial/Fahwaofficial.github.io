-- IFZI PostgreSQL schema for Supabase.
-- Fresh-project migration: mirrors the existing D1 schema and its four additive migrations.
-- Token amounts remain TEXT integer strings (9-decimal nano-units) to avoid precision loss.
-- Epoch timestamps remain BIGINT for compatibility with the current API.
-- Do not expose these tables directly to browser clients; the future Edge Function uses service_role.

create table if not exists public.users (
 id text primary key, wallet_raw text not null unique, telegram_id text unique,
 referred_by text references public.users(id), created_at bigint not null,
 network text not null default '-239',
 wallet_status text not null default 'pending' check(wallet_status in ('pending','approved','under_review','suspended')),
 wallet_verified_at bigint, suspended_reason text, updated_at bigint,
 referral_code text unique, task_boost_multiplier integer not null default 1 check(task_boost_multiplier in (1,3))
);
create table if not exists public.auth_challenges (
 nonce text primary key, wallet_raw text, expires_at bigint not null,
 used integer not null default 0, referral_code text, telegram_id text
);
create table if not exists public.mining_cycles (
 id text primary key, user_id text not null references public.users(id), level integer not null,
 daily_rate_raw text not null, gross_reward_raw text not null, referral_user_id text,
 started_at bigint not null, ends_at bigint not null,
 status text not null check(status in ('running','completed','claimed'))
);
create index if not exists idx_cycles_user_status on public.mining_cycles(user_id,status);
create unique index if not exists idx_one_unclaimed_cycle_per_user on public.mining_cycles(user_id) where status in ('running','completed');
create table if not exists public.reward_balances (
 user_id text primary key references public.users(id), available_raw text not null default '0',
 total_earned_raw text not null default '0', total_referral_raw text not null default '0'
);
create table if not exists public.claims (
 cycle_id text primary key references public.mining_cycles(id), user_id text not null references public.users(id),
 gross_raw text not null, user_raw text not null, referral_raw text not null,
 referral_user_id text, created_at bigint not null
);
create table if not exists public.withdrawals (
 id text primary key, user_id text not null references public.users(id), wallet_raw text not null,
 amount_raw text not null, status text not null check(status in ('pending','approved','paid','rejected')),
 tx_hash text, review_note text, created_at bigint not null, updated_at bigint not null
);
create index if not exists idx_withdrawals_status on public.withdrawals(status,created_at);
create table if not exists public.pool_state (
 id integer primary key check(id=1), total_raw text not null,
 distributed_raw text not null default '0', reserved_raw text not null default '0'
);
insert into public.pool_state(id,total_raw,distributed_raw,reserved_raw)
values(1,'8400000000000000','0','0') on conflict(id) do nothing;
create table if not exists public.task_submissions (
 id text primary key, user_id text not null references public.users(id),
 task_key text not null check(task_key in ('telegram','youtube','x')),
 proof_url text, status text not null default 'pending' check(status in ('pending','approved','rejected')),
 reviewed_by text, review_note text, created_at bigint not null, reviewed_at bigint
);
create index if not exists idx_task_submissions_user_status on public.task_submissions(user_id,status,created_at);
create table if not exists public.daily_checkins (
 user_id text not null references public.users(id), checkin_date text not null,
 created_at bigint not null, primary key(user_id,checkin_date)
);
create table if not exists public.ton_boost_payments (
 id text primary key, user_id text not null references public.users(id), tx_hash text not null unique,
 sender_raw text not null, destination_raw text not null, amount_nano text not null, network text not null,
 status text not null default 'pending' check(status in ('pending','verified','rejected')),
 verified_at bigint, created_at bigint not null
);
create index if not exists idx_ton_boost_user_status on public.ton_boost_payments(user_id,status,created_at);
create table if not exists public.pool_ledger (
 id text primary key,
 event_type text not null check(event_type in ('mining_claim','referral','withdrawal_paid','withdrawal_refund','manual_bonus','boost_task','task_reward','daily_checkin')),
 user_id text references public.users(id), amount_raw text not null, reference_id text,
 created_at bigint not null, unique(event_type,reference_id)
);
create index if not exists idx_pool_ledger_user on public.pool_ledger(user_id,created_at);
create table if not exists public.admin_audit (
 id text primary key, action text not null, target_type text not null,
 target_id text not null, details text, created_at bigint not null
);
create table if not exists public.daily_emissions (
 emission_date text primary key, emitted_raw text not null default '0', updated_at bigint not null
);
create table if not exists public.presale_orders (
 id text primary key, amount_raw text not null, buyer_wallet_raw text not null,
 settlement_asset text not null check(settlement_asset in ('TON','USDT','OTHER')),
 offer_text text, agreed_amount_nano text,
 status text not null default 'new' check(status in ('new','awaiting_payment','payment_verified','approved','delivered','rejected')),
 payment_tx_hash text unique, payment_amount_nano text, outgoing_tx_hash text,
 admin_note text, created_at bigint not null, updated_at bigint not null
);
create index if not exists idx_presale_orders_status_created on public.presale_orders(status,created_at);
create index if not exists idx_presale_orders_wallet_created on public.presale_orders(buyer_wallet_raw,created_at);
create table if not exists public.streak_rewards (
 user_id text not null references public.users(id), cycle_start_date text not null,
 milestone_day integer not null check(milestone_day in (7,14,21,28)),
 reward_raw text not null, created_at bigint not null,
 primary key(user_id,cycle_start_date,milestone_day)
);
create table if not exists public.monthly_badges (
 user_id text not null references public.users(id), cycle_start_date text not null,
 badge_code text not null, awarded_at bigint not null, primary key(user_id,cycle_start_date)
);
create index if not exists idx_monthly_badges_user_awarded on public.monthly_badges(user_id,awarded_at desc);

-- Browser clients receive no direct table access. Server-side code will use service_role.
do $$
declare t text;
begin
 foreach t in array array[
  'users','auth_challenges','mining_cycles','reward_balances','claims','withdrawals',
  'pool_state','task_submissions','daily_checkins','ton_boost_payments','pool_ledger',
  'admin_audit','daily_emissions','presale_orders','streak_rewards','monthly_badges'
 ] loop
  execute format('alter table public.%I enable row level security',t);
 end loop;
end $$;
