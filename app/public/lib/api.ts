import type { Progress } from "../../../supabase/functions/_shared/services/import_workflow.ts";
import { accessToken, forgetSession, PUBLISHABLE_KEY, SignedOutError, SUPABASE_URL } from "./session.ts";

export type { ImportSummary, Preview, PreviewTransaction, Progress } from
  "../../../supabase/functions/_shared/services/import_workflow.ts";
export type { Settings } from "../../../supabase/functions/_shared/toshl_importer/models.ts";

const BASE_URL = `${SUPABASE_URL}/functions/v1`;

export class ApiError extends Error {
  readonly code: string;
  readonly details: unknown;

  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

interface RequestOptions {
  method?: "GET" | "POST" | "PUT";
  body?: unknown;
  // Asks the server to report progress while it works.
  onProgress?: (progress: Progress) => void;
}

export async function api<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = "GET", body, onProgress } = options;
  const headers: Record<string, string> = {
    apikey: PUBLISHABLE_KEY,
    authorization: `Bearer ${await accessToken()}`,
    accept: onProgress ? "application/x-ndjson" : "application/json",
  };
  if (body !== undefined && !(body instanceof FormData)) headers["content-type"] = "application/json";

  let response: Response;

  try {
    response = await fetch(`${BASE_URL}${path}`, {
      method,
      headers,
      body: body === undefined || body instanceof FormData ? body as FormData | undefined : JSON.stringify(body),
    });
  } catch {
    throw connectionLost();
  }

  if (response.status === 401) {
    forgetSession();
    throw new SignedOutError("Your session ended. Sign in again.");
  }

  const streamed = response.headers.get("content-type")?.includes("application/x-ndjson");
  if (response.ok && streamed) return await readStream<T>(response, onProgress ?? (() => {}));

  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new ApiError(
      data?.error ?? "request_failed",
      data?.message ?? `The server returned an error (${response.status}). Try again.`,
      data?.details,
    );
  }
  return data as T;
}

async function readStream<T>(response: Response, onProgress: (progress: Progress) => void): Promise<T> {
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";

  for (;;) {
    const { done, value } = await reader.read().catch(() => {
      throw connectionLost();
    });
    // The last line is always a result or an error, so ending early means the
    // connection or the server went away.
    if (done) throw connectionLost();

    buffer += value;
    const lines = buffer.split("\n");
    buffer = lines.pop()!;

    for (const text of lines) {
      const line = JSON.parse(text);
      if (line.type === "result") return line.data;
      if (line.type === "error") throw new ApiError(line.error, line.message, line.details);
      onProgress(line);
    }
  }
}

function connectionLost(): ApiError {
  return new ApiError("connection_lost", "The connection to the server was lost.");
}
