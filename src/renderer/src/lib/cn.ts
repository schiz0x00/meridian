/** Tiny class-name joiner. Filters out falsy values; no external dependency. */

export type ClassValue = string | number | false | null | undefined;

export function cn(...values: ClassValue[]): string {
  let out = "";
  for (const value of values) {
    if (!value) continue;
    if (typeof value === "number") {
      out += (out ? " " : "") + String(value);
    } else {
      out += (out ? " " : "") + value;
    }
  }
  return out;
}
