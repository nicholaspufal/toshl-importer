// Runs the whole app on this machine: the web app, the API, a small stand-in
// for Supabase Auth, and Postgres in this process.
//
//   yarn dev         fake in-memory Toshl
//   yarn dev:real    your real Toshl account
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { createApp } from "../supabase/functions/_shared/app.ts";
import { supabaseAuth } from "../supabase/functions/_shared/auth.ts";
import { FakeToshlClient } from "../supabase/functions/_shared/dev/fake_toshl_client.ts";
import { parseConfig } from "../supabase/functions/_shared/services/config_file.ts";
import { MappingStore } from "../supabase/functions/_shared/services/mapping_store.ts";
import { SettingsStore } from "../supabase/functions/_shared/services/settings_store.ts";
import { TokenCipher } from "../supabase/functions/_shared/services/token_cipher.ts";
import type { EntryType } from "../supabase/functions/_shared/toshl_importer/models.ts";
import { ToshlClient } from "../supabase/functions/_shared/toshl_importer/toshl_client.ts";
import { buildWeb, contentSecurityPolicy } from "./lib/build_web.ts";
import { localEncryptionKey } from "./lib/env.ts";
import { LOCAL_USER, openLocalDatabase } from "./lib/local_database.ts";

const real = process.argv.includes("--real");
// Keeps nothing on disk. Used by the browser tests.
const ephemeral = process.argv.includes("--ephemeral");
const port = Number(process.env.PORT ?? 4567);
const origin = `http://127.0.0.1:${port}`;
const password = "local";
const outdir = resolve(ephemeral ? `tmp/web-${port}` : "tmp/web");
const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".map": "application/json",
};

const cipher = new TokenCipher(ephemeral ? Buffer.alloc(32, 1).toString("base64") : localEncryptionKey());
const [db] = await Promise.all([
  openLocalDatabase(ephemeral ? undefined : "tmp/database"),
  buildWeb({ outdir, supabaseUrl: "", publishableKey: "local" }),
]);
const settings = new SettingsStore(db, LOCAL_USER.id, cipher);
const mappings = new MappingStore(db, LOCAL_USER.id);

// Fake mode works out of the box with the example config.
if (!real && !(await settings.read()).settings.toshl_account_id) await loadExample();

let fake = new FakeToshlClient({ categories: await fakeCategories() });

const app = createApp({
  db,
  cipher,
  origin,
  mode: real ? "local-real" : "fake",
  createClient: (token) => (real ? new ToshlClient(token) : fake),
  authenticate: supabaseAuth({
    url: origin,
    publishableKey: "local",
    ownerEmail: LOCAL_USER.email,
    fetchImpl: (input, init) => localAuth(new Request(input, init)),
  }),
});

const server = createServer(async (incoming, outgoing) => {
  // Another site must not reach this server through a rebound host name.
  if (incoming.headers.host !== `127.0.0.1:${port}`) {
    outgoing.writeHead(403).end();
    return;
  }

  const hasBody = incoming.method !== "GET" && incoming.method !== "HEAD";
  const request = new Request(`${origin}${incoming.url}`, {
    method: incoming.method,
    headers: Object.entries(incoming.headers).map(([name, value]) => [name, String(value)]),
    body: hasBody ? Readable.toWeb(incoming) as ReadableStream : undefined,
    duplex: "half",
  } as RequestInit);

  const response = await route(request).catch((error) => {
    console.error(error);
    return new Response("Internal error", { status: 500 });
  });
  outgoing.writeHead(response.status, Object.fromEntries(response.headers));
  if (!response.body) return void outgoing.end();

  Readable.fromWeb(response.body as NodeReadableStream).on("error", () => outgoing.destroy()).pipe(outgoing);
});

server.listen(port, "127.0.0.1", () => {
  console.log(`Toshl Importer: ${origin}`);
  console.log(`Sign in with ${LOCAL_USER.email} and the password "${password}".`);
  console.log(real ? "REAL TOSHL: approving an import writes to your account." : "Fake Toshl: nothing leaves this machine.");
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    server.close();
    server.closeAllConnections();
    await db.close();
    process.exit(0);
  });
}

function route(request: Request): Promise<Response> {
  const url = new URL(request.url);

  if (url.pathname.startsWith("/functions/v1/")) {
    // Supabase also removes this prefix before calling the function.
    url.pathname = url.pathname.slice("/functions/v1".length);
    return app(new Request(url, request));
  }
  if (url.pathname.startsWith("/auth/v1/")) return localAuth(request);
  if (ephemeral && url.pathname === "/__test/reset") return reset(request);
  return Promise.resolve(staticFile(url.pathname));
}

function staticFile(pathname: string): Response {
  const path = resolve(outdir, `.${pathname === "/" ? "/index.html" : decodeURIComponent(pathname)}`);
  if (!path.startsWith(outdir + sep) || !types[extname(path)] || !existsSync(path)) {
    return new Response("Not found", { status: 404 });
  }

  return new Response(readFileSync(path), {
    headers: { "content-type": types[extname(path)], "content-security-policy": contentSecurityPolicy("") },
  });
}

// The three Supabase Auth endpoints the app uses, for the one local account.
async function localAuth(request: Request): Promise<Response> {
  const { pathname, searchParams } = new URL(request.url);

  if (pathname === "/auth/v1/user") {
    return request.headers.get("authorization") === "Bearer local-access"
      ? Response.json({ ...LOCAL_USER, email_confirmed_at: "2026-01-01T00:00:00Z" })
      : Response.json({}, { status: 403 });
  }
  if (pathname === "/auth/v1/logout") return new Response(null, { status: 204 });

  const body = await request.json().catch(() => ({}));
  const allowed = searchParams.get("grant_type") === "password"
    ? body.email === LOCAL_USER.email && body.password === password
    : body.refresh_token === "local-refresh";

  return allowed
    ? Response.json({ access_token: "local-access", refresh_token: "local-refresh", expires_in: 3600 })
    : Response.json({}, { status: 400 });
}

async function loadExample(): Promise<void> {
  const example = parseConfig(readFileSync("config/config.example.json", "utf8"));
  await settings.save(example.settings, "fake-token");
  await mappings.replaceAll(example.vendor_rules);
}

// Gives each browser test a clean start, optionally with a slow, failing or
// unconfigured setup.
async function reset(request: Request): Promise<Response> {
  const { empty, ...behaviour } = await request.json();
  await db.asAdmin(async (query) => {
    await query("delete from public.import_sessions");
    await query("delete from public.settings");
  });
  await loadExample();
  fake = new FakeToshlClient({ categories: await fakeCategories() });
  Object.assign(fake.behaviour, behaviour);
  if (empty) await db.asAdmin((query) => query("delete from public.settings"));
  return Response.json({ ok: true });
}

async function fakeCategories() {
  const rules = await mappings.rules();
  const { settings: { refund_category } } = await settings.read();
  const list = (type: EntryType, names: string[]) =>
    [...new Set(names.filter(Boolean))].map((name) => ({ id: `${type}-${name}`, name, type }));

  return [
    ...list("expense", [...rules.map((rule) => rule.category), "Purchases"]),
    ...list("income", [...rules.map((rule) => rule.income_category), "Other", refund_category]),
  ];
}
