# Setup guide

Everything here fits in the free tiers.

## 1. Create the services

### Supabase

1. Create a project and keep the database password. Letters and numbers only are easiest, as symbols can break the
   database address.
2. Under **Authentication > Sign In / Providers**, turn off new sign-ups. Leave the email provider on.
3. Under **Authentication > Users**, add one user with your email and a strong password, confirmed automatically. This is
   your login for the app.

You do not need to create tables or functions. The deploy does that.

### Cloudflare

An account you already use for something else is fine. This app is its own Worker, named `toshl-importer`, and the deploy
creates it.

1. Under **Workers & Pages**, note your account ID and your `workers.dev` subdomain.
2. Under **My Profile > API Tokens**, create a custom token for your account with two permissions: **Workers Scripts:
   Edit** and **Account Settings: Read**. It needs no zone.

### Toshl

Create an API token in the developer settings, and find the ID of the account to import into.

## 2. Fill in `.env.production`

Copy `.env.example` to `.env.production`. Git ignores the copy.

| Value | Where to find it |
|---|---|
| `SUPABASE_PROJECT_REF` | In the dashboard address: `supabase.com/dashboard/project/<ref>` |
| `SUPABASE_URL` | `https://<ref>.supabase.co` |
| `SUPABASE_PUBLISHABLE_KEY` | **Project Settings > API Keys**. Starts with `sb_publishable_` |
| `SUPABASE_DB_URL` | **Connect > Session pooler**, port 5432, with your database password filled in. Put it in single quotes |
| `SUPABASE_ACCESS_TOKEN` | https://supabase.com/dashboard/account/tokens |
| `SETTINGS_ENCRYPTION_KEY` | Run `openssl rand -base64 32` |
| `OWNER_EMAIL` | The email of the user you added |
| `CLOUDFLARE_ACCOUNT_ID` | **Workers & Pages** |
| `CLOUDFLARE_API_TOKEN` | The token you created |
| `APP_ORIGIN` | `https://toshl-importer.<your-subdomain>.workers.dev` |

- Keep a copy of `SETTINGS_ENCRYPTION_KEY` in your password manager. Backups contain your Toshl token encrypted with it.
- The Supabase and Cloudflare tokens are only used to deploy, so let them expire after 30 days or so. The app keeps
  working without them.
- If you rename your `workers.dev` subdomain later, update `APP_ORIGIN` and deploy again. The new address can take a
  while to get its certificate.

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

The free tier has no backups, so make one now and then:

```bash
yarn config:export backups/config-<date>.json --production
```

This file can be imported into any project with `yarn config:import <file> --production`. It leaves out the Toshl token
unless you add `--with-token`, and then the token is readable, so store it safely. Git ignores `backups/`.

To use real data locally, take a dump and restore it. Its token stays encrypted. A dump can only be restored locally:

```bash
yarn db:dump
yarn db:restore:local backups/production-<date>.json
```

To use the saved Toshl token locally too, put production's `SETTINGS_ENCRYPTION_KEY` in `.env.local`.

To rebuild a lost project, deploy again and import your last config file.

## Inactive projects

Supabase pauses free projects after about a week without database activity. A Cloudflare cron job runs a small query
every other day to prevent that. If Supabase still sends a warning, change the schedule in `wrangler.jsonc` to
`17 9 * * *` for daily. A paused project can be resumed from the Supabase dashboard.
