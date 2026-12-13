import { describe, expect, it } from "vitest";
import type { SuspectedChange } from "../../shared/incident";
import { findSuspect } from "../../shared/suspects";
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
import { auditCandidates, cloudflareChanges, deploymentCandidates, isRollback } from "./cloudflare";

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
    expect(requests).toHaveLength(4);
    expect(requests).toContainEqual({
      path: `${script}/deployments`, query: { since: iso(0), until: iso(10), per_page: 100 },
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

  it("spends no call on the deployment before the window when no newer version existed", async () => {
    const { client, requests } = windowedClient([deploy("stable", -30, good), deploy("bad-deploy", 3, bad)], [version(bad, 42), version(good, 41)]);
    const result = await cloudflareChanges(client, { worker, service: "checkout" }, links)
      .list(worker, since, Date.parse(iso(10)));
    expect(result.candidates.map(({ title }) => title)).toEqual(["Deployed version 42 of acme-checkout"]);
    expect(requests.filter(({ path }) => path === `${script}/deployments`)).toHaveLength(1);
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
