import { strip } from "./text.ts";

export class MalformedCsvError extends Error {}

export interface CsvRow {
  // Line number a person sees in a spreadsheet: the header is row 1.
  number: number;
  get(header: string): string;
}

export interface CsvTable {
  headers: string[];
  rows: CsvRow[];
}

// A strict parser: stray quotes and mixed line endings are errors, so a damaged
// export is reported as unsupported instead of being half-imported.
export function parseCsv(input: string): CsvTable {
  const records = parseRecords(input.replace(/^\uFEFF/, ""));
  const headers = (records.shift() ?? []).map(strip);

  const rows = records.flatMap((fields, index) => {
    // Blank lines keep their place in the row numbering but are not rows.
    if (fields.length === 1 && fields[0] === "") return [];

    return [{
      number: index + 2,
      get: (header: string) => fields[headers.indexOf(header)] ?? "",
    }];
  });

  return { headers, rows };
}

function parseRecords(text: string): string[][] {
  const newline = text.match(/\r\n|\n|\r/)?.[0] ?? "\n";
  const records: string[][] = [];
  let fields: string[] = [];
  let position = 0;

  while (position < text.length) {
    let value = "";

    if (text[position] === '"') {
      position += 1;

      for (;;) {
        const quote = text.indexOf('"', position);
        if (quote < 0) throw new MalformedCsvError("Unclosed quoted field");
        value += text.slice(position, quote);
        position = quote + 1;
        if (text[position] !== '"') break;
        value += '"';
        position += 1;
      }
    } else {
      const start = position;
      while (position < text.length && !',"\r\n'.includes(text[position])) position += 1;
      value = text.slice(start, position);
    }

    fields.push(value);

    if (position >= text.length) break;

    if (text[position] === ",") {
      position += 1;
      if (position >= text.length) fields.push("");
    } else if (text.startsWith(newline, position)) {
      position += newline.length;
      records.push(fields);
      fields = [];
    } else {
      throw new MalformedCsvError("Illegal quoting or line ending");
    }
  }

  if (fields.length > 0) records.push(fields);
  return records;
}
