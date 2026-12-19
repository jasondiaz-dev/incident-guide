#!/usr/bin/env node
// Sets the deployed Worker's Slack, Jira, GitHub and Cloudflare secrets, checking each value as it
// is pasted. It asks for each value in the terminal (secrets don't show on screen), checks it
// against each service straight away, and asks again if it is wrong. It also makes the
// Jira webhook's secret and reads the Jira account id from the sign-in. GitHub is only read, with
// GET requests (scripts/check-github.mjs). At the end it uploads them all in one go with
// `wrangler secret bulk`, piped in: nothing is written to disk.
//
// Run:  npm run setup:channels -- --url https://<app>
// What each value is and where it comes from: docs/demo-setup.md.

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { resolve as resolvePath } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  UUID_PATTERN,
  checkJiraAccount,
  checkJiraPriorities,
  checkJiraStatuses,
  checkSlackToken,
  createPrompter,
  heading,
  jiraAuth,
  jiraBaseProblem,
  jiraKeyProblem,
  out,
  reportWebhook,
  slackTokenProblem,
  webhookStatus,
} from "./check-channels.mjs";
import { GITHUB_READ_PERMISSIONS, checkGitHubAccess, githubTokenProblem } from "./check-github.mjs";
import { SETTINGS as CLOUDFLARE_SETTINGS, checkCloudflareAccess } from "./check-cloudflare.mjs";

const PROJECT_ROOT = fileURLToPath(new URL("..", import.meta.url));
const WRANGLER = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
// Slack's signing secret is 32 hex characters (so is the Client Secret, the easy one to mix up).
const SIGNING_SECRET_PATTERN = /^[0-9a-f]{32}$/;

function parseArgs(argv) {
  const at = argv.indexOf("--url");
  return { url: at !== -1 && argv[at + 1] ? argv[at + 1].replace(/\/+$/, "") : "" };
}

function hint(text) {
  console.log(`     ${text}`);
}

// Wraps a function that returns what is wrong with a value ("" when nothing is) as a check that
// reports the problem and says whether the value is right.
function shape(problemOf) {
  return (value) => {
    const problem = problemOf(value);
    if (problem) out("FIX", problem);
    return !problem;
  };
}

// Asks until the value passes its check, or Enter skips it. Returns the value, or "" if skipped.
async function askUntilRight(prompter, name, secret, isRight) {
  for (;;) {
    const value = await prompter.ask(name, secret);
    if (!value) return "";
    if (await isRight(value)) return value;
    hint("Paste it again, or press Enter to skip it.");
  }
}

function copyToClipboard(text) {
  const [command, ...args] =
    process.platform === "win32"
      ? ["clip"]
      : process.platform === "darwin"
        ? ["pbcopy"]
        : ["xclip", "-selection", "clipboard"];
  return new Promise((done) => {
    const child = spawn(command, args, { stdio: ["pipe", "ignore", "ignore"] });
    child.on("error", () => done(false));
    child.on("exit", (code) => done(code === 0));
    child.stdin.on("error", () => {});
    child.stdin.end(text);
  });
}

// The webhook secret: one the Jira webhook already has, or a new one put on the clipboard for
// Jira's form. Either way it says what the webhook needs, and waits for it to be saved.
async function askWebhookSecret(prompter, url, key) {
  hint("The Jira webhook's secret: press Enter to make a new one, or paste the one a webhook already has.");
  const pasted = await prompter.ask("JIRA_WEBHOOK_SECRET", true, "a new one");
  const secret = pasted || randomBytes(32).toString("hex");
  let secretLine = "the one you pasted";
  if (!pasted) {
    secretLine = (await copyToClipboard(secret))
      ? "paste it into this field in Jira from your clipboard, where a new one was just copied (not here)"
      : `${secret}  (it couldn't be copied to your clipboard, so it is shown once here)`;
  }
  console.log("");
  hint("In Jira, as an admin: Settings > System > WebHooks. Create the webhook, or edit the one there:");
  hint(`  URL:          ${url}/webhooks/jira`);
  hint(`  Secret:       ${secretLine}`);
  hint(`  Issues (JQL): project = ${key}`);
  hint("  Events:       Issue updated, and Comment created");
  await prompter.waitForEnter("Press Enter once the webhook is saved");
  return secret;
}

// Jira's values are checked together: the address, email and API token by signing in, which also
// gives the account id; then the project key against the site. Returns the values that passed.
async function askJira(prompter, url) {
  hint("Your Jira site's address, as in https://<site>.atlassian.net (Enter skips Jira)");
  for (;;) {
    const base = await askUntilRight(prompter, "JIRA_BASE_URL", false, shape(jiraBaseProblem));
    if (!base) return {};
    const email = await prompter.ask("JIRA_EMAIL");
    hint("An API token for that account, from https://id.atlassian.com/manage-profile/security/api-tokens");
    hint("(Create API token, not the one with scopes). Atlassian shows a token only once.");
    const token = await prompter.ask("JIRA_API_TOKEN", true);
    if (!email || !token) {
      out("skip", "Jira needs the address, email and API token together: skipping Jira");
      return {};
    }

    const site = base.replace(/\/+$/, "");
    const auth = jiraAuth(email, token);
    const me = await checkJiraAccount(site, auth);
    if (!me) {
      hint("Enter the address, email and token again, or press Enter to skip Jira.");
      continue;
    }
    out("ok", `JIRA_ACCOUNT_ID will be ${me.accountId}, the account the Guide signs in as`);
    const values = { JIRA_BASE_URL: site, JIRA_EMAIL: email, JIRA_API_TOKEN: token, JIRA_ACCOUNT_ID: me.accountId };

    hint("The project's key, as in INC");
    const key = await askUntilRight(prompter, "JIRA_PROJECT_KEY", false, async (value) => {
      if (jiraKeyProblem(value)) {
        out("FIX", jiraKeyProblem(value));
        return false;
      }
      return checkJiraStatuses(value, site, auth);
    });
    await checkJiraPriorities(site, auth);
    if (!key) {
      out("skip", "No project key, so no webhook either (its JQL names the project)");
      return values;
    }
    values.JIRA_PROJECT_KEY = key;
    values.JIRA_WEBHOOK_SECRET = await askWebhookSecret(prompter, url, key);
    return values;
  }
}

// GitHub (#17): a fine-grained, read-only token and the services' repositories, checked together
// by reading every endpoint the Guide uses for each repository (GET only). A classic token is
// refused. Returns the values that passed, or none.
async function askGitHub(prompter) {
  hint("A fine-grained token (github_pat_...) limited to the services' repositories, with");
  hint(`${GITHUB_READ_PERMISSIONS} set to Read-only and nothing else (docs/demo-setup.md, section 8).`);
  hint("Enter skips GitHub, and incidents keep the simulated change history.");
  for (;;) {
    const token = await askUntilRight(prompter, "GITHUB_TOKEN", true, shape(githubTokenProblem));
    if (!token) return {};
    hint("Which repositories each service lives in, as in checkout=acme/checkout; payments=acme/payments");
    const repositories = await prompter.ask("GITHUB_REPOSITORIES", true);
    if (!repositories) {
      out("skip", "GitHub needs the token and the repositories together: skipping GitHub");
      return {};
    }
    if (await checkGitHubAccess(token, repositories)) return { GITHUB_TOKEN: token, GITHUB_REPOSITORIES: repositories };
    hint("Fix the token's access in GitHub or the repositories, then enter both again, or press Enter to skip GitHub.");
  }
}

async function askCloudflare(prompter) {
  hint("Use a separate account token scoped to the demo account. See docs/demo-setup.md, section 9.");
  hint("Enter skips Cloudflare. Enter the three settings together to enable it.");
  for (;;) {
    const values = {};
    for (const name of CLOUDFLARE_SETTINGS) {
      if (name === "CLOUDFLARE_WORKERS") hint("Map services as in checkout=acme-checkout; payments=acme-payments.");
      const value = await prompter.ask(name, true);
      if (!value) return {};
      values[name] = value;
    }
    const { lines } = await checkCloudflareAccess({ ...values, CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN });
    for (const { ok, text, optional } of lines) out(ok ? "ok" : optional ? "skip" : "FIX", text);
    if (lines.every(({ ok, optional }) => ok || optional)) return values;
    hint("Fix the required Cloudflare settings and try again, or press Enter to skip Cloudflare.");
  }
}

// Removes // and /* */ comments from JSONC text, leaving anything inside a string alone.
export function stripJsonComments(text) {
  let result = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      result += text.slice(i, j + 1);
      i = j;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      result += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 1;
    } else result += c;
  }
  return result;
}

// The Worker's name, from the text of wrangler.jsonc ("" if it has none).
export function workerNameFrom(text) {
  try {
    const name = JSON.parse(stripJsonComments(text).replace(/,(\s*[}\]])/g, "$1")).name;
    return typeof name === "string" ? name : "";
  } catch {
    return "";
  }
}

// Says what is wrong when a workers.dev address (<label>.<subdomain>.workers.dev) names a Worker
// other than the checkout's. Other hosts (a custom domain, a tunnel) can't be checked: "".
export function urlWorkerProblem(url, worker) {
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
  const parts = host.replace(/\.$/, "").split(".");
  if (parts.length !== 4 || parts.slice(2).join(".") !== "workers.dev" || parts[0] === worker.toLowerCase()) return "";
  return "This checkout's wrangler.jsonc names the Worker " + worker + ", but " + url + " is the Worker " + parts[0] + ". If this checkout is out of date, use one of the latest main; otherwise give the URL of " + worker + ".";
}

// What is wrong with the address itself ("" when it is an http or https URL).
export function urlProblem(url) {
  try {
    const { protocol } = new URL(url);
    return protocol === "http:" || protocol === "https:" ? "" : `${url} isn't an http or https address`;
  } catch {
    return `${url} isn't a valid address`;
  }
}

// The arguments for `wrangler secret bulk`, aimed at one Worker by name.
export function bulkArgs(worker) {
  return ["secret", "bulk", "--name", worker];
}

// Uploads the secrets in one request (one new version of the named Worker), piping them to Wrangler.
export function uploadSecrets(secrets, worker, wrangler = WRANGLER) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [wrangler, ...bulkArgs(worker)], {
      cwd: PROJECT_ROOT,
      stdio: ["pipe", "inherit", "inherit"],
    });
    child.on("error", () => done(false));
    child.on("exit", (code) => done(code === 0));
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(secrets));
  });
}

async function main() {
  const { url } = parseArgs(process.argv.slice(2));
  if (!process.stdin.isTTY) {
    out("FIX", "setup:channels needs a terminal to type into");
    process.exitCode = 1;
    return;
  }
  if (!url) {
    out("FIX", "Give the deployed app's address: npm run setup:channels -- --url https://<app>");
    process.exitCode = 1;
    return;
  }

  const badUrl = urlProblem(url);
  if (badUrl) {
    out("FIX", badUrl);
    process.exitCode = 1;
    return;
  }

  let worker = "";
  try {
    worker = workerNameFrom(readFileSync(resolvePath(PROJECT_ROOT, "wrangler.jsonc"), "utf8"));
  } catch {}
  if (!worker) {
    out("FIX", "Couldn't read the Worker's name from wrangler.jsonc");
    process.exitCode = 1;
    return;
  }
  const mismatch = urlWorkerProblem(url, worker);
  if (mismatch) {
    out("FIX", mismatch);
    process.exitCode = 1;
    return;
  }

  console.log(`Sets the Slack, Jira, GitHub and Cloudflare secrets of the Worker ${worker}, which ${url} serves.`);
  console.log("Paste each value when it is asked for. Each is checked straight away, secrets don't show as you");
  console.log("paste them, and nothing is written to disk. Enter alone skips a setting, which leaves the Worker's");
  console.log("value as it is. Nothing is uploaded until you say yes at the end.");

  const prompter = createPrompter();
  const values = {};

  heading("Workspace");
  hint(`In the browser console of ${url} (F12 > Console), run:`);
  hint('copy(localStorage.getItem("incident-guide.workspace"))');
  values.CHANNELS_WORKSPACE = await askUntilRight(
    prompter,
    "CHANNELS_WORKSPACE",
    true,
    shape((value) =>
      UUID_PATTERN.test(value) ? "" : `That is ${value.length} characters, but workspace ids are 36-character UUIDs`,
    ),
  );

  heading("Slack");
  hint("Slack app > Basic Information > App Credentials > Signing Secret");
  values.SLACK_SIGNING_SECRET = await askUntilRight(
    prompter,
    "SLACK_SIGNING_SECRET",
    true,
    shape((value) =>
      SIGNING_SECRET_PATTERN.test(value)
        ? ""
        : `That is ${value.length} characters, but a signing secret is 32 characters of 0-9 and a-f`,
    ),
  );
  hint("Slack app > OAuth & Permissions > Bot User OAuth Token (it starts with xoxb-)");
  values.SLACK_BOT_TOKEN = await askUntilRight(prompter, "SLACK_BOT_TOKEN", true, async (value) => {
    if (slackTokenProblem(value)) {
      out("FIX", slackTokenProblem(value));
      return false;
    }
    return checkSlackToken(value);
  });
  hint("Optional: comma-separated email addresses of existing Slack workspace members to invite to new incident channels.");
  values.SLACK_RESPONDER_EMAILS = await prompter.ask("SLACK_RESPONDER_EMAILS", true);

  heading("Jira");
  Object.assign(values, await askJira(prompter, url));

  heading("GitHub");
  Object.assign(values, await askGitHub(prompter));

  heading("Cloudflare");
  Object.assign(values, await askCloudflare(prompter));

  heading("Upload");
  const names = Object.keys(values).filter((name) => values[name]);
  if (names.length === 0) {
    prompter.close();
    out("skip", "Nothing to upload");
    return;
  }
  console.log(`These go to the Worker ${worker} as secrets: ${names.join(", ")}`);
  const answer = await prompter.ask("Upload them now? (y/N)");
  prompter.close();
  if (!/^y(es)?$/i.test(answer)) {
    out("skip", "Nothing uploaded");
    return;
  }
  const secrets = Object.fromEntries(names.map((name) => [name, values[name]]));
  if (!(await uploadSecrets(secrets, worker))) {
    out("FIX", "Wrangler couldn't upload the secrets: its message is above");
    process.exitCode = 1;
    return;
  }

  // A new version of the Worker takes a few seconds to reach every location.
  heading("Webhooks");
  let failed = false;
  for (const [name, prefix] of [
    ["slack", "SLACK_"],
    ["jira", "JIRA_"],
  ]) {
    let status = await webhookStatus(url, name);
    const changed = names.some((setting) => setting.startsWith(prefix));
    for (let tries = 0; changed && status !== 401 && tries < 10; tries++) {
      await sleep(3000);
      status = await webhookStatus(url, name);
    }
    reportWebhook(url, name, status);
    if (status !== 401) failed = true;
  }
  if (values.SLACK_SIGNING_SECRET) {
    hint("Slack checks the signing secret itself. On the Slack app's Event Subscriptions page, set the");
    hint(`Request URL to ${url}/webhooks/slack and save once it says Verified.`);
  }
  process.exitCode = failed ? 1 : 0;
}

// Run only when started as a script, so a test can import uploadSecrets.
const startedAs = process.argv[1] ? resolvePath(process.argv[1]) : "";
if (startedAs.toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) main();
