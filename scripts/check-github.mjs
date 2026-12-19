#!/usr/bin/env node
// Checks the read-only GitHub token the Guide reads recent changes with (#17). It reads
// GITHUB_TOKEN and GITHUB_REPOSITORIES the way check:channels reads its settings (process.env,
// filled from .dev.vars or --vars <path>), then, for each mapped repository, reads every endpoint
// the Guide uses and prints what is fine (ok) and what to fix (FIX), with the permission GitHub
// says each one needs (its X-Accepted-GitHub-Permissions header).
//
// It only ever sends GET requests: never a write, not even one meant to fail. GitHub has no API
// that lists a fine-grained token's permissions, so check them on the token's page in GitHub too.
// The token is never printed.
//
// Run:  npm run check:github
//       npm run check:github -- --ask            (asks for the token and the map instead, hidden)
//       npm run check:github -- --vars <path>
// Setup: docs/demo-setup.md, section 8. Exits with 1 if anything needs fixing.
// scripts/setup-channels.mjs reuses the checks below before it uploads the GitHub settings.

import { resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { UUID_PATTERN, buildEnv, createPrompter, fixesSoFar, heading, out, parseArgs } from "./check-channels.mjs";

const GITHUB_API = "https://api.github.com";
// The same API version and User-Agent as the Worker's client (src/worker/changes/github.ts).
const GITHUB_API_VERSION = "2022-11-28";
const USER_AGENT = "incident-guide";
const TIMEOUT_MS = 10_000;
// The fine-grained token's repository permissions the Guide needs, each set to Read-only
// (checked against docs.github.com, "Permissions required for fine-grained personal access
// tokens", on 2026-12-05).
export const GITHUB_READ_PERMISSIONS = "Metadata, Contents, Pull requests and Deployments";
// GitHub's names in X-Accepted-GitHub-Permissions, as the token page names them.
const PERMISSION_NAMES = { metadata: "Metadata", contents: "Contents", pull_requests: "Pull requests", deployments: "Deployments" };
// As in src/worker/changes/config.ts.
const REPO_NAME = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const SERVICE_NAME = /^[a-z0-9][a-z0-9.-]{0,62}$/;
const MAX_REPOS_PER_SERVICE = 2;
const MAX_WINDOW_HOURS = 168;

// What is wrong with the token's shape, or "" when nothing is. Classic tokens (ghp_) can't be
// limited to reading a few repositories, so the Guide refuses them, as it refuses app tokens.
export function githubTokenProblem(token) {
  if (token.startsWith("github_pat_")) return "";
  if (/^gh[pousr]_/.test(token)) {
    return `GITHUB_TOKEN starts with ${token.slice(0, 4)}, so it isn't a fine-grained token: make a fine-grained one (github_pat_...) limited to the services' repositories, read-only`;
  }
  return `GITHUB_TOKEN doesn't start with github_pat_ (it is ${token.length} characters): make a fine-grained token, read-only (docs/demo-setup.md, section 8)`;
}

// GITHUB_REPOSITORIES as the Worker reads it (parseRepositories in src/worker/changes/config.ts):
// "service=owner/repo[:path][,owner/repo[:path]]", entries separated by ";" or new lines. Returns
// the services in order with their repositories, and what the Worker would drop, in words.
export function parseRepositories(text) {
  const services = new Map();
  const problems = [];
  for (const raw of (text ?? "").split(/[;\n]/)) {
    const entry = raw.trim();
    if (!entry) continue;
    const equals = entry.indexOf("=");
    const service = equals > 0 ? entry.slice(0, equals).trim().toLowerCase().replace(/[\s_]+/g, "-") : "";
    if (!SERVICE_NAME.test(service)) {
      problems.push(`"${entry}" isn't service=owner/repo, so the Guide ignores it`);
      continue;
    }
    const scopes = services.get(service) ?? [];
    for (const spec of entry.slice(equals + 1).split(",").map((part) => part.trim()).filter(Boolean)) {
      const colon = spec.indexOf(":");
      const repo = colon < 0 ? spec : spec.slice(0, colon);
      const path = colon < 0 ? "" : spec.slice(colon + 1).trim().replace(/\/+$/, "");
      const pathOk = colon < 0 || (path !== "" && !path.startsWith("/") && !path.split("/").some((part) => part === ".." || part === ""));
      if (!REPO_NAME.test(repo) || !pathOk) {
        problems.push(`"${spec}" for ${service} isn't owner/repo or owner/repo:path/in/repo, so the Guide ignores it`);
      } else if (scopes.some((known) => known.repo.toLowerCase() === repo.toLowerCase())) {
        problems.push(`${repo} is listed twice for ${service}`);
      } else if (scopes.length >= MAX_REPOS_PER_SERVICE) {
        problems.push(`${service} lists more than ${MAX_REPOS_PER_SERVICE} repositories, so the Guide ignores ${spec}`);
      } else {
        scopes.push({ repo, path });
      }
    }
    if (scopes.length > 0) services.set(service, scopes);
  }
  return { services, problems };
}

// The only request this script makes: a GET to api.github.com, with no method parameter and no
// redirect followed. Returns the status, the body (JSON when it reads as JSON) and the headers,
// or the error's message when GitHub couldn't be reached.
async function get(token, repo, path, query = {}) {
  const [owner, name] = repo.split("/");
  const url = new URL(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}${path}`, GITHUB_API);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
  try {
    const response = await fetch(url, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": GITHUB_API_VERSION,
        "user-agent": USER_AGENT,
      },
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await response.text().catch(() => "");
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    return { status: response.status, headers: response.headers, body, text };
  } catch (error) {
    return { error: error.name === "TimeoutError" ? `no answer within ${TIMEOUT_MS / 1000} seconds` : error.message };
  }
}

// "contents=read" as the token page says it: "Contents: Read-only".
function describeNeeds(needs) {
  if (!needs) return "GitHub named no permission";
  return needs
    .split(";")
    .map((set) =>
      set
        .split(",")
        .map((part) => {
          const [permission = "", level = ""] = part.trim().split("=");
          const name = PERMISSION_NAMES[permission] ?? permission;
          return level === "read" ? `${name}: Read-only` : `${name}: ${level}`;
        })
        .join(" and "),
    )
    .join(", or ");
}

// Whether the header allows reading with read access alone. Sets of permissions are separated by
// ";" and any one set is enough; within a set, every permission is needed.
function readOnlyEnough(needs) {
  if (!needs) return true;
  return needs.split(";").some((set) => set.split(",").every((part) => /=read$/.test(part.trim())));
}

// Checks one response. Returns "ok"; "fix"; "missing" when the repository itself can't be read;
// or "stop" when no further request can succeed (the token was refused, or the rate limit was
// reached).
function report(repo, label, shown, result) {
  if (result.error) {
    out("FIX", `${repo}: reading ${label} (GET ${shown}) failed: ${result.error}`);
    return "fix";
  }
  const { status, headers } = result;
  const needs = headers.get("x-accepted-github-permissions") ?? "";
  if (status >= 200 && status < 300) {
    if (!readOnlyEnough(needs)) {
      out("FIX", `${repo}: GitHub says ${label} (GET ${shown}) needs more than read access (${needs}); the Guide only reads`);
      return "fix";
    }
    out("ok", `${repo}: ${label} (GET ${shown}) needs ${describeNeeds(needs)}`);
    return "ok";
  }
  if (status >= 300 && status < 400) {
    out("FIX", `${repo} has moved or been renamed on GitHub (HTTP ${status}): update GITHUB_REPOSITORIES`);
    return "fix";
  }
  if (status === 401) {
    out("FIX", "GitHub didn't accept GITHUB_TOKEN (HTTP 401): it may have expired or been revoked. Make a new one");
    return "stop";
  }
  if (status === 429 || (status === 403 && (headers.get("x-ratelimit-remaining") === "0" || headers.has("retry-after")))) {
    const reset = Number(headers.get("x-ratelimit-reset"));
    const when = Number.isFinite(reset) && reset > 0 ? ` after ${new Date(reset * 1000).toISOString()}` : " in a minute or so";
    out("FIX", `GitHub's rate limit was reached (HTTP ${status}): run this again${when}`);
    return "stop";
  }
  if (status === 403) {
    out("FIX", `${repo}: GitHub refused ${label} (GET ${shown}, HTTP 403): give the token ${describeNeeds(needs)}`);
    return "fix";
  }
  if (status === 404 && shown === "/repos/{repo}") {
    out("FIX", `${repo} isn't readable with this token (HTTP 404): add it to the token's repository access, or check the name`);
    return "missing";
  }
  out("FIX", `${repo}: ${label} (GET ${shown}) answered HTTP ${status}`);
  return "fix";
}

// The lists the Guide reads, one page each, and what it reads next from a list's first item
// (`then`, at the path `next` gives, with `thenQuery`, as the Guide asks; `next` is false when
// there is no first item to read it from).
const LISTS = [
  {
    label: "commits",
    path: "/commits",
    query: { per_page: 1 },
    then: { label: "a commit's files", shown: "/repos/{repo}/commits/{sha}" },
    thenQuery: { per_page: 100 },
    next: (first) => /^[0-9a-f]{7,64}$/i.test(String(first?.sha ?? "")) && `/commits/${first.sha}`,
  },
  {
    label: "closed pull requests",
    path: "/pulls",
    query: { state: "closed", per_page: 1 },
    then: { label: "a pull request's files", shown: "/repos/{repo}/pulls/{number}/files" },
    thenQuery: { per_page: 100 },
    next: (first) => Number.isSafeInteger(first?.number) && `/pulls/${first.number}/files`,
  },
  { label: "releases", path: "/releases", query: { per_page: 1 } },
  {
    label: "deployments",
    path: "/deployments",
    query: { per_page: 1 },
    then: { label: "a deployment's statuses", shown: "/repos/{repo}/deployments/{id}/statuses" },
    thenQuery: { per_page: 10 },
    next: (first) => Number.isSafeInteger(first?.id) && `/deployments/${first.id}/statuses`,
  },
];

// Reads every endpoint the Guide uses for one repository: the repository itself, one page of
// each list, then a commit's and a pull request's files and a deployment's statuses when there is
// one to read. Returns "ok", "fix", or "stop" when no further request can succeed.
async function checkRepository(token, repo) {
  let allOk = true;
  const check = async (label, path, shown, query = {}) => {
    const result = await get(token, repo, path, query);
    const outcome = report(repo, label, shown, result);
    if (outcome !== "ok") allOk = false;
    return { outcome, body: outcome === "ok" ? result.body : null };
  };

  const head = await check("the repository", "", "/repos/{repo}");
  if (head.outcome === "stop") return "stop";
  if (head.outcome === "missing") return "fix";
  if (head.body) {
    console.log(`     ${repo} is ${head.body.private ? "private" : "public"}; its default branch is ${head.body.default_branch ?? "unknown"}`);
  }

  for (const list of LISTS) {
    const listed = await check(list.label, list.path, `/repos/{repo}${list.path}`, list.query);
    if (listed.outcome === "stop") return "stop";
    if (!list.next || listed.outcome !== "ok") continue;
    const path = list.next(Array.isArray(listed.body) ? listed.body[0] : undefined);
    if (!path) {
      out("skip", `${repo}: ${list.then.label} (GET ${list.then.shown}) wasn't tried: there are no ${list.label} to read it from`);
      continue;
    }
    if ((await check(list.then.label, path, list.then.shown, list.thenQuery)).outcome === "stop") return "stop";
  }
  return allOk ? "ok" : "fix";
}

// Checks the token's shape and the repositories map, then reads every endpoint for each mapped
// repository. Returns whether everything could be read. Used by setup:channels too.
export async function checkGitHubAccess(token, repositories) {
  const before = fixesSoFar();
  if (!token) {
    out("FIX", "GITHUB_TOKEN isn't set: a fine-grained, read-only token (docs/demo-setup.md, section 8)");
    return false;
  }
  if (githubTokenProblem(token)) {
    out("FIX", githubTokenProblem(token));
    return false;
  }
  out("ok", "GITHUB_TOKEN is a fine-grained token");

  const { services, problems } = parseRepositories(repositories);
  for (const problem of problems) out("FIX", `GITHUB_REPOSITORIES: ${problem}`);
  if (services.size === 0) {
    out("FIX", "GITHUB_REPOSITORIES maps no service to a repository: write it as checkout=acme/checkout; payments=acme/payments");
    return false;
  }
  const described = [...services].map(([service, scopes]) =>
    `${service} to ${scopes.map(({ repo, path }) => (path ? `${repo} (${path})` : repo)).join(" and ")}`,
  );
  out("ok", `GITHUB_REPOSITORIES maps ${described.join("; ")}`);

  const repos = [...new Map([...services.values()].flat().map(({ repo }) => [repo.toLowerCase(), repo])).values()];
  for (const repo of repos) {
    if ((await checkRepository(token, repo)) === "stop") break;
  }
  return fixesSoFar() === before;
}

function checkWindow(env) {
  const raw = env.CHANGE_WINDOW_HOURS;
  if (!raw) {
    out("ok", "CHANGE_WINDOW_HOURS isn't set: the Guide looks 24 hours back from the start");
    return;
  }
  const hours = Number(raw);
  if (!Number.isFinite(hours) || hours < 1 || hours > MAX_WINDOW_HOURS || !Number.isInteger(hours)) {
    const used = Number.isFinite(hours) ? Math.min(MAX_WINDOW_HOURS, Math.max(1, Math.round(hours))) : 24;
    out("FIX", `CHANGE_WINDOW_HOURS is ${raw}: give whole hours from 1 to ${MAX_WINDOW_HOURS} (the Guide would use ${used})`);
  } else {
    out("ok", `CHANGE_WINDOW_HOURS: the Guide looks ${hours} hour${hours === 1 ? "" : "s"} back from the start`);
  }
}

function checkWorkspace(env) {
  if (!env.CHANNELS_WORKSPACE) {
    out("FIX", "CHANNELS_WORKSPACE isn't set, so no incident reads real GitHub: every workspace gets the simulated history");
  } else if (!UUID_PATTERN.test(env.CHANNELS_WORKSPACE)) {
    out("FIX", `CHANNELS_WORKSPACE is ${env.CHANNELS_WORKSPACE.length} characters, but the app's workspace ids are 36-character UUIDs`);
  } else {
    out("ok", "CHANNELS_WORKSPACE is set: only its incidents read these repositories; other workspaces get the simulated history");
  }
}

// --ask: asks for the token and the map when they aren't set, hidden, and keeps them in memory.
async function askForGitHub(env) {
  if (!process.stdin.isTTY) {
    out("FIX", "--ask needs a terminal to type into");
    return;
  }
  console.log("Paste each value, then press Enter (Enter alone skips it). They don't show as you paste them.");
  const prompter = createPrompter();
  for (const name of ["CHANNELS_WORKSPACE", "GITHUB_TOKEN", "GITHUB_REPOSITORIES"]) {
    if (env[name]) continue;
    const value = await prompter.ask(name, true);
    if (value) env[name] = value;
  }
  prompter.close();
}

async function main() {
  const { varsPath, varsNamed, ask } = parseArgs(process.argv.slice(2));
  // As in check:channels: with --ask, .dev.vars is read only when it is named with --vars.
  const env = buildEnv(ask && !varsNamed ? "" : varsPath, varsNamed);
  if (ask) await askForGitHub(env);

  heading("GitHub");
  checkWorkspace(env);
  checkWindow(env);
  await checkGitHubAccess(env.GITHUB_TOKEN, env.GITHUB_REPOSITORIES);

  heading("Token permissions");
  out(
    "skip",
    `GitHub has no API that lists a fine-grained token's permissions, and this check never tries a write. On the token's page in GitHub (Settings > Developer settings > Fine-grained tokens), check that ${GITHUB_READ_PERMISSIONS} are Read-only and nothing else is granted.`,
  );
  process.exitCode = fixesSoFar() > 0 ? 1 : 0;
}

// Run only when started as a script, not when setup-channels.mjs imports the checks.
const startedAs = process.argv[1] ? resolvePath(process.argv[1]) : "";
if (startedAs.toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) main();
