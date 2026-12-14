// Which Cloudflare audit-log entries the change ranking leaves out, and how it names the rest
// (#19). Plain JavaScript, so `npm run record:cloudflare` (scripts/record-cloudflare.mjs) records
// fixtures by the same rules as src/worker/changes/cloudflare.ts ranks them. Types are in
// audit-rules.d.mts.

/**
 * Paths under a Worker script whose entries aren't changes worth a look. Uploads (the script
 * itself and /content), deployments and versions are listed from the Deployments API already.
 * Tails (`wrangler tail`, the dashboard's live logs) change nothing: a session is logged as a
 * create when it starts and a delete when it stops.
 */
export const NOT_A_CHANGE = /\/workers\/scripts\/[^/]+(?:\/(?:content|deployments|versions(?:\/[^/]+)?|tails(?:\/[^/]+)?))?$/;

/** A tail session by its description, for an entry without a uri. */
export const TAIL_SESSION = /^(?:start|stop|delete) worker tail$/i;

/**
 * The settings (tail consumers, Logpush, observability, tags), subdomain and cron schedules that
 * `wrangler deploy` writes right after every deployment. Within DEPLOY_SETTINGS_MS after a
 * deployment of the same Worker the write is part of that deploy; on its own it is a change.
 */
export const SCRIPT_SETTINGS = /\/workers\/scripts\/[^/]+\/(?:script-settings|subdomain|schedules)$/;
export const DEPLOY_SETTINGS_MS = 2 * 60_000;

/** A deploy's settings, subdomain or schedules write by its description, for an entry without a uri (like TAIL_SESSION). */
export const SETTINGS_PATCH = /^(?:patch worker script settings|update worker script (?:subdomain|schedules)(?: \(cron triggers\))?)$/i;

/**
 * The scopes the ranking keeps an unnamed entry for. Cloudflare's own value is plural
 * ("accounts"), so today no unnamed entry is kept; that also keeps out the read-only API calls
 * Cloudflare logs as creates. (Accepting the plural is a follow-up, not part of #19.)
 */
export const ACCOUNT_SCOPES = ["account", "zone"];

/** An entry's uri without its query, fragment or trailing slash. */
export function auditPath(uri) {
  return typeof uri === "string" ? uri.split(/[?#]/, 1)[0].replace(/\/+$/, "") : "";
}

/** An entry's description on one line, or "". */
function described(entry) {
  const description = entry?.action?.description;
  return typeof description === "string" ? description.replace(/\s+/g, " ").trim() : "";
}

/** Whether an audit entry is one of NOT_A_CHANGE's, by its uri, or a tail session by its description. */
export function notAChange(entry) {
  return NOT_A_CHANGE.test(auditPath(entry?.raw?.uri)) || TAIL_SESSION.test(described(entry));
}

/**
 * Whether an audit entry is the settings, subdomain or schedules write of a deploy: SCRIPT_SETTINGS by its uri (or
 * SETTINGS_PATCH by its description when it has none), within DEPLOY_SETTINGS_MS after one of
 * `deployed`, the Worker's deployment times in milliseconds.
 */
export function deploySettings(entry, deployed) {
  const uri = auditPath(entry?.raw?.uri);
  const at = Date.parse(entry?.action?.time ?? "");
  return (uri ? SCRIPT_SETTINGS.test(uri) : SETTINGS_PATCH.test(described(entry))) && Number.isFinite(at) &&
    deployed.some((time) => at >= time && at - time <= DEPLOY_SETTINGS_MS);
}

/**
 * The short ids that name audit entries: the last 7 characters, because an audit id is a UUIDv7,
 * which starts with its timestamp (the first 7 characters are shared for about 17 minutes) and
 * ends in random bits. Ids that end alike get longer endings until they differ, so no two listed
 * entries share a ref.
 */
export function shortIds(ids) {
  return ids.map((id) => {
    let length = 7;
    while (ids.some((other) => other !== id && other.slice(-length) === id.slice(-length))) length++;
    return id.slice(-length);
  });
}
