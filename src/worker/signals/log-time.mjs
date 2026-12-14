// Workers Logs give a row's time without a zone, and it is UTC. Date.parse reads a zoneless
// date-time as local time, which put every log row hours off on a non-UTC PC (#19).
const ZONELESS = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?$/;

/** A Workers Logs or Analytics time as epoch milliseconds, or NaN when it is not a time. */
export function logTime(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : Number.NaN;
  if (typeof value !== "string") return Number.NaN;
  const parts = ZONELESS.exec(value);
  if (!parts) return Date.parse(value);
  const [, year, month, day, hour, minute, second = "0", fraction = ""] = parts;
  return Date.UTC(+year, +month - 1, +day, +hour, +minute, +second, +fraction.slice(0, 3).padEnd(3, "0"));
}
