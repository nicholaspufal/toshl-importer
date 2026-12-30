<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="app/public/assets/logo-dark.svg">
    <img src="app/public/assets/logo.svg" alt="Toshl Importer" width="320">
  </picture>
</p>

# Toshl Importer

A small web app that turns bank statement exports into [Toshl](https://toshl.com) entries. You host it yourself, for one
person, on the free tiers of Supabase and Cloudflare.

- Reads Amex cards, Wealthsimple cards and chequing accounts, Wise, and a simple JSON format. Files are recognised by
  their content.
- Maps bank descriptions to your own vendors, categories and tags. An unknown vendor blocks the import until you map it.
- Shows exactly what will be created before anything is sent to Toshl.
- Can be run again safely: entries that already exist are skipped, and an interrupted import resumes where it stopped.

## Try it locally

You need Node 24 and Yarn. Docker is not needed.

```bash
yarn install
yarn dev
```

Open http://127.0.0.1:4567 and sign in with `dev@example.com` and the password `local`. This uses a fake Toshl and
made-up mappings, so nothing leaves your machine. Statements to try are in `test/fixtures/`.

`yarn dev:real` runs the same app against your real Toshl account. Approving an import there creates real entries.

## Host your own

Follow the [setup guide](docs/setup.md).

## Commands

| Command | What it does |
|---|---|
| `yarn dev`, `yarn dev:real` | Run locally with a fake or the real Toshl |
| `yarn check` | Typecheck, then run all tests |
| `yarn fixtures:update` | Regenerate the expected test outputs |
| `yarn deploy` | Deploy the database, API and web app |
| `yarn config:import <file>` | Replace settings and mappings with a config file |
| `yarn config:export <file>` | Save settings and mappings as a config file |
| `yarn db:check` | Check the hosted database, changing nothing |
| `yarn db:dump` | Back up the hosted settings and mappings |
| `yarn db:restore:local <file>` | Load that backup into the local database |
| `yarn toshl:setup` | Create the refund category in Toshl |

`config:import`, `config:export` and `toshl:setup` use the local database unless you add `--production`.

## More

- [Using the app](docs/usage.md)
- [Architecture](docs/architecture.md), including how to add a bank
- [Setup guide](docs/setup.md)
