// Calendar dates as "YYYY-MM-DD" strings. Business dates never go through the
// local time zone.
const MONTHS = [
  "january", "february", "march", "april", "may", "june",
  "july", "august", "september", "october", "november", "december",
];

export function parseIsoDate(value: unknown): string | null {
  const match = String(value ?? "")
    .trim()
    .match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ]\d{2}:\d{2}.*)?$/);
  return match ? isoDate(Number(match[1]), Number(match[2]), Number(match[3])) : null;
}

// "22 Oct 2026" or "22 October 2026".
export function parseDayMonthYear(value: unknown): string | null {
  const match = String(value ?? "").trim().match(/^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/);
  if (!match) return null;

  const name = match[2].toLowerCase().replace(/^sept$/, "sep");
  const month = MONTHS.findIndex((entry) => entry === name || entry.slice(0, 3) === name);
  return month < 0 ? null : isoDate(Number(match[3]), month + 1, Number(match[1]));
}

export function addDays(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

function isoDate(year: number, month: number, day: number): string | null {
  const text = [
    String(year).padStart(4, "0"),
    String(month).padStart(2, "0"),
    String(day).padStart(2, "0"),
  ].join("-");
  const parsed = new Date(`${text}T00:00:00Z`);

  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(text) ? text : null;
}
