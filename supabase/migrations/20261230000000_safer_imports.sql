-- One vendor can both take and send money, so a rule may now have an expense
-- category, an income category, or both.
alter table public.vendor_rules drop constraint complete_unless_ignored;
alter table public.vendor_rules add constraint complete_unless_ignored check (
  ignore
  or (vendor <> '' and (category <> '' or income_category <> '') and cardinality(tags) > 0)
);

alter table public.import_sessions
  -- Which pass holds the import slot, so an old pass cannot act for a newer one.
  add column lease_id uuid,
  -- Positions in canonical, like created_rows. Rows that Toshl already had when
  -- the import started writing:
  add column matched_rows integer[] not null default '{}',
  -- and rows that were sent without a clear answer, so Toshl may have them:
  add column unconfirmed_rows integer[] not null default '{}',
  -- The Toshl tag that each of these rows has there, by position. The mapping may
  -- change before a retry looks for the entry.
  add column entry_tags jsonb not null default '{}',
  -- What a finished import did, for a browser that missed the answer.
  add column summary jsonb;
