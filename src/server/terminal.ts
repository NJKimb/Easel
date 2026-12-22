// Plain text for the terminal: tables, durations, and words that came from a model or a person.

/** One line of somebody else's text, without control characters (a title must not be able to steer the terminal). */
export function plain(text: string, max = 100): string {
  const line = text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/ {3,}/g, "  ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** Columns lined up under their headings. Columns named in `right` hold numbers. */
export function table(headings: readonly string[], rows: readonly (readonly string[])[], right: readonly string[] = []): string {
  const widths = headings.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (cells: readonly string[]) => cells.map((c, i) => (right.includes(headings[i]) ? c.padStart(widths[i]) : c.padEnd(widths[i]))).join("  ").trimEnd();
  return [headings, ...rows].map(line).join("\n") + "\n";
}

/** "8s", "3m 05s", "1h 02m" */
export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const two = (n: number) => String(n).padStart(2, "0");
  if (s < 60) return `${s}s`;
  return s < 3600 ? `${Math.floor(s / 60)}m ${two(s % 60)}s` : `${Math.floor(s / 3600)}h ${two(Math.floor((s % 3600) / 60))}m`;
}

/** "950", "12.3k", "1.2M" */
export function count(n: number): string {
  if (n < 1000) return String(n);
  return n < 999_950 ? `${(n / 1000).toFixed(1)}k` : `${(n / 1_000_000).toFixed(1)}M`;
}
