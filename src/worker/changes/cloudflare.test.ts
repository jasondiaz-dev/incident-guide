import { describe, expect, it } from "vitest";
import type { SuspectedChange } from "../../shared/incident";
import { findSuspect } from "../../shared/suspects";
import { simulatedCloudflare } from "../signals/simulated";
import { CloudflareError } from "../signals/types";
import type {
  ApiEnvelope,
  AuditEntry,
  CloudflareClient,
  CloudflareQuery,
  Deployment,
  ResultInfo,
  WorkerVersion,
} from "../signals/types";
import { SCRIPT_SETTINGS, deploySettings } from "./audit-rules.mjs";
import { auditCandidates, cloudflareChanges, deploymentCandidates, isRollback } from "./cloudflare";
import { commitUrlOf, suggestedFixOf } from "./confidence";
import { linkWorkerDeploys } from "./score";
import type { ChangeCandidate } from "./types";

const worker = "acme-checkout";
const script = `/workers/scripts/${worker}`;
const since = Date.parse("2026-12-06T14:00:00.000Z");
const iso = (minute: number) => new Date(since + minute * 60_000).toISOString();
const links = {
  deployments: "https://dash.cloudflare.com/workers/services/view/acme-checkout/production/deployments",
  auditLog: "https://dash.cloudflare.com/?to=/:account/audit-log",
  workers: "", metrics: "", logs: "",
};
const context = { worker, links, simulated: false };
const good = "41a00000-0000-4000-8000-000000000041";
const bad = "7f3a9c10-0000-4000-8000-000000000042";
const third = "43a00000-0000-4000-8000-000000000043";

function version(id: string, number: number): WorkerVersion {
  return { id, number, metadata: { created_on: iso(0), source: "workersci" } };
}

function deploy(id: string, minute: number, target: string, percent = 100): Deployment {
  return { id, created_on: iso(minute), source: "wrangler", strategy: "percentage", versions: [{ version_id: target, percentage: percent }] };
}

function audit(id: string, overrides: Partial<AuditEntry> = {}): AuditEntry {
  return {
    id,
    action: { type: "update", result: "success", time: iso(5) },
    resource: { type: "dns_record", scope: "zone" },
    ...overrides,
  };
}

function envelope<T>(result: T, result_info?: ResultInfo): ApiEnvelope<T> {
  return { success: true, errors: [], messages: [], result, result_info };
}

function fakeClient(read: (path: string, query: CloudflareQuery) => unknown, simulated = false) {
  const requests: { path: string; query: CloudflareQuery }[] = [];
  const client: CloudflareClient = {
    accountId: "",
    simulated,
    get calls() { return requests.length; },
    async get<T>(path: string, query: CloudflareQuery = {}) {
      requests.push({ path, query });
      return read(path, query) as T;
    },
    async graphql() { throw new Error("Unexpected GraphQL request"); },
    async telemetry() { throw new Error("Unexpected telemetry request"); },
  };
  return { client, requests };
}

describe("Cloudflare deployment candidates", () => {
  it("uses version details for the message and SHA, with windowed read-only calls", async () => {
    const { client, requests } = fakeClient((path) => {
      if (path === `${script}/deployments`) return envelope({ deployments: [deploy("outside", 20, third), deploy("bad-deploy", 3, bad)] });
      if (path === `${script}/versions`) return envelope({ items: [version(bad, 42)] });
      if (path === `${script}/versions/${bad}`) return envelope({
        ...version(bad, 42),
        annotations: { "workers/tag": "release_9c4e7b2", "workers/message": "checkout timeout" },
      });
      if (path === "/logs/audit") return envelope([]);
      throw new Error(`Unexpected GET ${path}`);
    }, true);
    const source = cloudflareChanges(client, { worker, service: "checkout" }, links);
    const result = await source.list(worker, since, Date.parse(iso(10)));
    expect(result).toEqual({ partial: false, candidates: [{
      repo: worker,
      kind: "deploy",
      ref: "deploy 7f3a9c1",
      title: "Deployed version 42 of acme-checkout: checkout timeout",
      description: "workersci",
      url: `${links.deployments}#bad-deploy`,
      at: iso(3),
      deployedAt: iso(3),
      workerVersion: bad,
      versionNumber: 42,
      sha: "9c4e7b2",
      origin: "cloudflare",
      simulated: true,
      files: null,
    }] });
    expect(await source.files(worker, result.candidates[0]!)).toBeNull();
    expect(requests).toHaveLength(5);
    expect(requests).toContainEqual({
      path: `${script}/deployments`, query: { since: iso(0), until: iso(10), per_page: 100 },
    });
    expect(requests).toContainEqual({
      path: `${script}/deployments`, query: { until: new Date(since - 1).toISOString(), per_page: 100 },
    });
    // Cloudflare leaves out "view" entries, so reads don't fill the pages.
    expect(requests).toContainEqual({
      path: "/logs/audit", query: { since: iso(0), before: iso(10), limit: 500, direction: "desc", "action_type.not": "view" },
    });
  });

  it("reads the audit log again without the view filter when Cloudflare refuses it", async () => {
    const { client, requests } = fakeClient((path, query) => {
      if (path === `${script}/deployments`) return envelope({ deployments: [] });
      if (path === `${script}/versions`) return envelope({ items: [] });
      if (path === "/logs/audit" && query["action_type.not"]) throw new CloudflareError("http", "Cloudflare returned HTTP 400.", { status: 400 });
      if (path === "/logs/audit") return envelope([audit("kept"), audit("viewed", { action: { type: "view", result: "success", time: iso(5) } })]);
      throw new Error(`Unexpected GET ${path}`);
    });
    const result = await cloudflareChanges(client, { worker, service: "checkout" }, links).list(worker, since, Date.parse(iso(10)));
    // The views are still dropped, in code.
    expect(result.candidates.map(({ ref }) => ref)).toEqual(["config kept"]);
    expect(result.partial).toBe(false);
    expect(requests.filter(({ path }) => path === "/logs/audit").map(({ query }) => query["action_type.not"])).toEqual(["view", undefined]);
  });

  it("gives a rollback a ref of its own, so it and the deployment it put back can each be named", () => {
    const candidates = deploymentCandidates(
      [deploy("stable", 1, good), deploy("bad-deploy", 2, bad), deploy("rollback", 3, good)],
      [version(good, 41), version(bad, 42)],
      context,
    );
    expect(candidates.map(({ ref, title }) => [ref, title])).toEqual([
      ["deploy 41a0000", "Deployed version 41 of acme-checkout"],
      ["deploy 7f3a9c1", "Deployed version 42 of acme-checkout"],
      ["rollback 41a0000", "Rolled back acme-checkout to version 41"],
    ]);
    // As mark_suspect names them from chat: each ref, and the Worker-qualified one, finds one change.
    const listed = candidates.map((change): SuspectedChange => ({
      source: "cloudflare", where: change.repo, kind: change.kind, ref: change.ref, title: change.title,
      url: change.url, at: change.at, score: 0.5, reason: "", status: "suspected",
    }));
    for (const change of listed) {
      expect(findSuspect(listed, change.ref)).toMatchObject({ ok: true, change: { url: change.url } });
      expect(findSuspect(listed, `${worker} ${change.ref}`)).toMatchObject({ ok: true, change: { url: change.url } });
    }
  });

  it("chooses the new version in a 10% split and identifies the following rollback", () => {
    const prior = deploy("stable", 1, good);
    const gradual = deploy("gradual", 2, bad, 10);
    gradual.versions.unshift({ version_id: good, percentage: 90 });
    const rollback = deploy("rollback", 3, good);
    const versions = [version(good, 41), version(bad, 42)];
    const [first, second, third] = deploymentCandidates([rollback, prior, gradual], versions, context);
    expect(first?.versionNumber).toBe(41);
    expect(second).toMatchObject({
      workerVersion: bad,
      versionNumber: 42,
      title: "Deployed version 42 of acme-checkout to 10% of traffic",
    });
    expect(third).toMatchObject({ workerVersion: good, title: "Rolled back acme-checkout to version 41" });
    expect(isRollback(prior, gradual, versions)).toBe(false);
    expect(isRollback(gradual, rollback, versions)).toBe(true);
    expect(isRollback(gradual, rollback, [])).toBe(false);
  });

  it("names the version live before a deployment, for a rollback (#63)", () => {
    const tagged = { ...version(good, 41), annotations: { "workers/tag": "5322486" } };
    const [first, second] = deploymentCandidates([deploy("stable", 1, good), deploy("bad-deploy", 2, bad)], [tagged, version(bad, 42)], context);
    expect(first).not.toHaveProperty("rollbackTo");
    expect(second?.rollbackTo).toEqual({ worker, versionId: good, sha: "5322486" });
    // Once a later deployment rolled it back, there is nothing left to roll back.
    const [, rolledBack, back] = deploymentCandidates([deploy("stable", 1, good), deploy("bad-deploy", 2, bad), deploy("rollback", 3, good)], [tagged, version(bad, 42)], context);
    expect(rolledBack).not.toHaveProperty("rollbackTo");
    expect(back).toMatchObject({ ref: "rollback 41a0000" }); // Review Focus 5
    expect(back).not.toHaveProperty("rollbackTo");
    expect(deploymentCandidates([deploy("stable", 1, good), deploy("again", 2, good)], [version(good, 41)], context)[1]).not.toHaveProperty("rollbackTo");
    const gradual = deploy("gradual", 2, bad, 10);
    gradual.versions.unshift({ version_id: good, percentage: 90 });
    const versions = [version(good, 41), version(bad, 42), version(third, 43)];
    // A gradual deployment still the newest, or promoted to all traffic, can be rolled back; one a later version replaced can't.
    expect(deploymentCandidates([deploy("stable", 1, good), gradual], versions, context)[1]?.rollbackTo).toEqual({ worker, versionId: good });
    const [, promoted, all] = deploymentCandidates([deploy("stable", 1, good), gradual, deploy("promote", 3, bad)], versions, context);
    expect(promoted?.rollbackTo).toEqual({ worker, versionId: good });
    expect(all).not.toHaveProperty("rollbackTo");
    const [, replaced, after] = deploymentCandidates([deploy("stable", 1, good), gradual, deploy("third", 3, third)], versions, context);
    expect(replaced).not.toHaveProperty("rollbackTo");
    expect(after).not.toHaveProperty("rollbackTo");
    // A rollout stepped up to 50% still runs the version, so its 10% step can still be rolled back.
    const half = deploy("half", 3, bad, 50);
    half.versions.unshift({ version_id: good, percentage: 50 });
    const [, stepped] = deploymentCandidates([deploy("stable", 1, good), gradual, half], versions, context);
    expect(stepped?.rollbackTo).toEqual({ worker, versionId: good });
  });

  it("trusts a tag's SHA whatever its digits, and takes none from a run of digits in a message (#63)", () => {
    const lead = (annotations: Record<string, string>) => {
      const [candidate] = deploymentCandidates([deploy("one", 1, bad)], [{ ...version(bad, 42), annotations }], context);
      const commitUrl = commitUrlOf(candidate!, ["acme/checkout"]);
      return { sha: candidate?.sha, commitUrl, fix: suggestedFixOf(candidate!, { scope: { repo: "acme/checkout", shared: false }, commitUrl }) };
    };
    expect(lead({ "workers/tag": "1234567" })).toEqual({
      sha: "1234567", commitUrl: "https://github.com/acme/checkout/commit/1234567", fix: "Revert commit 1234567",
    });
    expect(lead({ "workers/message": "Release 20261213" })).toEqual({ sha: undefined, commitUrl: undefined, fix: undefined });
    // A message's real SHA after a run of digits is still found.
    expect(lead({ "workers/message": "Release 20261213 (ff79b37)" })).toMatchObject({ sha: "ff79b37", fix: "Revert commit ff79b37" });
  });

  it("suggests only the revert once a later deployment rolled the bad one back or replaced it (#63)", async () => {
    const tagged = (id: string, number: number, sha: string, minute: number): WorkerVersion => ({
      ...version(id, number),
      metadata: { created_on: iso(minute), source: "wrangler" },
      annotations: { "workers/tag": sha, "workers/message": `version ${number}` },
    });
    const versions = [tagged(good, 41, "5322486", -90), tagged(bad, 42, "ff79b37", 2), tagged(third, 43, "a1b2c3d", 7)];
    const pr: ChangeCandidate = {
      repo: "acme/checkout", kind: "pr", ref: "PR #48", prNumber: 48, sha: "ff79b37", title: "Lower the timeout", description: "",
      url: "https://github.com/acme/checkout/pull/48", at: iso(1), files: null,
    };
    const scope = { repo: "acme/checkout", shared: false };
    const read = async (later: Deployment[]) => {
      const all = [deploy("stable", -60, good), deploy("bad-deploy", 3, bad), ...later];
      const { client } = fakeClient((path, query) => {
        if (path === `${script}/deployments`) {
          return envelope({ deployments: all.filter(({ created_on }) =>
            (query.since === undefined || created_on >= String(query.since)) && created_on <= String(query.until)) });
        }
        if (path === `${script}/versions`) return envelope({ items: versions });
        if (path === "/logs/audit") return envelope([]);
        throw new Error(`Unexpected GET ${path}`);
      });
      const { candidates } = await cloudflareChanges(client, { worker, service: "checkout" }, links).list(worker, since, Date.parse(iso(15)));
      const lead = candidates.find(({ ref }) => ref === "deploy 7f3a9c1")!;
      const commitUrl = commitUrlOf(lead, ["acme/checkout"]);
      // The same deployment folded into its PR.
      const folded = linkWorkerDeploys([pr], candidates).find(({ ref }) => ref === "PR #48")!;
      return {
        candidates,
        lead,
        commitUrl,
        fix: suggestedFixOf(lead, { scope, commitUrl }),
        foldedFix: suggestedFixOf(folded, { scope, commitUrl: commitUrlOf(folded, ["acme/checkout"]) }),
      };
    };
    const back = "Roll back acme-checkout to version 41a0000 (5322486), the one live before this deploy";

    const live = await read([]);
    expect(live.lead.rollbackTo).toEqual({ worker, versionId: good, sha: "5322486" });
    expect(live).toMatchObject({ fix: `${back}; then revert commit ff79b37`, foldedFix: `${back}; then revert PR #48` });

    for (const later of [deploy("rollback", 8, good), deploy("fix-forward", 8, third)]) {
      const after = await read([later]);
      expect(after.lead).not.toHaveProperty("rollbackTo");
      expect(after).toMatchObject({ commitUrl: "https://github.com/acme/checkout/commit/ff79b37", fix: "Revert commit ff79b37", foldedFix: "Revert PR #48" });
    }
    // The rollback's own lead doesn't link the restored, known-good commit.
    const rolledBack = (await read([deploy("rollback", 8, good)])).candidates.find(({ ref }) => ref === "rollback 41a0000")!;
    expect(rolledBack).toMatchObject({ sha: "5322486" });
    expect(commitUrlOf(rolledBack, ["acme/checkout"])).toBeUndefined();
  });

  it("uses a short ID for missing version details and removes emails from every candidate field", () => {
    const email = "deadbeef@example.invalid";
    const deployment = {
      ...deploy("one", 1, bad),
      author_email: email,
      source: `wrangler ${email}`,
      annotations: { "workers/message": `From ${email} rev 012a3b4 ${"x".repeat(160)}` },
    };
    const [candidate] = deploymentCandidates([deployment], [], context);
    const prefix = "Deployed version 7f3a9c1 of acme-checkout: ";
    expect(candidate).toMatchObject({ sha: "012a3b4", description: "wrangler [redacted]" });
    expect(candidate?.title.startsWith(`${prefix}From [redacted]`)).toBe(true);
    expect(candidate?.title.slice(prefix.length)).toHaveLength(120);
    expect(JSON.stringify(candidate)).not.toContain(email);

    const action = { type: "update", result: "success", time: iso(3), description: `Changed by ${email}` };
    const entry = { ...audit("audit-one", { action }), actor: { email, type: "user" } };
    expect(auditCandidates([entry], context)[0]?.title).toBe("Changed by [redacted]");
    expect(JSON.stringify(auditCandidates([entry], context))).not.toContain(email);
  });
});

describe("Cloudflare audit candidates", () => {
  it("keeps successful Worker and account changes and drops unrelated or duplicated actions", () => {
    const entry = (id: string, uri: string) => audit(id, { raw: { uri } });
    const kept = auditCandidates([
      entry("self-settings", `${script}/settings`),
      entry("other-settings", "/workers/scripts/acme-cart/settings"),
      entry("upload", `${script}/content?source=wrangler`),
      entry("deploy", `${script}/deployments`),
      entry("version", `${script}/versions/${bad}`),
      audit("view", { action: { type: "view", result: "success", time: iso(5) } }),
      audit("failure", { action: { type: "delete", result: "failure", time: iso(5) } }),
      audit("account", { resource: { type: "ruleset", scope: "account" } }),
    ], context);
    expect(kept).toMatchObject([
      { repo: worker, kind: "config", ref: "config ettings", url: `${links.auditLog}#self-settings` },
      { repo: "Cloudflare account", kind: "config", title: "update ruleset", url: `${links.auditLog}#account` },
    ]);
  });

  it("drops tail sessions, by path or by description, and keeps the Worker's other changes", () => {
    const entry = (id: string, type: string, description: string, uri?: string) => audit(id, {
      action: { type, result: "success", time: iso(3), description },
      resource: {},
      ...(uri ? { raw: { uri: `/accounts/a${uri}` } } : {}),
    });
    const kept = auditCandidates([
      // `wrangler tail` and the dashboard's live logs: a create when they start, a delete when they stop.
      entry("tail-start", "create", "Start Worker Tail", `${script}/tails`),
      entry("tail-stop", "delete", "Stop Worker Tail", `${script}/tails/abc123`),
      entry("tail-no-uri", "create", "Start Worker Tail"),
      entry("settings", "update", "Update Worker Settings", `${script}/settings`),
      entry("secret", "update", "Put Worker Secret", `${script}/secrets/KEY`),
    ], context);
    expect(kept.map(({ url }) => url.slice(url.indexOf("#") + 1))).toEqual(["settings", "secret"]);
  });

  it("drops the script-settings patch wrangler sends right after a deployment, and keeps one on its own", () => {
    const at = (minute: number, seconds = 0) => new Date(since + minute * 60_000 + seconds * 1000).toISOString();
    const patch = (id: string, time: string) => audit(id, {
      action: { type: "update", result: "success", time, description: "Patch Worker Script Settings" },
      resource: {},
      raw: { uri: `/accounts/a${script}/script-settings` },
    });
    const entries = [
      patch("with-deploy", at(3, 4)),
      patch("at-two-minutes", at(5)),
      patch("later", at(5, 1)),
      patch("before", at(2, 50)),
    ];
    const kept = auditCandidates(entries, context, [deploy("bad-deploy", 3, bad)]);
    expect(kept.map(({ url }) => url.slice(url.indexOf("#") + 1))).toEqual(["later", "before"]);
    // Without a deployment of this Worker, a settings patch is a change like any other.
    expect(auditCandidates(entries, context)).toHaveLength(4);
  });

  it("knows a script-settings patch without a uri by its description, and one with a uri by its path", () => {
    const at = (minute: number, seconds = 0) => new Date(since + minute * 60_000 + seconds * 1000).toISOString();
    const entry = (id: string, time: string, description: string, uri?: string) => audit(id, {
      action: { type: "update", result: "success", time, description },
      resource: { product: "workers", type: "script", id: worker },
      ...(uri ? { raw: { uri: `/accounts/a${uri}` } } : {}),
    });
    const kept = auditCandidates([
      entry("no-uri", at(3, 2), "Patch  Worker Script Settings "),
      entry("no-uri-later", at(6), "Patch Worker Script Settings"),
      // A uri decides: this one isn't the script settings, whatever its description says.
      entry("other-path", at(3, 3), "Patch Worker Script Settings", `${script}/settings`),
    ], context, [deploy("bad-deploy", 3, bad)]);
    expect(kept.map(({ url }) => url.slice(url.indexOf("#") + 1))).toEqual(["no-uri-later", "other-path"]);
  });

  it("folds a deploy's subdomain and schedules writes into it, and keeps one on its own", () => {
    const at = (minute: number, seconds = 0) => new Date(since + minute * 60_000 + seconds * 1000).toISOString();
    const write = (id: string, time: string, path: string) => audit(id, {
      action: { type: "create", result: "success", time, description: "Update Worker Script Subdomain" },
      resource: {},
      raw: { uri: `/accounts/a${script}/${path}` },
    });
    const deployments = [deploy("bad-deploy", 3, bad)];
    expect(auditCandidates([write("sub", at(3, 1), "subdomain"), write("cron", at(3, 1), "schedules")], context, deployments)).toEqual([]);
    const later = [write("sub", at(13), "subdomain"), write("cron", at(13), "schedules")];
    expect(auditCandidates(later, context, deployments)).toHaveLength(2);
  });

  it("knows a deploy's settings, subdomain and schedules writes by uri or description", () => {
    const deployed = [Date.parse(iso(3))];
    const entry = (seconds: number, uri?: string, description = "x") => ({
      action: { time: new Date(deployed[0] + seconds * 1000).toISOString(), description },
      raw: uri ? { uri: `/accounts/a${uri}` } : {},
    });
    expect(deploySettings(entry(1, `${script}/subdomain`), deployed)).toBe(true);
    expect(deploySettings(entry(1, `${script}/schedules`), deployed)).toBe(true);
    expect(deploySettings(entry(180, `${script}/subdomain`), deployed)).toBe(false);
    expect(deploySettings(entry(1, undefined, "Update Worker Script Subdomain"), deployed)).toBe(true);
    expect(deploySettings(entry(1, undefined, "Update Worker Script Schedules (Cron Triggers)"), deployed)).toBe(true);
    expect(SCRIPT_SETTINGS.test(`${script}/settings`)).toBe(false);
  });

  it("lists only the deployment when a tail starts and wrangler patches settings in the deploy's minute", async () => {
    const at = (seconds: number) => new Date(Date.parse(iso(3)) + seconds * 1000).toISOString();
    const { client } = fakeClient((path) => {
      if (path === `${script}/deployments`) return envelope({ deployments: [deploy("bad-deploy", 3, bad)] });
      if (path === `${script}/versions`) return envelope({ items: [version(bad, 42)] });
      if (path === `${script}/versions/${bad}`) return envelope(version(bad, 42));
      if (path === "/logs/audit") return envelope([
        audit("01a270e5-3e4f-7b3b-9f00-bbbbbbbbbbb2", {
          action: { type: "create", result: "success", time: at(20), description: "Start Worker Tail" },
          resource: { product: "workers", type: "script", id: worker },
          raw: { uri: `/accounts/a${script}/tails` },
        }),
        audit("01a270e5-1c2d-7a3b-8f00-aaaaaaaaaaa1", {
          action: { type: "update", result: "success", time: at(2), description: "Patch Worker Script Settings" },
          resource: { product: "workers", type: "script", id: worker },
          raw: { uri: `/accounts/a${script}/script-settings` },
        }),
      ]);
      throw new Error(`Unexpected GET ${path}`);
    });
    const result = await cloudflareChanges(client, { worker, service: "checkout" }, links).list(worker, since, Date.parse(iso(10)));
    expect(result.candidates.map(({ ref }) => ref)).toEqual(["deploy 7f3a9c1"]);
  });

  it("names an audit entry by the end of its id, since UUIDv7 ids from the same minutes share their start", () => {
    const entry = (id: string, uri: string) => audit(id, { resource: {}, raw: { uri: `/accounts/a${script}${uri}` } });
    const candidates = auditCandidates([
      entry("01a270e5-1c2d-7a3b-8f00-aaaaaaaaaaa1", "/settings"),
      entry("01a270e5-3e4f-7b3b-9f00-bbbbbbbbbbb2", "/secrets/KEY"),
      // Ids that end alike get longer refs, until they differ.
      entry("01a270e6-0000-7000-8000-0a1234567890", "/schedules"),
      entry("01a270e7-0000-7000-8000-0b1234567890", "/subdomain"),
    ], context);
    expect(candidates.map(({ ref }) => ref)).toEqual([
      "config aaaaaa1", "config bbbbbb2", "config a1234567890", "config b1234567890",
    ]);
    // As mark_suspect names them from chat: each ref, and the Worker-qualified one, finds one change.
    const listed = candidates.map((change): SuspectedChange => ({
      source: "cloudflare", where: change.repo, kind: change.kind, ref: change.ref, title: change.title,
      url: change.url, at: change.at, score: 0.5, reason: "", status: "suspected",
    }));
    for (const change of listed) {
      expect(findSuspect(listed, change.ref)).toMatchObject({ ok: true, change: { url: change.url } });
      expect(findSuspect(listed, `${worker} ${change.ref}`)).toMatchObject({ ok: true, change: { url: change.url } });
    }
  });

  it.each(["forbidden", "not_found"] as const)("keeps deployments and notes, without a partial list, an audit log that is %s", async (kind) => {
    const { client } = fakeClient((path) => {
      if (path === `${script}/deployments`) return envelope({ deployments: [{
        ...deploy("one", 1, bad),
        annotations: { "workers/tag": "9c4e7b2", "workers/message": "Update checkout" },
      }] });
      if (path === `${script}/versions`) return envelope({ items: [version(bad, 42)] });
      if (path === "/logs/audit") throw new CloudflareError(kind, "Audit data unavailable.");
      throw new Error(`Unexpected GET ${path}`);
    });
    const source = cloudflareChanges(client, { worker, service: "checkout" }, links);
    const result = await source.list(worker, since, Date.parse(iso(10)));
    expect(result.candidates).toHaveLength(1);
    // A token without Audit Logs Read would otherwise make every scan "partial: Cloudflare limit reached".
    expect(result.partial).toBe(false);
    expect(result.notes).toEqual(["Cloudflare audit log unavailable."]);
  });

  it("marks the list partial when a later audit page is refused", async () => {
    const { client } = fakeClient((path, query) => {
      if (path === `${script}/deployments`) return envelope({ deployments: [] });
      if (path === `${script}/versions`) return envelope({ items: [] });
      if (path === "/logs/audit" && !query.cursor) return envelope([audit("first")], { count: 1, cursor: "next" });
      if (path === "/logs/audit") throw new CloudflareError("forbidden", "Audit data unavailable.");
      throw new Error(`Unexpected GET ${path}`);
    });
    const result = await cloudflareChanges(client, { worker, service: "checkout" }, links).list(worker, since, Date.parse(iso(10)));
    expect(result.candidates.map(({ ref }) => ref)).toEqual(["config first"]);
    expect(result.partial).toBe(true);
    expect(result.notes).toEqual(["Cloudflare audit log unavailable."]);
  });

  it("caps a list at six calls, marks it partial at a second cursor, and keeps at most 20 audit changes", async () => {
    const { client, requests } = fakeClient((path, query) => {
      if (path === `${script}/deployments`) return envelope({
        deployments: [deploy("one", 1, good), deploy("two", 2, bad), deploy("three", 3, third)],
      });
      if (path === `${script}/versions`) return envelope({ items: [version(good, 41), version(bad, 42), version(third, 43)] });
      if (path === `${script}/versions/${bad}`) return envelope(version(bad, 42));
      if (path === `${script}/versions/${third}`) return envelope(version(third, 43));
      if (path === "/logs/audit") {
        return envelope(Array.from({ length: 15 }, (_, index) => audit(`entry-${query.cursor ?? "first"}-${index}`)), {
          cursor: query.cursor ? "third" : "second",
        });
      }
      throw new Error(`Unexpected GET ${path}`);
    });
    const result = await cloudflareChanges(client, { worker, service: "checkout" }, links)
      .list(worker, since, Date.parse(iso(10)));
    expect(result.partial).toBe(true);
    expect(result.candidates.filter(({ kind }) => kind === "config")).toHaveLength(20);
    expect(requests).toHaveLength(6);
    expect(requests.filter(({ path }) => path === "/logs/audit").map(({ query }) => query.cursor)).toEqual([undefined, "second"]);
  });

  it("marks a full versions page partial only when it lacks a deployed version", async () => {
    const full = Array.from({ length: 100 }, (_, number) => version(`version-${number}`, number));
    const listWith = async (deployments: Deployment[]) => {
      const { client } = fakeClient((path) => {
        if (path === `${script}/deployments`) return envelope({ deployments });
        if (path === `${script}/versions`) return envelope({ items: full });
        if (path.startsWith(`${script}/versions/`)) throw new CloudflareError("not_found", "No such version.");
        if (path === "/logs/audit") return envelope([]);
        throw new Error(`Unexpected GET ${path}`);
      });
      return cloudflareChanges(client, { worker, service: "checkout" }, links).list(worker, since, Date.parse(iso(10)));
    };
    // A long-lived Worker always fills the first page; that alone loses nothing.
    expect(await listWith([])).toEqual({ candidates: [], partial: false });
    expect((await listWith([deploy("known", 2, "version-99")])).partial).toBe(false);
    expect((await listWith([deploy("unknown", 2, bad)])).partial).toBe(true);
  });

  it("isn't partial when a full first audit page is followed by a last one", async () => {
    const { client, requests } = fakeClient((path, query) => {
      if (path === `${script}/deployments`) return envelope({ deployments: [] });
      if (path === `${script}/versions`) return envelope({ items: [] });
      if (path === "/logs/audit") {
        return query.cursor
          ? envelope([audit("last-page")])
          : envelope(Array.from({ length: 500 }, (_, index) => audit(`full-${index}`)), { count: 500, cursor: "next" });
      }
      throw new Error(`Unexpected GET ${path}`);
    });
    const result = await cloudflareChanges(client, { worker, service: "checkout" }, links)
      .list(worker, since, Date.parse(iso(10)));
    expect(requests.filter(({ path }) => path === "/logs/audit")).toHaveLength(2);
    expect(result.partial).toBe(false);
  });

  const account = `/accounts/${"0".repeat(32)}`;
  const real = (id: string, type: string, description: string, uri: string, resource: AuditEntry["resource"]) => audit(id, {
    action: { type, result: "success", time: iso(5), description },
    resource,
    raw: { method: type === "delete" ? "DELETE" : "POST", uri },
  });

  it("keeps an account or zone change scoped the way Cloudflare scopes it, \"accounts\" or \"zones\", and not a user's (#68)", () => {
    const entries = [
      real("zone-ruleset", "update", "Update a zone entry point ruleset", `/zones/${"1".repeat(32)}/rulesets/phases/http_ratelimit/entrypoint`, { product: "rulesets", type: "phases.entrypoint", id: "http_ratelimit", scope: "zones" }),
      real("gateway-rule", "create", "Create a Zero Trust Gateway rule", `${account}/gateway/rules`, { product: "gateway", type: "rules", scope: "accounts" }),
      real("user-token", "create", "Create Token", "/user/tokens", { type: "tokens", scope: "user" }),
    ];
    const candidates = auditCandidates(entries, context);
    expect(candidates).toHaveLength(2);
    expect(candidates[0]).toMatchObject({
      repo: "Cloudflare account",
      kind: "config",
      title: "Update a zone entry point ruleset",
      url: `${links.auditLog}#zone-ruleset`,
    });
    expect(candidates[1]).toMatchObject({
      repo: "Cloudflare account",
      kind: "config",
      title: "Create a Zero Trust Gateway rule",
      url: `${links.auditLog}#gateway-rule`,
    });
  });

  it("leaves out the reads Cloudflare logs as creates, a deploy's asset uploads and Workflows, and keeps a Workflow's delete (#68)", () => {
    const entries = [
      real("ae-sql", "create", "Execute an Analytics Engine SQL query via request body", `${account}/analytics_engine/sql`, { product: "analytics_engine", type: "sql", scope: "accounts" }),
      real("logs-query", "create", "Run a query", `${account}/workers/observability/telemetry/query`, { product: "workers", type: "observability.telemetry.query", scope: "accounts" }),
      real("logs-keys", "create", "List keys", `${account}/workers/observability/telemetry/keys`, { product: "workers", type: "observability.telemetry.keys", scope: "accounts" }),
      real("logs-values", "create", "List values", `${account}/workers/observability/telemetry/values`, { product: "workers", type: "observability.telemetry.values", scope: "accounts" }),
      real("saved-query", "create", "Save query", `${account}/workers/observability/queries`, { product: "workers", type: "observability.queries", scope: "accounts" }),
      real("assets", "create", "Upload Worker Assets", `${account}/workers/assets/upload?base64=true`, { product: "workers", type: "assets.upload", scope: "accounts" }),
      real("assets-session", "create", "Create Worker Assets Upload Session", `${account}${script}/assets-upload-session`, { product: "workers", type: "scripts.assets-upload-session", scope: "accounts" }),
      real("workflow-put", "update", "Create/modify Workflow", `${account}/workflows/incident-guide-open`, { product: "workflows", id: "incident-guide-open", scope: "accounts" }),
      real("workflow-delete", "delete", "Delete Workflow", `${account}/workflows/incident-guide-open`, { product: "workflows", id: "incident-guide-open", scope: "accounts" }),
    ];
    const candidates = auditCandidates(entries, context);
    const urls = candidates.map(c => c.url);
    expect(urls.map(url => url.slice(url.indexOf("#") + 1))).toEqual(["workflow-delete"]);
  });

  it("drops the \"Finished tailing logs\" update Cloudflare logs without a uri when a tail ends (#68)", () => {
    const entries = [
      audit("tail-finished", { action: { type: "update", result: "success", time: iso(5), description: `Finished tailing logs for script ${worker}` }, resource: { product: "workers", type: "script", id: worker } }),
      audit("secret", { action: { type: "update", result: "success", time: iso(4), description: "Put Worker Secret" }, resource: {}, raw: { uri: `${account}${script}/secrets/KEY` } }),
    ];
    const candidates = auditCandidates(entries, context);
    const urls = candidates.map(c => c.url);
    expect(urls.map(url => url.slice(url.indexOf("#") + 1))).toEqual(["secret"]);
  });
});

describe("Cloudflare rollbacks at the window's edge", () => {
  /** A client that honours since and until, as the API documents, newest first. */
  function windowedClient(deployments: Deployment[], versions: WorkerVersion[], details: Record<string, WorkerVersion> = {}) {
    return fakeClient((path, query) => {
      if (path === `${script}/deployments`) {
        const from = typeof query.since === "string" ? Date.parse(query.since) : -Infinity;
        const to = typeof query.until === "string" ? Date.parse(query.until) : Infinity;
        return envelope({ deployments: deployments
          .filter(({ created_on }) => Date.parse(created_on) >= from && Date.parse(created_on) <= to)
          .sort((a, b) => Date.parse(b.created_on) - Date.parse(a.created_on)) });
      }
      if (path === `${script}/versions`) return envelope({ items: versions });
      const id = path.slice(`${script}/versions/`.length);
      if (details[id]) return envelope(details[id]);
      if (path.startsWith(`${script}/versions/`)) throw new CloudflareError("not_found", "No such version.");
      if (path === "/logs/audit") return envelope([]);
      throw new Error(`Unexpected GET ${path}`);
    });
  }

  it("names a rollback against the deployment just before the window", async () => {
    const { client, requests } = windowedClient(
      [deploy("stable", -1500, good), deploy("bad-deploy", -30, bad), deploy("rollback", 5, good)],
      [version(bad, 42), version(good, 41)],
    );
    const result = await cloudflareChanges(client, { worker, service: "checkout" }, links)
      .list(worker, since, Date.parse(iso(10)));
    expect(result.candidates).toMatchObject([{ ref: "rollback 41a0000", title: "Rolled back acme-checkout to version 41", at: iso(5) }]);
    expect(result.partial).toBe(false);
    expect(requests.length).toBeLessThanOrEqual(6);
    expect(requests).toContainEqual({
      path: `${script}/deployments`, query: { until: new Date(since - 1).toISOString(), per_page: 100 },
    });
  });

  it("names a rollback of a split that started before the window", async () => {
    const split = deploy("split", -30, bad, 10);
    split.versions.unshift({ version_id: good, percentage: 90 });
    const { client } = windowedClient([split, deploy("rollback", 5, good)], [version(bad, 42), version(good, 41)]);
    const result = await cloudflareChanges(client, { worker, service: "checkout" }, links)
      .list(worker, since, Date.parse(iso(10)));
    expect(result.candidates.map(({ title }) => title)).toEqual(["Rolled back acme-checkout to version 41"]);
  });

  it("reads the deployment before the window so the first deployment can be rolled back (#63)", async () => {
    const tagged = { ...version(good, 41), annotations: { "workers/tag": "5322486" } };
    const { client, requests } = windowedClient([deploy("stable", -30, good), deploy("bad-deploy", 3, bad)], [version(bad, 42), tagged]);
    const result = await cloudflareChanges(client, { worker, service: "checkout" }, links)
      .list(worker, since, Date.parse(iso(10)));
    expect(result.candidates.map(({ title }) => title)).toEqual(["Deployed version 42 of acme-checkout"]);
    expect(result.candidates[0]?.rollbackTo).toEqual({ worker, versionId: good, sha: "5322486" });
    expect(result.partial).toBe(false);
    // The window's page, and one more ending at its start.
    expect(requests.filter(({ path }) => path === `${script}/deployments`).map(({ query }) => query)).toEqual([
      { since: iso(0), until: iso(10), per_page: 100 },
      { until: new Date(since - 1).toISOString(), per_page: 100 },
    ]);
  });

  it.each([
    ["a 500", () => { throw new CloudflareError("http", "Cloudflare returned HTTP 500.", { status: 500 }); }],
    ["a refusal", () => { throw new CloudflareError("forbidden", "Cloudflare refused the request.", { status: 403 }); }],
    ["a timeout", () => { throw new CloudflareError("timeout", "Cloudflare didn't answer in time."); }],
    ["an empty page", () => envelope({ deployments: [] })],
  ])("a failed read before the window leaves no rollback and doesn't cut the scan short (#63): %s", async (_name, before) => {
    const { client, requests } = fakeClient((path, query) => {
      if (path === `${script}/deployments`) return query.since ? envelope({ deployments: [deploy("bad-deploy", 3, bad)] }) : before();
      if (path === `${script}/versions`) return envelope({ items: [version(bad, 42), version(good, 41)] });
      if (path === `${script}/versions/${bad}`) return envelope(version(bad, 42));
      if (path === "/logs/audit") return envelope([]);
      throw new Error(`Unexpected GET ${path}`);
    });
    const result = await cloudflareChanges(client, { worker, service: "checkout" }, links)
      .list(worker, since, Date.parse(iso(10)));
    // Not partial, and no note.
    expect(result).toEqual({ partial: false, candidates: [expect.objectContaining({ ref: "deploy 7f3a9c1" })] });
    expect(result.candidates[0]).not.toHaveProperty("rollbackTo");
    expect(requests.filter(({ path }) => path === `${script}/deployments`)).toHaveLength(2);
  });

  it("still cuts the list short when a possible rollback's earlier deployment can't be read (#19)", async () => {
    // Version 41 goes live while 42 exists, so it may be a rollback: as before #63, a read that ran
    // out of time leaves it unsure.
    const { client } = fakeClient((path, query) => {
      if (path === `${script}/deployments`) {
        if (query.since) return envelope({ deployments: [deploy("maybe-rollback", 5, good)] });
        throw new CloudflareError("timeout", "Cloudflare didn't answer in time.");
      }
      if (path === `${script}/versions`) return envelope({ items: [version(bad, 42), version(good, 41)] });
      if (path.startsWith(`${script}/versions/`)) throw new CloudflareError("not_found", "No such version.");
      if (path === "/logs/audit") return envelope([]);
      throw new Error(`Unexpected GET ${path}`);
    });
    const result = await cloudflareChanges(client, { worker, service: "checkout" }, links)
      .list(worker, since, Date.parse(iso(10)));
    expect(result.partial).toBe(true);
  });

  it("gives the recorded stand-in's bad deployment the version deployed before the window (#63)", async () => {
    const replay = simulatedCloudflare({ faultAt: iso(0), now: Date.parse(iso(30)) });
    const result = await cloudflareChanges(replay, { worker, service: "checkout" }, links)
      .list(worker, Date.parse(iso(-24 * 60)), Date.parse(iso(15)));
    const deployed = result.candidates.filter(({ kind }) => kind === "deploy");
    expect(deployed.map(({ ref }) => ref)).toEqual(["deploy 7f3a9c1"]);
    // Version 41's deployment, 26 hours before the fault, is outside the window.
    expect(deployed[0]?.rollbackTo).toEqual({ worker, versionId: good });
    expect(result.partial).toBe(false);
  });

  it("spends both version-detail calls when the audit log takes one page, and one when it takes two (#63)", async () => {
    // Version 43 is made after the bad deployment, so that one can't be a rollback.
    const later = { ...version(third, 43), metadata: { created_on: iso(7), source: "workersci" } };
    const run = async (auditPages: 1 | 2) => {
      const { client, requests } = fakeClient((path, query) => {
        if (path === `${script}/deployments`) {
          return envelope({ deployments: query.since ? [deploy("bad-deploy", 2, bad), deploy("fix", 8, third)] : [deploy("stable", -30, good)] });
        }
        if (path === `${script}/versions`) return envelope({ items: [later, version(bad, 42), version(good, 41)] });
        if (path === `${script}/versions/${bad}`) return envelope({ ...version(bad, 42), annotations: { "workers/tag": "9c4e7b2" } });
        if (path === `${script}/versions/${third}`) return envelope({ ...version(third, 43), annotations: { "workers/tag": "5d6e7f8" } });
        if (path === "/logs/audit") return envelope([audit(`entry-${query.cursor ?? "first"}`)], auditPages === 2 && !query.cursor ? { cursor: "next" } : undefined);
        throw new Error(`Unexpected GET ${path}`);
      });
      const result = await cloudflareChanges(client, { worker, service: "checkout" }, links)
        .list(worker, since, Date.parse(iso(10)));
      return { shas: result.candidates.filter(({ kind }) => kind === "deploy").map(({ sha }) => sha), calls: requests.length };
    };
    // Six calls in all: the deployments, the versions, the one before the window, then the audit
    // log's pages and the version details share the rest.
    expect(await run(1)).toEqual({ shas: ["9c4e7b2", "5d6e7f8"], calls: 6 });
    expect(await run(2)).toEqual({ shas: [undefined, "5d6e7f8"], calls: 6 });
  });

  it("spends version-detail calls on deployments, not on rollbacks", async () => {
    const made = (id: string, number: number, minute: number): WorkerVersion => ({
      ...version(id, number), metadata: { created_on: iso(minute), source: "workersci" },
    });
    const tagged = (id: string, number: number, minute: number, tag: string): WorkerVersion => ({
      ...made(id, number, minute), annotations: { "workers/tag": tag, "workers/message": `version ${number}` },
    });
    const { client, requests } = windowedClient(
      [deploy("stable", -1500, good), deploy("bad-deploy", 3, bad), deploy("rollback", 6, good), deploy("fix", 8, third)],
      [made(third, 43, 7), made(bad, 42, 2), made(good, 41, -1500)],
      { [bad]: tagged(bad, 42, 2, "9c4e7b2"), [good]: tagged(good, 41, -1500, "1a2b3c4"), [third]: tagged(third, 43, 7, "5d6e7f8") },
    );
    const result = await cloudflareChanges(client, { worker, service: "checkout" }, links)
      .list(worker, since, Date.parse(iso(10)));
    expect(result.candidates.map(({ ref, sha }) => [ref, sha])).toEqual([
      ["deploy 7f3a9c1", "9c4e7b2"], ["rollback 41a0000", undefined], ["deploy 43a0000", "5d6e7f8"],
    ]);
    expect(requests.map(({ path }) => path)).not.toContain(`${script}/versions/${good}`);
  });
});
