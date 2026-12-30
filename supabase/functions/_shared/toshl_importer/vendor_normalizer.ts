import { collapseWhitespace } from "./support/text.ts";

export function normalizeVendor(value: unknown): string {
  const upper = String(value ?? "").toUpperCase();
  const normalized = collapseWhitespace(
    upper
      .replace(/[*#]/g, " ")
      .replace(/\d{4,}/g, " ")
      // Letters of other alphabets stay, or their names would lose all meaning.
      .replace(/[^A-Z0-9\t\n\v\f\r ]/gu, (char) => (isOtherAlphabet(char) ? char : " ")),
  );

  // Names made only of long numbers or symbols would all become the same empty
  // vendor.
  return normalized || collapseWhitespace(upper);
}

function isOtherAlphabet(char: string): boolean {
  return /[\p{L}\p{M}]/u.test(char) && !/[\p{Script=Latin}\p{Script=Inherited}]/u.test(char);
}
