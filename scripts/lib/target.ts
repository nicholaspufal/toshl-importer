import { connectPostgres } from "../../supabase/functions/_shared/db/postgres.ts";
import type { Database } from "../../supabase/functions/_shared/db/database.ts";
import { MappingStore } from "../../supabase/functions/_shared/services/mapping_store.ts";
import { SettingsStore } from "../../supabase/functions/_shared/services/settings_store.ts";
import { TokenCipher } from "../../supabase/functions/_shared/services/token_cipher.ts";
import { loadEnv, localEncryptionKey, requireEnv } from "./env.ts";
import { LOCAL_USER, openLocalDatabase } from "./local_database.ts";

export interface Target {
  name: "local" | "production";
  db: Database;
  userId: string;
  settings: SettingsStore;
  mappings: MappingStore;
}

// Opens the local database, or the hosted one with --production.
export async function withTarget(production: boolean, work: (target: Target) => Promise<void>): Promise<void> {
  if (production) loadEnv(".env.production");
  const db = production ? connectPostgres(requireEnv("SUPABASE_DB_URL")) : await openLocalDatabase("tmp/database");

  try {
    const userId = production ? await findOwner(db, requireEnv("OWNER_EMAIL")) : LOCAL_USER.id;
    const cipher = new TokenCipher(production ? requireEnv("SETTINGS_ENCRYPTION_KEY") : localEncryptionKey());

    await work({
      name: production ? "production" : "local",
      db,
      userId,
      settings: new SettingsStore(db, userId, cipher),
      mappings: new MappingStore(db, userId),
    });
  } finally {
    await db.close();
  }
}

async function findOwner(db: Database, email: string): Promise<string> {
  const [user] = await db.asAdmin((query) =>
    query<{ id: string }>("select id from auth.users where lower(email) = lower($1)", [email.trim()])
  );
  if (!user) throw new Error("No Supabase user has the OWNER_EMAIL address. Add it under Authentication > Users.");
  return user.id;
}

// Prints a plain message instead of a stack trace.
export async function run(main: () => Promise<void>): Promise<void> {
  try {
    await main();
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
