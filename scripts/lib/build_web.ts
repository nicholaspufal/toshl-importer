import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const SOURCE = fileURLToPath(new URL("../../app/public/", import.meta.url));

// Bundles the web app. The two values are public; anything secret stays on the
// server.
export async function buildWeb(
  { outdir, supabaseUrl, publishableKey }: { outdir: string; supabaseUrl: string; publishableKey: string },
): Promise<void> {
  rmSync(outdir, { recursive: true, force: true });
  mkdirSync(outdir, { recursive: true });
  for (const name of ["index.html", "styles.css", "assets"]) {
    cpSync(`${SOURCE}${name}`, `${outdir}/${name}`, { recursive: true });
  }

  await build({
    entryPoints: [`${SOURCE}app.ts`],
    outfile: `${outdir}/app.js`,
    bundle: true,
    format: "esm",
    target: "es2022",
    minify: true,
    sourcemap: true,
    logLevel: "warning",
    define: {
      __SUPABASE_URL__: JSON.stringify(supabaseUrl),
      __SUPABASE_PUBLISHABLE_KEY__: JSON.stringify(publishableKey),
    },
  });

  // Cloudflare applies this file to every response.
  writeFileSync(
    `${outdir}/_headers`,
    [
      "/*",
      `  Content-Security-Policy: ${contentSecurityPolicy(supabaseUrl)}`,
      "  Referrer-Policy: no-referrer",
      "  X-Content-Type-Options: nosniff",
      "",
    ].join("\n"),
  );
}

export function contentSecurityPolicy(supabaseUrl: string): string {
  return [
    "default-src 'self'",
    `connect-src 'self' ${supabaseUrl}`.trim(),
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}
