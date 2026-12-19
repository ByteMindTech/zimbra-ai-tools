/** Timezone helpers for calendar input/output (no dependencies: Intl only). */

function partsIn(tz: string, ms: number): Record<string, number> {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });
  const out: Record<string, number> = {};
  for (const p of fmt.formatToParts(new Date(ms))) if (p.type !== "literal") out[p.type] = Number(p.value);
  return out;
}

/** Offset of `tz` from UTC at instant `ms`, in milliseconds (positive east of Greenwich). */
export function tzOffsetMs(tz: string, ms: number): number {
  const p = partsIn(tz, ms);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

export interface ParsedDateTime {
  /** UTC epoch milliseconds. */
  ms: number;
  /** True when the input was a bare date (YYYY-MM-DD). */
  dateOnly: boolean;
  /** Local wall-clock components in the target timezone. */
  local: { y: number; mo: number; d: number; h: number; mi: number; s: number };
}

const ISO = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i;

/**
 * Parses "2026-12-20", "2026-12-20T10:00" (wall-clock in `tz`) or "2026-12-20T10:00:00+01:00" / "...Z".
 */
export function parseDateTime(input: string, tz: string): ParsedDateTime {
  const m = ISO.exec(input.trim());
  if (!m) {
    throw new Error(`Invalid date/time "${input}". Use ISO 8601, e.g. 2026-12-20, 2026-12-20T14:30 or 2026-12-20T14:30:00+01:00.`);
  }
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dateOnly = m[4] === undefined;
  const [h, mi, s] = [Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0)];
  const wall = Date.UTC(y, mo - 1, d, h, mi, s);
  let ms: number;
  if (m[7]) {
    const off = m[7].toUpperCase() === "Z" ? 0 : offsetFromString(m[7]);
    ms = wall - off;
  } else {
    ms = wall - tzOffsetMs(tz, wall);
    const corrected = wall - tzOffsetMs(tz, ms); // handles DST transitions
    ms = corrected;
  }
  const lp = partsIn(tz, ms);
  return { ms, dateOnly, local: { y: lp.year, mo: lp.month, d: lp.day, h: lp.hour, mi: lp.minute, s: lp.second } };
}

function offsetFromString(s: string): number {
  const sign = s[0] === "-" ? -1 : 1;
  const digits = s.slice(1).replace(":", "");
  return sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4))) * 60_000;
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/** Zimbra calendar wall-clock format: 20261220T143000 */
export function zimbraLocal(p: ParsedDateTime["local"]): string {
  return `${p.y}${pad(p.mo)}${pad(p.d)}T${pad(p.h)}${pad(p.mi)}${pad(p.s)}`;
}

export function zimbraDate(p: ParsedDateTime["local"]): string {
  return `${p.y}${pad(p.mo)}${pad(p.d)}`;
}

/** "2026-12-20 14:30" in `tz`. */
export function formatInTz(ms: number | undefined, tz: string, withTime = true): string {
  if (ms === undefined) return "unknown";
  const p = partsIn(tz, ms);
  const date = `${p.year}-${pad(p.month)}-${pad(p.day)}`;
  return withTime ? `${date} ${pad(p.hour)}:${pad(p.minute)}` : date;
}

/** ISO 8601 with the tz offset, e.g. 2026-12-20T14:30:00+01:00 */
export function isoInTz(ms: number, tz: string): string {
  const p = partsIn(tz, ms);
  const off = tzOffsetMs(tz, ms) / 60_000;
  const sign = off >= 0 ? "+" : "-";
  const abs = Math.abs(off);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}
