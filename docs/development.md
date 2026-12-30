# Local development

`yarn dev` runs the whole app in one Node process, without Docker or an account anywhere. It runs the same API code, web
app and migrations as production, but the services around them are replaced by small local versions.

## How local differs from production

| | Local (`yarn dev`) | Production |
|---|---|---|
| Database | PGlite: Postgres 19 inside the Node process | Supabase: Postgres 17 |
| Database connection | Direct calls in the same process | `postgres` driver over an encrypted connection |
| Supabase's own schema | Only `auth.users`, `auth.uid()` and the `anon` and `authenticated` roles | Complete |
| Data API | Does not exist | Can be on. The app does not use it |
| Sign-in | A stand-in with one fixed account and tokens that never expire | Supabase Auth |
| API runtime | Node, no limits | Deno, 150 seconds and 256 MB per request, 2 seconds of CPU |
| Web app | Same address as the API | Cloudflare, on another address than the API |
| `app/worker.ts` and its cron | Do not run | Run on Cloudflare |
| Toshl | In-memory fake | Real |
| Secrets | `.env.local`, created on first start | Supabase function secrets |

`yarn dev:real` changes only the Toshl row: it uses your real account.

## What that means in practice

**Database**
- A migration can work locally and fail in production, because production runs an older Postgres. Avoid features newer
  than version 17.
- PGlite runs one transaction at a time, so local tests cannot show a race between two connections. Rules that must hold
  under load belong in the database, like the unique index that allows one import at a time.
- The two drivers encode arrays and JSON differently. Pass lists as JSON, as in `_shared/db/database.ts`.
- If a migration uses another part of Supabase, such as `storage` or `auth.jwt()`, add a stand-in to
  `scripts/lib/local_database.ts`.

**API and web app**
- The browser never makes a cross-origin request locally. A wrong `APP_ORIGIN`, or a new request header missing from the
  list in `_shared/app.ts`, only fails in production.
- Code in `_shared/` must work in both Node and Deno.
- Slow work does not get stopped locally. An import pass ends itself after 90 seconds to stay within the production limit.
- Expired sessions, refused sign-ups and sign-in rate limits cannot be tried locally.

**Fake Toshl**
- It starts empty and forgets its entries on restart, so nothing is a duplicate at first.
- Its exchange rates are fixed, and it only knows CAD, BRL and USD.
- It never refuses a tag name or limits requests, as the real one can. Those cases are covered by unit tests.

**Data**
- Local and production data are separate. Mappings you add in one do not appear in the other.
- To copy production to local, use `yarn db:dump` and `yarn db:restore:local <file>`. Import sessions are not included.
- Local data is in `tmp/database`. Deleting that folder resets it.

## What covers the gaps

- `yarn check` typechecks the function with Deno, and tests the production database driver against PGlite over a socket.
- `yarn db:check` tests access rules and the import lock on the real database. Run it after deploying a migration.
- After a deploy, sign in and preview a statement that was already imported. This tries sign-in, cross-origin requests,
  the function and Toshl together, and writes nothing to Toshl.

The cron is only visible in Cloudflare, under the Worker's settings and logs.
