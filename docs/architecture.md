# Architecture

```text
Browser ── web app (Cloudflare Worker, static files)
   │
   └── api (Supabase Edge Function) ── Postgres
                                    └─ Toshl API
```

| Path | Contents |
|---|---|
| `app/public/` | Web app. Plain TypeScript, no framework |
| `app/worker.ts` | Serves the web app and runs the keep-alive cron |
| `supabase/functions/api/` | Entry point of the API: reads secrets and starts `createApp` |
| `supabase/functions/_shared/app.ts` | Routes |
| `supabase/functions/_shared/toshl_importer/` | Parsing, mapping and importing. No database or HTTP server code |
| `supabase/functions/_shared/services/` | The import workflow, and what is stored |
| `supabase/migrations/` | Database schema |
| `scripts/` | Local server and commands |

## From statement to entry

1. A **source adapter** turns a file into transactions: `vendor`, `amount`, `date`, and sometimes `account`, `owner`,
   `currency`. Positive amounts are expenses, negative amounts are refunds or income.
2. The **normalizer** cleans the vendor text: uppercase, no punctuation, no runs of four or more digits.
3. The **mapper** applies the vendor rules in order. The first match wins.
4. The **importer** checks that every vendor is mapped and every category exists, skips duplicates, and creates the rest.

## Adding a bank

1. Add an adapter in `toshl_importer/sources/` that extends `CsvSource`.
2. Register it in `toshl_importer/sources.ts`.
3. Add a made-up statement to `test/fixtures/` and its name to `test/sources/sources.test.ts`.
4. Run `yarn fixtures:update` and check the expected output it writes.

Adapters handle one bank's format. Vendor rules never belong in them.

## Duplicates

An entry is a duplicate when Toshl already has one with the same vendor tag, amount, currency and date in the same account.
Duplicates are counted: if a statement has two identical purchases and Toshl has one, the second is created.

The first tag of a rule is its vendor tag. Entries without tags are compared by description.

## Imports

- Only one import runs at a time per user. A unique index in the database enforces it.
- Functions are stopped after 150 seconds, so a pass ends itself after 90 and the browser starts the next one.
- The preview carries a fingerprint of the cut date, mappings and settings. An import with another fingerprint is refused.
- A running pass holds a lease and renews it before each group of writes. A pass that lost its lease stops.
- Every pass first compares all rows with Toshl, and records which ones Toshl already had. Before each group is sent, the
  session also records its rows and their tags. That is how a retry tells an entry it saved itself from an identical one
  that was there before, even if the mapping has changed since.
- The session records each saved row. A retry skips those rows and also checks Toshl again.
- A failed write is not repeated within a pass, because it may have reached Toshl. The next pass finds out.
- Four entries are sent at a time. If Toshl answers "too many requests", that drops to one, with pauses. Creating tags
  also pauses. Reads do not retry: the preview or import fails with a message.

The preview reads Toshl once and keeps the result with the session for 15 minutes, so saving mappings does not wait for
Toshl.

## Security

- Every route except `/api/health` needs a valid sign-in from the account in `OWNER_EMAIL`, even if sign-ups are on.
- Queries run as that user under row-level security.
- The Toshl token is encrypted with a key that is not in the database, and is never sent to the browser.
- Statement files are not stored. Parsed rows are deleted when the import finishes, or a few days later if it never does.
