// Which Cloudflare audit-log entries the change ranking leaves out, and how it names the rest
// (#19, #68). Plain JavaScript, so `npm run record:cloudflare` (scripts/record-cloudflare.mjs) records
// fixtures by the same rules as src/worker/changes/cloudflare.ts ranks them. Types are in
// audit-rules.d.mts.

/**
 * Paths under a Worker script whose entries aren't changes worth a look. Uploads (the script
 * itself, /content and the static-assets upload session), deployments and versions are listed
 * from the Deployments API already. Tails (`wrangler tail`, the dashboard's live logs) change
 * nothing: a session is logged as a create when it starts and a delete when it stops.
 */
export const NOT_A_CHANGE = /\/workers\/scripts\/[^/]+(?:\/(?:content|assets-upload-session|deployments|versions(?:\/[^/]+)?|tails(?:\/[^/]+)?))?$/;

/**
 * A tail session by its description, for an entry without a uri: "Start Worker Tail", "Stop Worker
 * Tail", or the "Finished tailing logs for script <name>" update Cloudflare logs, without a uri, when
 * one ends.
 */
export const TAIL_SESSION = /^(?:(?:start|stop|delete) worker tail|finished tailing logs for script [a-z0-9][a-z0-9_-]*)$/i;

/**
 * Account calls that change nothing (#68), though Cloudflare logs each as a create scoped
 * "accounts": the read-only POSTs of Analytics Engine SQL and of the Workers Logs query, keys and
 * values reads (the Guide's own reads among them: about 150 in an incident hour), and saved Workers
 * Logs queries, which are views.
 */
export const READ_ONLY = /\/(?:analytics_engine\/sql|workers\/observability\/(?:telemetry\/(?:query|keys|values)|queries(?:\/[^/]+)?))$/;

/**
 * Account writes `wrangler deploy` sends as part of a deploy, whose uri names no Worker: the
 * static-asset upload and each Workflow the Worker hosts ("Create/modify Workflow", sent on every
 * deploy). This Worker's deployment is listed from the Deployments API, and another Worker's
 * isn't this one's change. A Workflow modified by hand, which is rare, is left out with them;
 * deleting a Workflow is a change.
 */
export const DEPLOY_PART = /\/(?:workers\/assets\/upload|workflows\/[^/]+)$/;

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
 * The scopes the ranking keeps an entry that names no Worker for. Cloudflare's own values are
 * plural ("accounts", "zones"); an entry without a scope is kept too. Other scopes ("user": sign-ins,
 * user tokens) are left out.
 */
export const ACCOUNT_SCOPES = ["account", "accounts", "zone", "zones"];

/** A Worker name as Cloudflare allows it. */
export const WORKER_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;

/** A Worker named by a script or service path. */
const WORKER_URI = /\/workers\/(?:scripts|services)\/([^/]+)/;

/** An entry's uri without its query, fragment or trailing slash. */
export function auditPath(uri) {
  return typeof uri === "string" ? uri.split(/[?#]/, 1)[0].replace(/\/+$/, "") : "";
}

/** An entry's description on one line, or "". */
function described(entry) {
  const description = entry?.action?.description;
  return typeof description === "string" ? description.replace(/\s+/g, " ").trim() : "";
}

/** A resource field on one line, lower case, or "". */
function field(value) {
  return typeof value === "string" ? value.replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim().toLowerCase() : "";
}

/**
 * The Worker an audit entry names, or undefined: from a script or service path in its uri, or else
 * the id of a Worker script, service or settings resource (a tail's end is logged that way, without
 * a uri). The ranking and the recorder both name entries by it.
 */
export function auditWorker(entry) {
  const fromPath = WORKER_URI.exec(auditPath(entry?.raw?.uri))?.[1];
  if (fromPath) {
    try {
      return decodeURIComponent(fromPath);
    } catch {
      return fromPath;
    }
  }
  const type = field(entry?.resource?.type);
  const product = field(entry?.resource?.product);
  const id = entry?.resource?.id;
  if (typeof id === "string" && WORKER_NAME.test(id) &&
      (/^workers?(?:[_ -](?:script|service|settings|secrets?))?$/.test(type) ||
        (/^workers?$/.test(product) && /^(?:script|service|settings)$/.test(type)))) return id;
  return undefined;
}

/**
 * Whether an audit entry is an account call that changes nothing on its own, by its uri: one of
 * READ_ONLY's, or one of DEPLOY_PART's that isn't a delete. The recorder drops these, since it keeps
 * no uri for an entry that names no Worker.
 */
export function accountNotAChange(entry) {
  const uri = auditPath(entry?.raw?.uri);
  return READ_ONLY.test(uri) || (DEPLOY_PART.test(uri) && entry?.action?.type !== "delete");
}

/**
 * Whether an audit entry isn't a change worth a look: one of NOT_A_CHANGE's by its uri, an account
 * call that changes nothing (accountNotAChange), or a tail session by its description.
 */
export function notAChange(entry) {
  return NOT_A_CHANGE.test(auditPath(entry?.raw?.uri)) || accountNotAChange(entry) || TAIL_SESSION.test(described(entry));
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
