import { collapseWhitespace } from "./support/text.ts";

export function normalizeVendor(value: unknown): string {
  const upper = String(value ?? "").toUpperCase();
  const normalized = collapseWhitespace(
    upper
      .replace(/[*#]/g, " ")
      .replace(/\d{4,}/g, " ")
      .replace(/[^A-Z0-9\t\n\v\f\r ]/g, " "),
  );

  // Names in other alphabets, or only long numbers, would all become the same
  // empty vendor.
  return normalized || collapseWhitespace(upper);
}
