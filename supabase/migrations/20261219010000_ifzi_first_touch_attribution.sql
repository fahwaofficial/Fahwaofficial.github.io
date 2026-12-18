create table if not exists public.ifzi_attribution_first_touch (
  telegram_id text primary key check (telegram_id ~ '^[0-9]{5,20}$'),
  source_code text not null default 'telegram_direct' check (source_code ~ '^[a-z0-9][a-z0-9_-]{1,63}$'),
  source_label text,
  campaign text,
  start_payload text,
  first_seen_at bigint not null,
  linked_user_id text references public.users(id) on delete set null,
  linked_at bigint,
  mini_app_opened_at bigint,
  wallet_connected_at bigint,
  mining_started_at bigint,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists ifzi_attribution_source_first_seen_idx
  on public.ifzi_attribution_first_touch (source_code, first_seen_at desc);
create index if not exists ifzi_attribution_linked_user_idx
  on public.ifzi_attribution_first_touch (linked_user_id)
  where linked_user_id is not null;
create index if not exists ifzi_attribution_campaign_idx
  on public.ifzi_attribution_first_touch (campaign, first_seen_at desc)
  where campaign is not null;

alter table public.ifzi_attribution_first_touch enable row level security;
revoke all on table public.ifzi_attribution_first_touch from anon, authenticated;
