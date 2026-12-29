import { createApp } from "../_shared/app.ts";
import { supabaseAuth } from "../_shared/auth.ts";
import { connectPostgres } from "../_shared/db/postgres.ts";
import { TokenCipher } from "../_shared/services/token_cipher.ts";
import { ToshlClient } from "../_shared/toshl_importer/toshl_client.ts";

function required(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

// Projects with the new API keys receive a dictionary; older ones a single key.
function publishableKey(): string {
  const keys = JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS") || "{}");
  return keys.default ?? Object.values(keys)[0] ?? required("SUPABASE_ANON_KEY");
}

Deno.serve(createApp({
  db: connectPostgres(required("SUPABASE_DB_URL"), { ssl: "prefer" }),
  authenticate: supabaseAuth({
    url: required("SUPABASE_URL"),
    publishableKey: publishableKey(),
    ownerEmail: required("OWNER_EMAIL"),
  }),
  cipher: new TokenCipher(required("SETTINGS_ENCRYPTION_KEY")),
  createClient: (token) => new ToshlClient(token),
  origin: required("APP_ORIGIN"),
}));
