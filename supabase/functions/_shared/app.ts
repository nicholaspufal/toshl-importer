import type { Authenticate } from "./auth.ts";
import type { Database } from "./db/database.ts";
import { AppError } from "./services/errors.ts";
import { type Emit, ImportWorkflow } from "./services/import_workflow.ts";
import { MappingStore } from "./services/mapping_store.ts";
import { deleteExpiredSessions, SessionStore } from "./services/session_store.ts";
import { missingSettings, normalizeSettings } from "./services/settings_input.ts";
import { SettingsStore } from "./services/settings_store.ts";
import type { TokenCipher } from "./services/token_cipher.ts";
import type { SourceFile } from "./toshl_importer/models.ts";
import { strip } from "./toshl_importer/support/text.ts";
import { type ToshlApi, ToshlApiError } from "./toshl_importer/toshl_client.ts";

const MAX_FILES = 12;
const MAX_FILE_SIZE = 5 * 1024 * 1024;
const MAX_UPLOAD_SIZE = 20 * 1024 * 1024;
const MAX_JSON_SIZE = 1024 * 1024;

export const NDJSON = "application/x-ndjson";

export interface AppOptions {
  db: Database;
  authenticate: Authenticate;
  cipher: TokenCipher;
  createClient: (token: string) => ToshlApi;
  // The web app's origin, the only one browsers may call from.
  origin: string;
  // Shown in the UI. "fake" never reaches Toshl; "local-real" does, from a
  // development machine.
  mode?: "hosted" | "fake" | "local-real";
  // Replaced in tests, so that running out of time is repeatable.
  passBudgetMs?: number;
  now?: () => number;
}

interface Context {
  request: Request;
  params: string[];
  stores: { settings: SettingsStore; mappings: MappingStore; sessions: SessionStore };
  workflow: (emit: Emit) => ImportWorkflow;
}

type Handler = (context: Context) => Promise<Response>;

export function createApp(options: AppOptions): (request: Request) => Promise<Response> {
  const { db, authenticate, cipher, createClient, origin, mode = "hosted", passBudgetMs, now } = options;

  const routes: [method: string, path: RegExp, handler: Handler][] = [
    ["GET", /^\/api\/config$/, async ({ stores }) => {
      const [{ settings, token }, interrupted] = await Promise.all([
        stores.settings.read(),
        stores.sessions.interrupted(),
      ]);
      return Response.json({ mode, missing_settings: missingSettings(settings, token !== null), interrupted });
    }],

    ["GET", /^\/api\/settings$/, async ({ stores }) => {
      const { settings, token } = await stores.settings.read();
      return Response.json({ ...settings, token_configured: token !== null });
    }],

    ["PUT", /^\/api\/settings$/, async ({ request, stores }) => {
      const body = await readJson(request);
      await stores.settings.save(normalizeSettings(body), strip(body.toshl_api_token));
      const { settings, token } = await stores.settings.read();
      return Response.json({ ...settings, token_configured: token !== null });
    }],

    ["POST", /^\/api\/preview$/, async ({ request, workflow }) => {
      const files = await readFiles(request);
      return respond(request, (emit) => workflow(emit).preview(files));
    }],

    ["POST", /^\/api\/sessions\/([^/]+)\/refresh$/, async ({ request, params: [id], workflow }) => {
      const body = await readJson(request);
      return respond(request, (emit) =>
        workflow(emit).refresh(id, { cutDate: body.cut_date, reload: body.reload === true }));
    }],

    ["POST", /^\/api\/mappings$/, async ({ request, stores, workflow }) => {
      const body = await readJson(request);
      const id = sessionId(body);
      await stores.sessions.read(id);
      await stores.mappings.update(
        String(body.rule_id ?? ""),
        body,
        typeof body.expected_match === "string" ? body.expected_match : undefined,
      );
      return respond(request, (emit) => workflow(emit).refresh(id));
    }],

    ["POST", /^\/api\/mappings\/bulk$/, async ({ request, stores }) => {
      const body = await readJson(request);
      await stores.sessions.read(sessionId(body));
      if (!Array.isArray(body.rules) || body.rules.length === 0) {
        throw new AppError("invalid_mapping", "Add at least one mapping rule.");
      }
      return Response.json(await stores.mappings.createMany(body.rules));
    }],

    ["POST", /^\/api\/import$/, async ({ request, workflow }) => {
      const body = await readJson(request);
      const id = sessionId(body);
      return respond(request, (emit) => workflow(emit).import(id, body.excluded_rows, body.fingerprint));
    }],
  ];

  const handle = async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url);

    if (request.method === "OPTIONS") return new Response(null, { status: 204 });

    // Public: the keep-alive cron calls it. The query counts as database
    // activity, and clears uploads that were never imported.
    if (pathname === "/api/health") {
      await db.asAdmin(deleteExpiredSessions);
      return Response.json({ ok: true });
    }

    const userId = await authenticate(request);

    for (const [method, path, handler] of routes) {
      const match = pathname.match(path);
      if (!match || method !== request.method) continue;

      const stores = {
        settings: new SettingsStore(db, userId, cipher),
        mappings: new MappingStore(db, userId),
        sessions: new SessionStore(db, userId),
      };
      return await handler({
        request,
        params: match.slice(1),
        stores,
        workflow: (emit) => new ImportWorkflow({ stores, createClient, emit, passBudgetMs, now }),
      });
    }

    throw new AppError("not_found", "Not found", 404);
  };

  return async (request) => {
    let response: Response;

    try {
      response = await handle(request);
    } catch (error) {
      const { status, ...body } = describe(error);
      response = Response.json(body, { status });
    }

    response.headers.set("access-control-allow-origin", origin);
    response.headers.set("access-control-allow-headers", "authorization, apikey, content-type, accept");
    response.headers.set("access-control-allow-methods", "GET, POST, PUT, OPTIONS");
    response.headers.set("access-control-max-age", "86400");
    response.headers.set("cache-control", "no-store");
    response.headers.set("vary", "origin");
    return response;
  };
}

// Plain JSON by default. A client that accepts NDJSON gets progress lines while
// the work runs, then one "result" or "error" line.
async function respond(request: Request, work: (emit: Emit) => Promise<unknown>): Promise<Response> {
  if (!request.headers.get("accept")?.includes(NDJSON)) {
    return Response.json(await work(() => {}));
  }

  const encoder = new TextEncoder();
  let open = true;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (line: unknown) => {
        if (open) controller.enqueue(encoder.encode(`${JSON.stringify(line)}\n`));
      };

      try {
        send({ type: "result", data: await work(send) });
      } catch (error) {
        send({ type: "error", ...describe(error) });
      }

      if (open) controller.close();
      open = false;
    },
    // The browser left. The work finishes on its own and stays resumable.
    cancel() {
      open = false;
    },
  });

  return new Response(stream, { headers: { "content-type": NDJSON } });
}

function describe(error: unknown) {
  if (error instanceof AppError) {
    return { status: error.status, error: error.code, message: error.message, details: error.details };
  }
  if (error instanceof ToshlApiError) {
    return { status: 502, error: "toshl_error", message: error.message };
  }

  console.error(error);
  return { status: 500, error: "internal_error", message: "Something went wrong. Try again." };
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  assertSize(request, MAX_JSON_SIZE);
  const text = await request.text();
  if (!text) return {};

  try {
    const body = JSON.parse(text);
    if (typeof body === "object" && body !== null && !Array.isArray(body)) return body;
  } catch {
    // Reported below.
  }

  throw new AppError("invalid_json", "Request body must be a JSON object", 400);
}

function sessionId(body: Record<string, unknown>): string {
  if (typeof body.session_id === "string" && body.session_id) return body.session_id;
  throw new AppError("invalid_upload", "Import session is required");
}

async function readFiles(request: Request): Promise<SourceFile[]> {
  assertSize(request, MAX_UPLOAD_SIZE);
  let uploads: File[] = [];

  try {
    const form = await request.formData();
    uploads = form.getAll("files[]").filter((value) => value instanceof File);
  } catch {
    // Not a form: the same as sending no files.
  }

  if (uploads.length === 0) throw new AppError("invalid_upload", "Upload at least one statement.");
  if (uploads.length > MAX_FILES) {
    throw new AppError("invalid_upload", `Upload at most ${MAX_FILES} statements.`);
  }

  return await Promise.all(uploads.map(async (file) => {
    const reject = (message: string): never => {
      throw new AppError("invalid_upload", "Some statements could not be read.", 422, [
        { name: file.name, message },
      ]);
    };

    if (!/\.(csv|json)$/i.test(file.name)) reject("not a CSV or JSON file");
    if (file.size > MAX_FILE_SIZE) reject("larger than 5 MB");

    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
      return { name: file.name, text };
    } catch {
      return reject("not saved as UTF-8 text");
    }
  }));
}

function assertSize(request: Request, limit: number): void {
  if (Number(request.headers.get("content-length") ?? 0) > limit) {
    throw new AppError("invalid_upload", "The upload is too large.", 413);
  }
}
