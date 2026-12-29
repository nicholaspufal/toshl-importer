import { collapseWhitespace } from "./support/text.ts";

export function normalizeVendor(value: unknown): string {
  return collapseWhitespace(
    String(value ?? "")
      .toUpperCase()
      .replace(/[*#]/g, " ")
      .replace(/\d{4,}/g, " ")
      .replace(/[^A-Z0-9\t\n\v\f\r ]/g, " "),
  );
}
