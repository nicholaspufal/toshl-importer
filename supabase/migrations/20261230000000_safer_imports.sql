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
  -- A write failed without an answer, so Toshl may have saved it anyway.
  add column uncertain boolean not null default false,
  -- What a finished import did, for a browser that missed the answer.
  add column summary jsonb;
