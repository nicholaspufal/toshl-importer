import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { test as base } from "@playwright/test";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const FIRST_PORT = Number(process.env.E2E_PORT ?? 49173);

// Each worker runs its own server, so tests in different workers never share
// a database or a fake Toshl.
export const test = base.extend<object, { serverUrl: string }>({
  serverUrl: [
    // deno-lint-ignore no-empty-pattern
    async ({}, use, { parallelIndex }) => {
      const port = FIRST_PORT + parallelIndex;
      const server = spawn("node", ["scripts/dev.ts", "--ephemeral"], {
        cwd: ROOT,
        env: { ...process.env, PORT: String(port) },
        stdio: ["ignore", "pipe", "inherit"],
      });

      await Promise.race([
        once(server.stdout, "data"),
        once(server, "exit").then(() => {
          throw new Error(`The test server on port ${port} did not start`);
        }),
      ]);
      await use(`http://127.0.0.1:${port}`);

      const stopped = once(server, "exit");
      server.kill("SIGTERM");
      await stopped;
    },
    { scope: "worker" },
  ],
  baseURL: ({ serverUrl }, use) => use(serverUrl),
});
