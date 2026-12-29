import { after } from "node:test";
import { LOCAL_USER, openLocalDatabase } from "../../scripts/lib/local_database.ts";
import { type AppOptions, createApp, NDJSON } from "../../supabase/functions/_shared/app.ts";
import { FakeToshlClient } from "../../supabase/functions/_shared/dev/fake_toshl_client.ts";
import { MappingStore } from "../../supabase/functions/_shared/services/mapping_store.ts";
import type { Preview } from "../../supabase/functions/_shared/services/import_workflow.ts";
import { SettingsStore } from "../../supabase/functions/_shared/services/settings_store.ts";
import { TokenCipher } from "../../supabase/functions/_shared/services/token_cipher.ts";
import { categories, CONFIG, readFixture } from "./helpers.ts";

export const cipher = new TokenCipher(Buffer.alloc(32, 7).toString("base64"));

// Starting Postgres is slow, so each test file shares one and empties it.
const database = openLocalDatabase();
after(async () => (await database).close());

export async function startApp(overrides: Partial<AppOptions> = {}) {
  const db = await database;
  await db.asAdmin(async (query) => {
    await query("delete from auth.users");
    await query("insert into auth.users (id, email) values ($1, $2)", [LOCAL_USER.id, LOCAL_USER.email]);
  });
  const toshl = new FakeToshlClient({ categories: categories() });
  const state = { toshl, clientsBuilt: 0 };
  const settings = new SettingsStore(db, LOCAL_USER.id, cipher);
  const mappings = new MappingStore(db, LOCAL_USER.id);
  await settings.save(CONFIG.settings, "test-token");
  await mappings.replaceAll(CONFIG.vendor_rules);

  const handle = createApp({
    db,
    cipher,
    authenticate: () => Promise.resolve(LOCAL_USER.id),
    createClient: () => {
      state.clientsBuilt += 1;
      return state.toshl;
    },
    origin: "https://app.example",
    ...overrides,
  });

  const send = (method: string, path: string, body?: BodyInit, headers = {}) =>
    handle(new Request(`https://api.example${path}`, { method, body, headers }));

  const json = async (method: string, path: string, body?: unknown) => {
    const response = await send(method, path, body === undefined ? undefined : JSON.stringify(body));
    return { status: response.status, body: await response.json() };
  };

  const upload = async (...files: { name: string; text: string | Uint8Array<ArrayBuffer> }[]) => {
    const form = new FormData();
    files.forEach(({ name, text }) => form.append("files[]", new File([text], name)));
    const response = await send("POST", "/api/preview", form);
    return { status: response.status, body: await response.json() };
  };

  return {
    db,
    state,
    settings,
    mappings,
    send,
    json,
    upload,
    post: (path: string, body: unknown = {}) => json("POST", path, body),
    // Uploads fixtures and expects a preview.
    preview: async (...names: string[]): Promise<Preview> => {
      const { status, body } = await upload(...names.map((name) => ({ name, text: readFixture(name) })));
      if (status !== 200) throw new Error(JSON.stringify(body));
      return body;
    },
    // Reads a streamed response as its list of lines.
    stream: async (path: string, body: unknown) => {
      const response = await send("POST", path, JSON.stringify(body), { accept: NDJSON });
      return (await response.text()).trim().split("\n").map((line) => JSON.parse(line));
    },
  };
}
