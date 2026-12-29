-- One row per user. The Toshl token is encrypted by the api function; the key
-- lives in a function secret, never in the database.
create table public.settings (
  user_id uuid primary key references auth.users (id) on delete cascade,
  toshl_token_encrypted text,
  toshl_account_id text not null default '',
  base_currency text not null default '' check (base_currency ~ '^([A-Z]{3})?$'),
  refund_category text not null default 'Refund',
  salary_minimum numeric not null default 0 check (salary_minimum >= 0),
  -- [{ "name": text, "accounts": [text], "income_tag": text }]
  owners jsonb not null default '[]' check (jsonb_typeof(owners) = 'array'),
  updated_at timestamptz not null default now()
);

-- Rules are evaluated by position. The first match wins.
create table public.vendor_rules (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  position integer not null,
  match text not null check (btrim(match) <> '' and length(match) <= 200),
  vendor text not null default '',
  category text not null default '',
  income_category text not null default '',
  tags text[] not null default '{}',
  ignore boolean not null default false,
  unique (user_id, position),
  unique (user_id, match),
  constraint complete_unless_ignored check (
    ignore
    or (vendor <> '' and (category <> '') <> (income_category <> '') and cardinality(tags) > 0)
  )
);

-- One uploaded batch of statements, from preview to import.
create table public.import_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  -- Parsed rows. Cleared once the import is done.
  canonical jsonb,
  files jsonb not null,
  cut_date date,
  -- Both hold positions in canonical.
  excluded_rows integer[] not null default '{}',
  created_rows integer[] not null default '{}',
  -- Categories, tags, entries and rates read from Toshl for the preview.
  toshl_snapshot jsonb,
  status text not null default 'open' check (status in ('open', 'importing', 'done')),
  -- An import that died is free to be claimed again after this moment.
  lease_until timestamptz,
  created_at timestamptz not null default now(),
  check (status = 'done' or canonical is not null)
);

create index on public.import_sessions (user_id, created_at);

-- At most one running import per user, even across sessions.
create unique index one_import_at_a_time on public.import_sessions (user_id) where status = 'importing';

alter table public.settings enable row level security;
alter table public.vendor_rules enable row level security;
alter table public.import_sessions enable row level security;

create policy "own settings" on public.settings for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "own rules" on public.vendor_rules for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "own sessions" on public.import_sessions for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

revoke all on public.settings, public.vendor_rules, public.import_sessions from anon, authenticated;
grant select, insert, update, delete
  on public.settings, public.vendor_rules, public.import_sessions to authenticated;
