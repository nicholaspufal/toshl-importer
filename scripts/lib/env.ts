import { appendFileSync, existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { loadEnvFile } from "node:process";

// Reads a gitignored env file when it exists. Real environment variables win.
export function loadEnv(path: string): void {
  if (existsSync(path)) loadEnvFile(path);
}

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set. Add it to .env.production (see .env.example).`);
  return value;
}

// The key for the local database, created on first use.
export function localEncryptionKey(): string {
  loadEnv(".env.local");

  if (!process.env.SETTINGS_ENCRYPTION_KEY) {
    process.env.SETTINGS_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    appendFileSync(".env.local", `SETTINGS_ENCRYPTION_KEY=${process.env.SETTINGS_ENCRYPTION_KEY}\n`, { mode: 0o600 });
  }

  return process.env.SETTINGS_ENCRYPTION_KEY;
}
