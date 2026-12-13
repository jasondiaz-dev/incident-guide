/**
 * A request path from Workers Logs with only its plain words kept. Anyone can send a path, and a
 * segment can carry a reset or magic-link token, an id or an encoded email, so the query string
 * and fragment are dropped and every segment that isn't a word (letters, "_" and "-", 1 to 40
 * characters, after percent-decoding) or a short version such as "v2" becomes "[redacted]". Routes
 * like /reset/:token then count as one path. Undefined when the value isn't a path.
 *
 * scripts/check-cloudflare.mjs has a copy for record:cloudflare; queries.test.ts keeps them equal.
 */
export function safePath(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^\/(?!\/)/.test(value)) return undefined;
  return value.split(/[?#]/, 1)[0]!.split("/").map((part) => {
    let word = part;
    try {
      word = decodeURIComponent(part);
    } catch {
      // A malformed escape keeps its "%", so the segment is redacted.
    }
    return /^[a-z_-]{1,40}$/i.test(word) || /^v\d{1,2}$/i.test(word) ? word : part ? "[redacted]" : "";
  }).join("/").slice(0, 120);
}

/**
 * The safe path (safePath) of a request's URL, such as Workers Logs' `$workers.event.request.url`,
 * or of a bare path. The host, any credentials, the query string and the fragment are dropped
 * first. Undefined for anything that isn't an http(s) URL or a path.
 *
 * scripts/check-cloudflare.mjs has a copy for record:cloudflare; queries.test.ts keeps them equal.
 */
export function requestPath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (value.startsWith("/")) return safePath(value);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  return url.protocol === "http:" || url.protocol === "https:" ? safePath(url.pathname) : undefined;
}
