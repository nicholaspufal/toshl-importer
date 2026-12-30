<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="app/public/assets/logo-dark.svg">
    <img src="app/public/assets/logo.svg" alt="Toshl Importer" width="340">
  </picture>
</p>

<p align="center">
  Drop your bank statements, review them, and send them to <a href="https://toshl.com">Toshl</a>.<br>
  No bank passwords shared with anyone. Runs for free on your own Supabase and Cloudflare accounts.
</p>

<p align="center">
  <img src="docs/images/review.png" alt="Reviewing transactions before they are sent to Toshl" width="860">
</p>

## Table of contents

- [What is this, in a nutshell](#what-is-this-in-a-nutshell)
- [Why I created this](#why-i-created-this)
- [How it all works together](#how-it-all-works-together)
  - [Why the frontend and the backend live in different places](#why-the-frontend-and-the-backend-live-in-different-places)
  - [What happens to a statement](#what-happens-to-a-statement)
- [A quick tour](#a-quick-tour)
- [How to run it locally](#how-to-run-it-locally)
- [How to run it in production](#how-to-run-it-in-production)
- [Supported banks](#supported-banks)
- [How to add your own bank](#how-to-add-your-own-bank)
  - [Asking an LLM to do it](#asking-an-llm-to-do-it)
- [Common questions](#common-questions)
- [Commands](#commands)
- [More docs](#more-docs)
- [License](#license)

## What is this, in a nutshell

It's a middleman. An ETL, if you want the fancy name for it.

Most banks in 2026 still suck, especially here in Canada, and I wanted a safe way to take my bank statements, have
something parse and organize them, and dump them somewhere with a nice UX, so I can have insights into my household's
finances.

So this is what it does:

1. You download your statements from your bank and drop them here.
2. It figures out which bank each file came from and cleans up the mess. `SQ *NORTHERN COFFEE 0144115` becomes
   Northern Coffee, category Food & Drinks, tag `coffee`. You teach it each vendor once and it remembers.
3. You review everything. Nothing leaves until you approve it.
4. It creates the entries in Toshl, and skips the ones that are already there.

It stands on three services, and I picked them because they are all free and let me use this even when I'm not at home:

| | What it is | What it does here |
|---|---|---|
| [**Toshl**](https://toshl.com) | A personal finance app, with good web and mobile apps | Where your expenses end up, and where you actually look at them |
| [**Supabase**](https://supabase.com) | A Postgres database with logins and serverless functions on top | The backend: your login, your settings, and the code that reads the statements |
| [**Cloudflare**](https://workers.cloudflare.com) | A global network that can also host websites | Serves the web app |

It currently understands exports from **Amex**, **Wealthsimple** (credit card and chequing) and **Wise**. Your bank is not
there? [You can add it](#how-to-add-your-own-bank), and an LLM can do most of the work.

## Why I created this

I care about security and banks unfortunately aren't secure (at least here in Canada).

Relaying your credentials to third-party services like Plaid isn't a safe solution in my point of view. Canada has an open banking law now, but as of the end of 2026
there is still nothing running that you and I can use.

So for now, I still see the need to collect my bank statements and share them with a middleman like this, that can parse and
organize my information and dump it elsewhere with a nice UX for me to consume it. It never sees my bank password, it runs on accounts that I own, and I can read every line of its code.

Hence why I picked Toshl, which is also free. Their mobile and web apps are good. No need to rebuild the good parts that
others have solved already :)

So the triad here (Supabase + Cloudflare + Toshl) is the sweet spot. This app works like a middleman, an ETL service, until
banks catch up and allow us peasants to use OAuth instead of feeding credentials to third parties because they don't do
their jobs well.

## How it all works together

```mermaid
flowchart LR
    you(["🧑‍💻 You<br/>any browser, anywhere"]):::you

    subgraph cf["☁️ Cloudflare · free tier"]
        web["🖥️ Frontend<br/>the web app"]:::cloudflare
        cron["⏰ Cron<br/>every other day"]:::cloudflare
    end

    subgraph sb["⚡ Supabase · free tier"]
        auth["🔐 Auth<br/>your login"]:::supabase
        api["⚙️ Edge Function<br/>reads, maps and imports"]:::supabase
        db[("🐘 Postgres<br/>settings and mappings")]:::supabase
    end

    toshl["📊 Toshl<br/>your finances, nicely"]:::toshl

    you -->|"1 · opens the app"| web
    you -->|"2 · signs in"| auth
    you ==>|"3 · drops statements,<br/>approves the import"| api
    api <--> db
    api ==>|"4 · creates entries"| toshl
    cron -.->|"keeps it awake"| api

    classDef you fill:#6366f1,stroke:#4338ca,color:#ffffff,stroke-width:2px
    classDef cloudflare fill:#f6821f,stroke:#c2610c,color:#ffffff,stroke-width:2px
    classDef supabase fill:#1f9d68,stroke:#14704a,color:#ffffff,stroke-width:2px
    classDef toshl fill:#e0457b,stroke:#a92b58,color:#ffffff,stroke-width:2px
    style cf fill:#f6821f1a,stroke:#f6821f,stroke-width:2px
    style sb fill:#1f9d681a,stroke:#1f9d68,stroke-width:2px
```

Your statements go straight from your browser to Supabase. They never pass through Cloudflare, which only hands out the
web app's files.

### Why the frontend and the backend live in different places

Because it's free. That's the whole reason :)

- Supabase's free tier gives you a real Postgres database, logins and functions, but it won't serve web pages. Any HTML
  you put there comes out as plain text.
- Cloudflare's free tier serves static sites with no limit on requests, so the frontend lives there.

Both free tiers are more than enough for this. One catch: Supabase pauses free projects after about a week without
activity, so Cloudflare also runs a tiny cron job that pokes the database every other day.

You could put everything behind one paid server too, but then you'd be paying for it.

### What happens to a statement

```mermaid
flowchart LR
    file["📄 Statement<br/>CSV or JSON"]:::input
    adapter["🏦 Adapter<br/>one per bank"]:::extract
    clean["🧹 Normalizer<br/>cleans vendor names"]:::transform
    map["🏷️ Mapper<br/>vendor, category, tags"]:::transform
    review{"👀 You<br/>review it"}:::you
    dedupe["🔍 Importer<br/>skips what's already there"]:::load
    toshl["📊 Toshl"]:::toshl

    file --> adapter --> clean --> map --> review
    review -->|"approve"| dedupe --> toshl
    review -.->|"new vendor?<br/>teach it once"| map

    classDef input fill:#64748b,stroke:#475569,color:#ffffff,stroke-width:2px
    classDef extract fill:#0ea5e9,stroke:#0369a1,color:#ffffff,stroke-width:2px
    classDef transform fill:#8b5cf6,stroke:#6d28d9,color:#ffffff,stroke-width:2px
    classDef you fill:#6366f1,stroke:#4338ca,color:#ffffff,stroke-width:2px
    classDef load fill:#1f9d68,stroke:#14704a,color:#ffffff,stroke-width:2px
    classDef toshl fill:#e0457b,stroke:#a92b58,color:#ffffff,stroke-width:2px
```

A vendor it doesn't know is never guessed. The import stops until you tell it what that vendor is.

## A quick tour

**Drop your statements.** You can mix banks in the same upload, it detects each one by its content.

<img src="docs/images/upload.png" alt="Three statements from different banks, ready to review" width="760">

**Teach it the vendors it doesn't know.** Pick a name, a category and tags. Next month it will remember.

<img src="docs/images/mapping.png" alt="Mapping two unknown vendors to a category and tags" width="760">

**Review, exclude what you don't want, approve.** That's the screenshot at the top of this page. If something fails
halfway, press Retry. It checks Toshl first and picks up where it stopped.

## How to run it locally

You need [Node 24](https://nodejs.org) and [Yarn](https://classic.yarnpkg.com). No Docker, no accounts, nothing to sign
up for.

```bash
git clone https://github.com/nicholaspufal/toshl-importer.git
cd toshl-importer
yarn install
yarn dev
```

Open http://127.0.0.1:4567 and sign in with `dev@example.com` and the password `local`.

This runs against a fake Toshl with made-up mappings, so you can break whatever you want. There are statements to play
with in [`test/fixtures`](test/fixtures).

Want to try it with your real Toshl account? Run `yarn dev:real`. Careful with this one: approving an import there creates
real entries. The app shows a big red banner so you don't forget.

Locally there is no Supabase and no Cloudflare. The database is [PGlite](https://pglite.dev), a real Postgres that runs
inside Node, and the login is a stand-in. [Here is everything that differs from production](docs/development.md).

## How to run it in production

You'll need free accounts on [Supabase](https://supabase.com), [Cloudflare](https://cloudflare.com) and
[Toshl](https://toshl.com). The short version:

1. **Supabase:** create a project, turn off sign-ups, and add one user. That's your login.
2. **Cloudflare:** create an API token that can edit Workers.
3. **Toshl:** create an API token.
4. Copy `.env.example` to `.env.production` and fill it in. Git ignores it.
5. Deploy both sides with one command:

   ```bash
   yarn deploy
   ```

6. Open your new app, sign in, and paste your Toshl token in Settings.

The [setup guide](docs/setup.md) walks you through each screen and tells you where to find every value. To update later,
pull the latest code and run `yarn install` and `yarn deploy` again.

## Supported banks

| Bank | Statement | Good to know |
|---|---|---|
| **Amex** | Credit card CSV | Card payments are skipped |
| **Wealthsimple** | Credit card CSV | Card payments and pending transactions are skipped |
| **Wealthsimple** | Chequing, monthly statement | Keep the account ID in the file name, the file itself doesn't say whose account it is |
| **Wealthsimple** | Chequing, activities export | Can have more than one account in it |
| **Wealthsimple** | Chequing, partial export | Only salary deposits are imported |
| **Wise** | Transaction history CSV | Keeps the original currency, Toshl converts it |
| **Anything else** | [Canonical JSON](docs/usage.md#statements) | A list of `vendor`, `amount` and `date`, if you'd rather convert it yourself |

Each one is an adapter: a small file that recognizes one format and turns it into the same simple list of transactions.
Everything after that is shared, so adapters stay small. Rows that shouldn't be imported are never dropped silently, the
app shows you each one and why it was skipped.

## How to add your own bank

An adapter answers two questions: "is this file mine?" and "what are the transactions in it?". The easiest way to start is
to copy [the Amex one](supabase/functions/_shared/toshl_importer/sources/amex_card_csv.ts).

1. Add your adapter to `supabase/functions/_shared/toshl_importer/sources/`.
2. Register it in [`sources.ts`](supabase/functions/_shared/toshl_importer/sources.ts).
3. Add a **made-up** statement to `test/fixtures/`, and its name to `test/sources/sources.test.ts`.
4. Run `yarn fixtures:update` and check the output yourself.
5. Run `yarn check`, then open a pull request so the rest of us can use it too :)

### Asking an LLM to do it

This is a great job for an LLM. The repo has an [`AGENTS.md`](AGENTS.md) with the rules, so tools like Claude Code and
opencode already know how things are done here.

**Don't paste your real statement into it.** Make a copy first and change the names, account numbers, amounts and dates.
Keep the header, the date format, the signs and any weird quoting exactly as they are, because that is what the adapter
has to deal with.

Then give it something like this:

```text
Read AGENTS.md and docs/architecture.md, then add support for statements from <BANK>.

I made up this statement, but the format is exactly what the bank exports:

<PASTE 5 TO 10 LINES, WITH THE HEADER>

What I know about it:
- Purchases are <positive/negative> and refunds are the opposite.
- These rows should be skipped: <card payments, internal transfers, pending ones...>
- The currency is <in a column / always CAD>.
- The file <does / does not> say which account it belongs to.

Copy the closest existing adapter. Write the fixture and a failing test first.
Skip rows with a reason, never silently. Don't guess what a column means, ask me.
Run yarn check before you say it's done.
```

Then drop a real statement into `yarn dev`, which never leaves your machine, and compare a few rows with your bank. Pay
attention to the signs. If your refunds show up as expenses, that's the first thing to look at.

## Common questions

**Is it really free?**
Yes. This app fits in the free tiers of Supabase and Cloudflare with a lot of room to spare. Toshl's free plan has a limit
of two accounts, and this only needs one.

**Where does my data go?**
To your own Supabase project, and then to Toshl. The statement files are not stored. The parsed rows are kept while you
review them and are deleted after the import. What stays is your settings and your vendor mappings.

**Does it ever see my bank password?**
No. It only sees the files you give it. The one secret it keeps is your Toshl token, which is encrypted, and the key is not
in the database.

**What if I import the same statement twice?**
Nothing happens. It checks Toshl for the same vendor, amount and date first. If you really bought two identical coffees on
the same day, it counts them, so both stay.

**Can more than one person use it?**
Each deploy has one login. It does understand households though: you can link chequing accounts to different people, and
their income gets tagged with their name.

**Can I send this to something other than Toshl?**
Not today. All the Toshl code lives in one client, so it's possible, but you'd have to write it.

**What about backups?**
Supabase's free tier doesn't have them, so run `yarn config:export backups/config.json --production` once in a while.

## Commands

| Command | What it does |
|---|---|
| `yarn dev` | Runs everything locally with a fake Toshl |
| `yarn dev:real` | Same, but with your real Toshl account |
| `yarn check` | Typechecks and runs all the tests |
| `yarn fixtures:update` | Regenerates the expected test outputs |
| `yarn deploy` | Deploys the database, the API and the web app |
| `yarn config:import <file>` | Replaces your settings and mappings with a config file |
| `yarn config:export <file>` | Saves your settings and mappings to a config file |
| `yarn db:check` | Checks the hosted database, without changing it |
| `yarn db:dump` | Downloads the hosted settings and mappings |
| `yarn db:restore:local <file>` | Loads that dump into your local database |
| `yarn toshl:setup` | Creates the refund category in Toshl |

`config:import`, `config:export` and `toshl:setup` use your local database, unless you add `--production`.

## More docs

- [Using the app](docs/usage.md)
- [Setup guide](docs/setup.md), for hosting your own
- [Local development](docs/development.md), and how it differs from production
- [Architecture](docs/architecture.md), including how duplicates and retries work

## License

[MIT](LICENSE). Use it, change it, share it.
