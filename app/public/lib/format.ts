const formatters = new Map<string, Intl.NumberFormat>();
const shortDate = new Intl.DateTimeFormat("en-CA", { month: "short", day: "numeric" });

export function formatMoney(value: number, code: string): string {
  let formatter = formatters.get(code);

  if (!formatter) {
    formatter = new Intl.NumberFormat("en-CA", { style: "currency", currency: code });
    formatters.set(code, formatter);
  }

  return formatter.format(value);
}

// Canonical amounts are positive for expenses; people expect the opposite.
export function formatAmount(amount: number, code: string, baseCurrency: string): string {
  const suffix = code === baseCurrency ? "" : ` ${code}`;
  return amount < 0
    ? `+${formatMoney(Math.abs(amount), code)}${suffix}`
    : `${formatMoney(-amount, code)}${suffix}`;
}

export function formatDate(value: string): string {
  return shortDate.format(new Date(`${value}T12:00:00`));
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb < 10 ? 1 : 0)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

export function titleCase(value: string): string {
  return value.toLowerCase().replace(/\b[a-z]/g, (char) => char.toUpperCase());
}
