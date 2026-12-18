create table if not exists public.ifzi_campaign_codes (
  id text primary key,
  owner_user_id text not null references public.users(id) on delete cascade,
  code text not null unique check (code = lower(code) and code ~ '^[a-z0-9][a-z0-9_-]{2,31}$'),
  label text not null check (char_length(label) between 2 and 64),
  owner_percent integer not null default 10 check (owner_percent between 0 and 10),
  is_active boolean not null default true,
  created_at bigint not null,
  updated_at bigint not null
);
create index if not exists ifzi_campaign_codes_owner_idx on public.ifzi_campaign_codes(owner_user_id, created_at desc);

create table if not exists public.ifzi_campaign_visits (
  id text primary key,
  campaign_id text not null references public.ifzi_campaign_codes(id) on delete cascade,
  telegram_id text not null check (telegram_id ~ '^[0-9]{5,20}$'),
  first_started_at bigint not null,
  last_started_at bigint not null,
  start_count integer not null default 1,
  unique(campaign_id, telegram_id)
);
create index if not exists ifzi_campaign_visits_campaign_idx on public.ifzi_campaign_visits(campaign_id, first_started_at desc);

create table if not exists public.ifzi_campaign_attributions (
  user_id text primary key references public.users(id) on delete cascade,
  campaign_id text not null references public.ifzi_campaign_codes(id) on delete restrict,
  telegram_id text not null unique check (telegram_id ~ '^[0-9]{5,20}$'),
  attributed_at bigint not null
);
create index if not exists ifzi_campaign_attributions_campaign_idx on public.ifzi_campaign_attributions(campaign_id, attributed_at desc);

alter table public.ifzi_campaign_codes enable row level security;
alter table public.ifzi_campaign_visits enable row level security;
alter table public.ifzi_campaign_attributions enable row level security;
revoke all on public.ifzi_campaign_codes, public.ifzi_campaign_visits, public.ifzi_campaign_attributions from anon, authenticated;
