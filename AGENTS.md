# Agent guidance

## Plans

- Whenever you plan work, save the full plan to `docs/plans/<YYYY-MM-DD>-<plan-title>.md` before you start on it. This
  applies to every agent and every plan. Create the folder if it does not exist.
- Use kebab-case for `<plan-title>`.
- Keep plans versioned. Do not overwrite older ones.
- Name the plan file in the final summary.
- Plans stay on this machine. Git ignores the folder, so do not commit them or force-add them. Anything other people need
  to know belongs in `docs/`.

## Nothing personal in the repository

- This project is meant to be open source. Never commit real names, account IDs, statements, mappings, tokens or
  project IDs, and never add a default that only suits one person.
- Real configuration belongs in `config/*.private.json`, real statements in `test/fixtures/private/`, and secrets in
  `.env.production` or `.env.local`. Git ignores all of them. Only `.env.example` is committed.
- Anything that differs between two people is a setting. See `Settings` in
  `supabase/functions/_shared/toshl_importer/models.ts`.
- Before committing, inspect `git status` and `git diff --cached` for secrets and personal data.

## Code

Paths below are relative to `supabase/functions/_shared/`. See `docs/architecture.md` for the whole layout.

- Keep this folder free of `Deno.*` and Node APIs. It runs in both, and the browser imports its types.
- Relative imports need their `.ts` extension.
- Amounts go through `toshl_importer/support/decimal.ts` and dates through `toshl_importer/support/dates.ts`. Do not use
  `Number()` or `new Date()` on statement values: `Number("")` is 0.
- Local development is not identical to production. Read `docs/development.md` before changing SQL, request headers or
  anything that depends on Supabase or Cloudflare.
- Never change a migration that has been applied. Add a new one in `supabase/migrations/`.

## Vendor mappings

- Never leave a new vendor silently on a fallback. An unmatched vendor is an error, and nothing is written.
- When a vendor is unmapped, ask the user for the canonical vendor name, category and tags. Do not guess.
- Mappings are data. They live in the database, and move in and out with `yarn config:export` and `yarn config:import`.
  Never put a real one in the code, the example config or a fixture.
- Rules match the normalized vendor (`toshl_importer/vendor_normalizer.ts`: uppercase, punctuation to spaces, runs of
  four or more digits removed; letters of other alphabets stay). Write patterns against that form. The first matching rule wins.
- Anchor a new pattern (`^NAME$`) unless it is meant to cover several vendors. An unanchored one also matches longer names.
- A rule may have an expense category, an income category, or both. Without an income category, money in is a refund.
- The first tag is the vendor tag. The tags after it are type or reporting tags, such as `market`, `coffee` or `taxi`.
- New tags are lowercase. Existing tags keep their casing.
- Keep shared reporting tags consistent across categories, for example `market` on every shop that sells groceries.
- Owner tags are only added to income, never to expenses. A salary rule should carry the owner's tag and nothing else.
- A refund from an expense vendor uses the refund category and the vendor tag, not the type tags. It may also get the
  owner tag.
- Duplicate detection compares vendor tag, amount, currency and date, and counts matches. Owner tags do not take part. Identical
  lines beyond the existing count are created. Changing a rule's first tag makes older entries look new.

## Source adapters

- Each adapter lives in `toshl_importer/sources/`, handles one statement format, and provides:
  - `static detect(file)`: true only for its own format, decided by content and not by file name.
  - `transactions`: canonical rows with `vendor`, `amount`, `date`, and optionally `account`, `owner`, `currency` and
    `source_id`.
  - `skipped`: rows left out on purpose, each with a reason.
- Canonical amounts: positive is an expense, negative is a refund or income. Toshl uses the opposite sign, and the
  importer converts it.
- Adapters do parsing, filtering, sign changes and merchant cleanup. They must not contain vendor mappings.
- Never drop an unknown row silently. Skip it with a reason, or let it reach the mapping step.
- To add a source:
  1. Add the adapter in `toshl_importer/sources/`.
  2. Register it in `ADAPTERS` (`toshl_importer/sources.ts`).
  3. Add a made-up statement to `test/fixtures/` and its name to `FIXTURES` in `test/sources/sources.test.ts`.
  4. Run `yarn fixtures:update` and check the new expected output by hand.
  5. Update `README.md` and `docs/usage.md`.

## Entries

- Every entry goes to the Toshl account in the settings.
- An entry in the base currency is sent with rate 1. A foreign entry is sent with its currency code only, and Toshl
  applies the rate of that date.

## Every bug gets a test

- Reproduce a bug with a failing test before fixing it. If the fix came first, run the new test against the old code and
  confirm that it fails there.
- Test it where the user would meet it. A bug in the page needs a browser test, even when the cause is in the API.
- Then look for its siblings: the same mistake elsewhere, the other ways to reach it, and what happens when each step
  fails, answers late, or runs twice. Add tests for the gaps you find.
- A bug that affects what is written to Toshl also needs a test that counts the entries afterwards. If it came from a
  combination of events, make sure `test/web/import_failures.test.ts` can produce that combination.
- After changing the importer or the import session, run that test with other seeds and more runs than usual. The top of
  the file shows how. Rare combinations have only shown up after thousands of runs.
- In the summary or pull request, name the test that covers each fix. Say so plainly if something could not be tested.

## Tests

- Test through public boundaries: adapters, the importer, the API, the browser. Do not test private methods.
- Prefer fixtures. Inputs and their `.expected.json` outputs are in `test/fixtures/`.
- Tests never reach the network. Use `FakeToshlClient` with the real resolver and importer.
- The database in tests is real Postgres (PGlite) with the real migrations.
- When an output changes on purpose, run `yarn fixtures:update`, review the diff, then run the tests. Do not hardcode new
  values into assertions to make them pass.
- Run `yarn check` before finishing. It typechecks and runs every test, including the browser ones.

## Commits

- Commit in small, atomic changes. Each does one thing: feature, refactor, tests, config or docs. They keep `git bisect`
  useful.
- Do not mix unrelated changes. Stage only the files for that concern.
- Keep the tests green at each commit when feasible.
- Use a concise message that describes the single concern.
- If commit signing is unavailable, use `git commit --no-gpg-sign`. Do not change the signing configuration.
