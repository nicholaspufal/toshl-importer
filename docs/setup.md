# Setup guide

Everything here fits in the free tiers.

## 1. Create the services

1. **Supabase:** create a project. Under Authentication, turn off new sign-ups, then add one user with your email and a
   strong password.
2. **Cloudflare:** create an API token that can edit Workers. An account you already use for something else is fine: this
   app is its own Worker, named `toshl-importer`.
3. **Toshl:** create an API token in the developer settings, and find the ID of the account to import into.

## 2. Fill in `.env.production`

Copy `.env.example` to `.env.production`. Git ignores the copy.

Create the encryption key with `openssl rand -base64 32`, and keep it in your password manager. Backups contain your
Toshl token encrypted with it.

`APP_ORIGIN` is `https://toshl-importer.<your-subdomain>.workers.dev`, without a trailing slash. Cloudflare shows your
subdomain under Workers.

## 3. Deploy

```bash
yarn install
yarn deploy
```

Run it again after any change.

Then check the hosted database: that the tables exist, that access is limited to you, and that two imports cannot run at
once. Everything it writes is rolled back. You can also run it before the first deploy to test the connection.

```bash
yarn db:check
```

## 4. Add your settings

Either sign in and fill in the settings screen, or load a config file:

```bash
cp config/config.example.json config/config.private.json
# edit it, then:
yarn config:import config/config.private.json --production
```

Git ignores `config/*.private.json`. If Toshl has no income category for refunds, `yarn toshl:setup --production`
creates it.

## Backups

The free tier has no backups, so run `yarn db:dump` now and then. It saves settings and mappings to `backups/`, which
Git ignores. To use real data locally:

```bash
yarn db:restore:local backups/production-<date>.json
```

To use the saved Toshl token locally too, put production's `SETTINGS_ENCRYPTION_KEY` in `.env.local`.

To rebuild a lost project, deploy again and import a file made with `yarn config:export <file> --production`.

## Inactive projects

Supabase pauses free projects after about a week without database activity. A Cloudflare cron job runs a small query
every other day to prevent that. If Supabase still sends a warning, change the schedule in `wrangler.jsonc` to
`17 9 * * *` for daily. A paused project can be resumed from the Supabase dashboard.
