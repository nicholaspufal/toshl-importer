# Agent guidance

## Plans

- Save every plan to `docs/plans/<YYYY-MM-DD>-<title>.md` before starting any work on it.
- Do not overwrite older plans.

## Nothing personal in the repository

- This project is meant to be open source. Never commit real names, account IDs, statements, mappings, tokens or
  project IDs, and never add a default that only suits one person.
- Real configuration belongs in `config/*.private.json`, and real statements in `test/fixtures/private/`. Git ignores
  both.
- Anything that differs between two people is a setting. See `Settings` in `toshl_importer/models.ts`.

## Code

- Keep `supabase/functions/_shared/` free of `Deno.*` and Node APIs. It runs in both, and the browser imports its types.
- Relative imports need their `.ts` extension.
- Amounts go through `support/decimal.ts` and dates through `support/dates.ts`. Do not use `Number()` or `new Date()` on
  statement values: `Number("")` is 0.
- Never change an applied migration. Add a new one.

## Vendor rules

- An unknown vendor is an error, never a fallback.
- Rules match the normalized vendor text. The first tag is the vendor tag, and duplicate detection depends on it.
- New tags are lowercase. Existing tags keep their casing.

## Tests

- Test through public boundaries: adapters, the importer, the API, the browser.
- Tests never reach the network. Use `FakeToshlClient`.
- The database is real Postgres (PGlite), with the real migrations.
- Run `yarn check` before finishing.

## Commits

- Small commits, one concern each. Check `git diff --cached` for secrets and personal data first.
