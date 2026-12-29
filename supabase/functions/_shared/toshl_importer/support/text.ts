// Ruby's String#strip only removes ASCII whitespace and NUL, while JavaScript's
// trim also removes characters such as NBSP. Vendor keys depend on the former.
export function strip(value: unknown): string {
  return toText(value).replace(/^[\0\t\n\v\f\r ]+|[\0\t\n\v\f\r ]+$/g, "");
}

export function collapseWhitespace(value: unknown): string {
  return strip(toText(value).replace(/[\t\n\v\f\r ]+/g, " "));
}

export function toText(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

// Tag and owner comparisons fold ASCII case only: "CAFÉ" and "café" differ.
export function asciiEqual(left: string, right: string): boolean {
  return asciiLower(left) === asciiLower(right);
}

function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (char) => char.toLowerCase());
}

// Locale-independent ordering, so sorting matches in every runtime.
export function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
