import { describe, expect, it, vi } from "vitest";
import { blankIncident, SEVERITIES, SEVERITY_RUBRIC_LINE, type Incident, type Severity, type SuspectedChange } from "../../shared/incident";
import type { PendingChange, PendingProposal } from "../../shared/pending";
import { decidedAfter } from "../../shared/suspects";
import type { JudgeOutcome } from "./judge";
import { severitiesNamed, severitiesStated, type SeverityStated } from "./stated";
import { fillText, TOOL_TEXT } from "./tool-text";
import { recordTools, type RecordAccess, type ToolContext } from "./tools";

const AT = "2026-12-05T10:05:00.000Z";
const OPTIONS = { toolCallId: "test-call", messages: [], context: {} };
const suspect: SuspectedChange = {
  source: "github", where: "acme/checkout", kind: "pr", ref: "PR #48", title: "Lower the timeout",
  url: "https://github.com/acme/checkout/pull/48", at: "2026-12-05T09:58:00.000Z",
  score: 0.5, reason: "Landed before the outage", status: "suspected",
};

function setup(overrides: Partial<ToolContext> = {}) {
  const before = { ...blankIncident("inc", new Date("2026-12-05T10:00:00Z")), suspectedChanges: [suspect] };
  let current: Incident = before;
  const record = {
    read: () => current,
    write: vi.fn<RecordAccess["write"]>(async (next) => { current = next; }),
    requestChangeScan: () => { throw new Error("Unexpected change scan"); },
    requestMetricsCheck: () => { throw new Error("Unexpected metrics check"); },
  } satisfies RecordAccess;
  const context: ToolContext = {
    source: "web",
    author: "Sam",
    now: () => new Date(AT),
    mayResolve: false,
    severitiesStated: { kind: "none" },
    severitiesNamed: [],
    mayAssignRole: () => false,
    suspectDecision: () => null,
    statusesStated: [],
    mayAddActionItem: false,
    impactStated: false,
    timeStated: () => false,
    ...overrides,
  };
  return { before, record, tools: recordTools(record, context) };
}

type Tools = ReturnType<typeof recordTools>;
type HeldCase = {
  tool: PendingProposal["tool"];
  run: (tools: Tools) => ReturnType<Tools["set_severity"]["execute"]>;
  input: PendingProposal["input"];
  summary: string;
  basis: string | null;
  applied: object;
  refusal: string;
  allowed: Partial<ToolContext>;
};

const severity = (tools: Tools) => tools.set_severity.execute({ severity: "SEV2" }, OPTIONS);
const resolve = (tools: Tools) => tools.resolve_incident.execute({ at: null }, OPTIONS);
const assign = (tools: Tools) => tools.assign_role.execute({ role: "ops", person: "Priya" }, OPTIONS);
const mitigationAt = "2026-12-05T10:02:00.000Z";
const mockJudge = (outcome: JudgeOutcome) => vi.fn<NonNullable<ToolContext["judge"]>>().mockResolvedValue(outcome);

const heldCases: HeldCase[] = [
  {
    tool: "set_severity",
    run: severity,
    input: { severity: "SEV2" },
    summary: "Set the severity to SEV2",
    basis: "none",
    applied: { severity: "SEV2" },
    refusal: TOOL_TEXT.set_severity.noneGiven,
    allowed: { severitiesStated: { kind: "level", level: "SEV2" } },
  },
  {
    tool: "set_status",
    run: (tools) => tools.set_status.execute({ status: "monitoring", at: "2026-12-05T04:02:00-06:00" }, OPTIONS),
    input: { status: "monitoring", at: mitigationAt },
    summary: "Move the status to monitoring",
    basis: "investigating",
    applied: { status: "monitoring", mitigatedAt: mitigationAt },
    refusal: "Nobody said a fix, rollback or mitigation is in place.",
    allowed: { statusesStated: ["monitoring"] },
  },
  {
    tool: "add_action_item",
    run: (tools) => tools.add_action_item.execute({ text: " Add  checkout alert ", owner: " Priya " }, OPTIONS),
    input: { text: "Add checkout alert", owner: "Priya" },
    summary: 'Add the action item "Add checkout alert" for Priya',
    basis: null,
    applied: { actionItems: [{ text: "Add checkout alert", owner: "Priya", done: false }] },
    refusal: "Nobody named follow-up work.",
    allowed: { mayAddActionItem: true },
  },
  {
    tool: "mark_suspect",
    run: (tools) => tools.mark_suspect.execute({ change: suspect.ref, status: "confirmed" }, OPTIONS),
    input: { change: suspect.ref, url: suspect.url, status: "confirmed" },
    summary: "Confirm PR #48 as a cause",
    basis: "suspected",
    applied: { suspectedChanges: [{ url: suspect.url, status: "confirmed", decidedAt: AT, decidedBy: "Sam" }] },
    refusal: "Nobody said PR #48 is a cause.",
    allowed: { suspectDecision: () => "confirmed" },
  },
  {
    tool: "resolve_incident",
    run: resolve,
    input: { at: null },
    summary: "Resolve the incident",
    basis: "investigating",
    applied: { status: "resolved", resolvedAt: AT },
    refusal: "The user hasn't asked to resolve the incident.",
    allowed: { mayResolve: true },
  },
];

describe.each(heldCases)("$tool", ({ tool, run, input, summary, basis, applied, refusal, allowed }) => {
  it("applies the change when the judge says apply", async () => {
    const judge = mockJudge("apply");
    const { record, tools } = setup({ judge });

    expect(await run(tools)).toMatchObject({ ok: true });

    expect(judge).toHaveBeenCalledExactlyOnceWith({ tool, change: summary });
    expect(record.read()).toMatchObject({ ...applied, pendingChanges: [] });
  });

  it("holds the validated proposal when the judge says confirm", async () => {
    const judge = mockJudge("confirm");
    const { before, record, tools } = setup({ judge });

    const result = await run(tools);

    expect(judge).toHaveBeenCalledExactlyOnceWith({ tool, change: summary });
    const { pendingChanges, ...unchanged } = record.read();
    expect({ ...unchanged, pendingChanges: [] }).toEqual(before);
    expect(pendingChanges).toEqual([{
      id: expect.any(String), tool, input, summary, basis, at: AT, source: "web", author: "Sam",
    }]);
    expect(result).toEqual({
      ok: false,
      error: expect.stringContaining("Confirm button"),
      awaiting: { id: pendingChanges[0]!.id, summary },
    });
    expect(result).not.toMatchObject({ error: expect.stringContaining("@Incident Guide confirm") });
  });

  it.each(["ask", "no judge"] as const)("refuses and leaves the record alone with %s", async (mode) => {
    const judge = mode === "ask" ? mockJudge("ask") : undefined;
    const { before, record, tools } = setup({ judge });

    expect(await run(tools)).toEqual({ ok: false, error: expect.stringContaining(refusal) });

    if (judge) expect(judge).toHaveBeenCalledExactlyOnceWith({ tool, change: summary });
    expect(record.read()).toEqual(before);
    expect(record.write).not.toHaveBeenCalled();
  });

  it("bypasses the judge when the wording rule allows the change", async () => {
    const judge = mockJudge("ask");
    const { record, tools } = setup({ ...allowed, judge });

    expect(await run(tools)).toMatchObject({ ok: true });

    expect(judge).not.toHaveBeenCalled();
    expect(record.read()).toMatchObject({ ...applied, pendingChanges: [] });
  });
});

const fieldCases = [
  { tool: "set_severity", run: severity, field: "severity", effective: AT, when: "their message", allowed: { severitiesStated: { kind: "level", level: "SEV2" } } },
  {
    tool: "set_status",
    run: (tools: Tools) => tools.set_status.execute({ status: "monitoring", at: "2026-12-05T04:02:00-06:00" }, OPTIONS),
    field: "status",
    effective: mitigationAt,
    when: "the time they gave",
    allowed: { statusesStated: ["monitoring"] },
  },
  {
    tool: "resolve_incident",
    run: (tools: Tools) => tools.resolve_incident.execute({ at: "2026-12-05T04:02:00-06:00" }, OPTIONS),
    field: "status",
    effective: mitigationAt,
    when: "the time they gave",
    allowed: { mayResolve: true },
  },
] satisfies { tool: string; run: HeldCase["run"]; field: string; effective: string; when: string; allowed: Partial<ToolContext> }[];

it.each(fieldCases)("asks again instead of holding $tool after a newer report", async ({ run, field, effective, when }) => {
  const reportedAt = Date.parse(effective) + 30_000;
  const fieldChangedAfter = vi.fn<NonNullable<ToolContext["fieldChangedAfter"]>>((_, at) => reportedAt > at);
  const judge = mockJudge("confirm");
  const { before, record, tools } = setup({ judge, fieldChangedAfter, timeStated: () => true });

  expect(await run(tools)).toEqual({
    ok: false,
    error: expect.stringContaining(`after ${when}. Ask whether they still want this change now.`),
  });
  expect(fieldChangedAfter).toHaveBeenCalledExactlyOnceWith(field, Date.parse(effective));
  expect(judge).toHaveBeenCalledOnce();
  expect(record.read()).toBe(before);
  expect(record.write).not.toHaveBeenCalled();
});

describe.each(["rules", "judge"] as const)("a change accepted by the %s", (mode) => {
  it.each(fieldCases)("refuses $tool after a newer report", async ({ run, allowed, field, effective, when }) => {
    const reportedAt = Date.parse(effective) + 30_000;
    const fieldChangedAfter = vi.fn<NonNullable<ToolContext["fieldChangedAfter"]>>((_, at) => reportedAt > at);
    const judge = mockJudge("apply");
    const { before, record, tools } = setup({
      ...(mode === "rules" ? allowed : {}),
      judge,
      fieldChangedAfter,
    });

    expect(await run(tools)).toEqual({
      ok: false,
      error: `The ${field} changed or was reported again after ${when}. Ask whether they still want this change now.`,
    });
    expect(fieldChangedAfter).toHaveBeenCalledExactlyOnceWith(field, Date.parse(effective));
    expect(judge).toHaveBeenCalledTimes(mode === "judge" ? 1 : 0);
    expect(record.read()).toBe(before);
    expect(record.write).not.toHaveBeenCalled();
  });
});

it.each([
  ...fieldCases,
  {
    tool: "mark_suspect",
    run: (tools: Tools) => tools.mark_suspect.execute({ change: suspect.ref, status: "confirmed" }, OPTIONS),
    effective: AT,
    allowed: { suspectDecision: () => "confirmed" as const },
  },
])("passes $tool's effective ISO time to the record write", async ({ run, allowed, effective }) => {
  const { record, tools } = setup(allowed);

  expect(await run(tools)).toMatchObject({ ok: true });
  expect(record.write).toHaveBeenCalledExactlyOnceWith(record.read(), effective);
});

describe("assign_role", () => {
  const change = { tool: "assign_role", change: "Give the ops role to Priya" };
  const proposed = { roles: {}, proposedRoles: { ops: { person: "Priya", at: AT } }, pendingChanges: [] };

  it.each(["apply", "confirm"] as const)("proposes the role when the judge says %s", async (outcome) => {
    const judge = mockJudge(outcome);
    const { record, tools } = setup({ judge });

    expect(await assign(tools)).toMatchObject({ ok: true });

    expect(judge).toHaveBeenCalledExactlyOnceWith(change);
    expect(record.read().roles).toEqual({});
    expect(record.read()).toMatchObject(proposed);
  });

  it.each(["ask", "no judge"] as const)("refuses to propose the role with %s", async (mode) => {
    const judge = mode === "ask" ? mockJudge("ask") : undefined;
    const { before, record, tools } = setup({ judge });

    expect(await assign(tools)).toEqual({ ok: false, error: expect.stringContaining("Nobody said Priya holds the ops role.") });

    if (judge) expect(judge).toHaveBeenCalledExactlyOnceWith(change);
    expect(record.read()).toEqual(before);
    expect(record.write).not.toHaveBeenCalled();
  });

  it("proposes the role without judging when the wording rule allows it", async () => {
    const judge = mockJudge("ask");
    const { record, tools } = setup({ judge, mayAssignRole: (role, person) => role === "ops" && person === "Priya" });

    expect(await assign(tools)).toMatchObject({ ok: true });

    expect(judge).not.toHaveBeenCalled();
    expect(record.read().roles).toEqual({});
    expect(record.read()).toMatchObject(proposed);
  });
});

it("offers the Slack confirmation command for a held change with a thread", async () => {
  const threadTs = "1764770000.000001";
  const { record, tools } = setup({ source: "slack", threadTs, judge: mockJudge("confirm") });

  expect(await severity(tools)).toMatchObject({ ok: false, error: expect.stringContaining("@Incident Guide confirm") });
  expect(record.read().pendingChanges).toMatchObject([{ source: "slack", threadTs }]);
});

it("keeps a newer message's held change when an older message is judged late", async () => {
  const { record, tools } = setup({ source: "slack", threadTs: "1764770000.000001", judge: mockJudge("confirm") });
  const newer: PendingChange = {
    id: "web-sev1", tool: "set_severity", input: { severity: "SEV1" }, summary: "Set the severity to SEV1",
    at: "2026-12-05T10:06:00.000Z", source: "web", author: "Ana", basis: "none",
  };
  await record.write({ ...record.read(), pendingChanges: [newer] });
  record.write.mockClear();

  expect(await severity(tools)).toEqual({
    ok: false,
    error: "Not recorded: a newer message proposed to set the severity to SEV1, and that waits for a person to confirm it. Don't change this.",
  });
  expect(record.write).not.toHaveBeenCalled();
  expect(record.read().pendingChanges).toEqual([newer]);
});

it("explains that a newer hold on a folded deployment is still waiting", async () => {
  const { record, tools } = setup({ judge: mockJudge("confirm") });
  const deployment = "https://github.com/acme/checkout/deployments/42";
  const newer: PendingChange = {
    id: "newer", tool: "mark_suspect", input: { change: "Deploy 42", url: deployment, status: "ruled_out" },
    at: "2026-12-05T10:06:00.000Z", source: "slack", summary: "Rule out Deploy 42", basis: "suspected",
  };
  await record.write({ ...record.read(), suspectedChanges: [{ ...suspect, aliases: [deployment] }], pendingChanges: [newer] });
  record.write.mockClear();

  expect(await tools.mark_suspect.execute({ change: suspect.ref, status: "confirmed" }, OPTIONS)).toEqual({
    ok: false,
    error: "Not recorded: a newer message proposed to rule out Deploy 42, and that waits for a person to confirm it. Don't change this.",
  });
  expect(record.write).not.toHaveBeenCalled();
  expect(record.read().pendingChanges).toEqual([newer]);
});

it("asks about judged follow-up work when the incident is already resolved", async () => {
  const judge = mockJudge("confirm");
  const { record, tools } = setup({ judge });
  const resolved: Incident = { ...record.read(), status: "resolved", resolvedAt: AT };
  await record.write(resolved);
  record.write.mockClear();

  const input = { text: "Add checkout alert", owner: null };
  expect(await tools.add_action_item.execute(input, OPTIONS)).toEqual({
    ok: false,
    error: "Nobody named follow-up work. Don't add an action item yourself: suggest it, and ask whether to add it as an action item.",
  });
  expect(judge).toHaveBeenCalledOnce();
  expect(record.write).not.toHaveBeenCalled();
  expect(record.read()).toEqual(resolved);
});

describe.each(["apply", "confirm"] as const)("record updates while the judge is deciding (%s)", (outcome) => {
  it.each<{ tool: string; run: HeldCase["run"]; update: Partial<Incident>; error: string }>([
    {
      tool: "set_severity",
      run: severity,
      update: { severity: "SEV1" },
      error: "The severity changed to SEV1 while this was being checked. Ask whether they still want to set the severity to SEV2 before changing it.",
    },
    {
      tool: "set_status",
      run: (tools) => tools.set_status.execute({ status: "monitoring", at: null }, OPTIONS),
      update: { status: "identified" },
      error: "The status changed to identified while this was being checked. Ask whether they still want to move the status to monitoring before changing it.",
    },
    {
      tool: "resolve_incident",
      run: resolve,
      update: { status: "monitoring" },
      error: "The status changed to monitoring while this was being checked. Ask whether they still want to resolve the incident before changing it.",
    },
    {
      tool: "mark_suspect",
      run: (tools) => tools.mark_suspect.execute({ change: suspect.ref, status: "confirmed" }, OPTIONS),
      update: { suspectedChanges: [{ ...suspect, status: "ruled_out", decidedBy: "Priya", decidedAt: "2026-12-05T10:06:00.000Z" }] },
      error: "The decision for PR #48 changed to ruled out while this was being checked. Ask whether they still want to confirm PR #48 as a cause before changing it.",
    },
  ])("$tool asks before changing a newer value", async ({ run, update, error }) => {
    const verdict = Promise.withResolvers<JudgeOutcome>();
    const judge = vi.fn(() => verdict.promise);
    const { record, tools } = setup({ judge });
    const result = run(tools);
    expect(judge).toHaveBeenCalledOnce();

    const newer = { ...record.read(), ...update };
    await record.write(newer);
    record.write.mockClear();
    verdict.resolve(outcome);

    expect(await result).toEqual({ ok: false, error });
    expect(record.write).not.toHaveBeenCalled();
    expect(record.read()).toEqual(newer);
  });

  it("keeps a newer web decision instead of writing or holding the Slack decision", async () => {
    const verdict = Promise.withResolvers<JudgeOutcome>();
    const judge = vi.fn(() => verdict.promise);
    const { record, tools } = setup({ source: "slack", judge, decidedSince: (change) => decidedAfter(change, AT) });
    const result = tools.mark_suspect.execute({ change: suspect.ref, status: "confirmed" }, OPTIONS);
    expect(judge).toHaveBeenCalledOnce();

    const ruledOut: SuspectedChange = { ...suspect, status: "ruled_out", decidedBy: "Priya", decidedAt: "2026-12-05T10:06:00.000Z" };
    const newer = { ...record.read(), suspectedChanges: [ruledOut] };
    await record.write(newer);
    record.write.mockClear();
    verdict.resolve(outcome);

    expect(await result).toEqual({ ok: false, error: "A newer decision stands: PR #48 was ruled out by Priya after this message." });
    expect(record.write).not.toHaveBeenCalled();
    expect(record.read()).toEqual(newer);
  });

  it("reports an already-set severity without applying or holding it again", async () => {
    const judge = vi.fn<NonNullable<ToolContext["judge"]>>(async () => {
      await Promise.resolve();
      await record.write({ ...record.read(), severity: "SEV2" });
      return outcome;
    });
    const { record, tools } = setup({ judge });

    expect(await severity(tools)).toEqual({ ok: true, message: "Severity was already SEV2." });

    expect(judge).toHaveBeenCalledOnce();
    expect(record.write).toHaveBeenCalledOnce();
    expect(record.read()).toMatchObject({ severity: "SEV2", timeline: [], pendingChanges: [] });
  });

  it("reports an already-resolved incident without resolving it twice", async () => {
    const resolvedAt = "2026-12-05T10:04:30.000Z";
    const timeline = [{ kind: "status", source: "slack", text: "Incident resolved.", at: resolvedAt }] as const;
    const judge = vi.fn<NonNullable<ToolContext["judge"]>>(async () => {
      await Promise.resolve();
      await record.write({ ...record.read(), status: "resolved", resolvedAt, timeline: [...timeline] });
      return outcome;
    });
    const { record, tools } = setup({ judge });

    expect(await resolve(tools)).toEqual({ ok: true, message: "The incident was already resolved." });

    expect(judge).toHaveBeenCalledOnce();
    expect(record.write).toHaveBeenCalledOnce();
    expect(record.read()).toMatchObject({ status: "resolved", resolvedAt, timeline, pendingChanges: [] });
  });
});

it("holds a decision on a ref two listed changes share with the repository in its summary", async () => {
  const judge = mockJudge("confirm");
  const { record, tools } = setup({ judge });
  const other: SuspectedChange = { ...suspect, where: "acme/payments", url: "https://github.com/acme/payments/pull/48" };
  await record.write({ ...record.read(), suspectedChanges: [suspect, other] });
  const summary = "Confirm PR #48 in acme/checkout as a cause";

  expect(await tools.mark_suspect.execute({ change: suspect.url, status: "confirmed" }, OPTIONS)).toMatchObject({ ok: false, awaiting: { summary } });
  expect(judge).toHaveBeenCalledWith({ tool: "mark_suspect", change: summary });
  expect(record.read().pendingChanges).toMatchObject([{ summary, input: { url: suspect.url, status: "confirmed" } }]);
});

it("describes set_severity's levels with the one rubric (#13)", () => {
  expect(setup().tools.set_severity.description).toBe(
    `Set the incident severity to the level a person gave or agreed to. ${SEVERITY_RUBRIC_LINE}.`,
  );
});

describe("set_severity and a level the rules found (#13)", () => {
  it.each<[string, SeverityStated, Severity[], string]>([
    ["two levels", { kind: "unclear", levels: ["SEV1", "SEV2"] }, ["SEV1", "SEV2"], "It isn't clear whether they mean SEV1 or SEV2. Don't set one: ask whether they mean SEV1 or SEV2."],
    ["three levels", { kind: "unclear", levels: ["SEV1", "SEV2", "SEV3"] }, ["SEV1", "SEV2", "SEV3"], "It isn't clear whether they mean SEV1, SEV2 or SEV3. Don't set one: ask whether they mean SEV1, SEV2 or SEV3."],
    ["a level off the scale", { kind: "unclear", levels: [] }, [], TOOL_TEXT.set_severity.offScale],
    ["a level beside one off the scale", { kind: "unclear", levels: ["SEV1"] }, ["SEV1"], TOOL_TEXT.set_severity.offScale],
    ["another level", { kind: "level", level: "SEV1" }, ["SEV1", "SEV2"], "They said SEV1, not SEV2."],
  ])("refuses %s without asking the judge", async (_, stated, named, error) => {
    const judge = mockJudge("apply");
    const { before, record, tools } = setup({ severitiesStated: stated, severitiesNamed: named, judge });
    expect(await severity(tools)).toEqual({ ok: false, error });
    expect(judge).not.toHaveBeenCalled();
    expect(record.read()).toEqual(before);
    expect(record.write).not.toHaveBeenCalled();
  });

  it("asks the judge about a level the message never names", async () => {
    const judge = mockJudge("ask");
    const { before, record, tools } = setup({ severitiesStated: { kind: "level", level: "SEV1" }, severitiesNamed: ["SEV1"], judge });
    expect(await tools.set_severity.execute({ severity: "SEV3" }, OPTIONS)).toEqual({ ok: false, error: "They said SEV1, not SEV3." });
    expect(judge).toHaveBeenCalledExactlyOnceWith({ tool: "set_severity", change: "Set the severity to SEV3" });
    expect(record.read()).toEqual(before);
    expect(record.write).not.toHaveBeenCalled();
  });

  it("lets the judge set a level the message never names when the rules misread one", async () => {
    // The rules read SEV1 here, but the person agrees to the Guide's SEV2.
    const message = "yes, it's like the SEV1 last week";
    const reply = "I'd suggest SEV2 since checkout is down for many customers. Should I set it?";
    const judge = mockJudge("apply");
    const { record, tools } = setup({ severitiesStated: severitiesStated(message, reply), severitiesNamed: severitiesNamed(message, reply), judge });
    expect(await tools.set_severity.execute({ severity: "SEV2" }, OPTIONS)).toEqual({ ok: true, message: "Severity set to SEV2." });
    expect(judge).toHaveBeenCalledExactlyOnceWith({ tool: "set_severity", change: "Set the severity to SEV2" });
    expect(record.read().severity).toBe("SEV2");
  });

  it("keeps a severity already set when the message is unclear", async () => { // Review Focus 4
    const judge = mockJudge("apply");
    const { record, tools } = setup({ severitiesStated: { kind: "unclear", levels: ["SEV1", "SEV2"] }, severitiesNamed: ["SEV1", "SEV2"], judge });
    await record.write({ ...record.read(), severity: "SEV2" });
    expect(await tools.set_severity.execute({ severity: "SEV2" }, OPTIONS)).toEqual({ ok: true, message: "Severity was already SEV2." });
    expect(await tools.set_severity.execute({ severity: "SEV1" }, OPTIONS)).toEqual({
      ok: false,
      error: fillText(TOOL_TEXT.set_severity.twoLevels, { levels: "SEV1 or SEV2" }),
    });
    expect(record.read().severity).toBe("SEV2");
    expect(judge).not.toHaveBeenCalled();
  });
});

describe("the design's phrases, from the message through set_severity (#13)", () => {
  it.each<{ message: string; reply: string; start: Severity | null; after: Severity | null }>([
    { message: "downgrade from SEV1 to SEV2", reply: "", start: "SEV1", after: "SEV2" },
    { message: "sev1 -> sev2", reply: "", start: "SEV1", after: "SEV2" },
    { message: "bump it to SEV1, it was SEV2", reply: "", start: "SEV2", after: "SEV1" },
    // With no severity yet, the old level's call is refused rather than "already".
    { message: "downgrade from SEV1 to SEV2", reply: "", start: null, after: "SEV2" },
    { message: "sev1 -> sev2", reply: "", start: null, after: "SEV2" },
    { message: "yes", reply: "SEV2, though it could become SEV1. Who is running the incident?", start: null, after: null },
    { message: "SEV0", reply: "", start: null, after: null },
    { message: "SEV4", reply: "", start: null, after: null },
    { message: "P0", reply: "", start: null, after: null },
  ])("$message from $start leaves $after", async ({ message, reply, start, after }) => {
    const judge = mockJudge("apply");
    const stated = severitiesStated(message, reply);
    const named = severitiesNamed(message, reply);
    const { record, tools } = setup({ severitiesStated: stated, severitiesNamed: named, judge });
    await record.write({ ...record.read(), severity: start });
    // Beside a stated level, the levels the message names (a change's old one too) never reach the
    // judge, so one that would apply anything it is asked about changes nothing. An unclear message
    // keeps every level from it.
    for (const level of stated.kind === "level" ? named : SEVERITIES) await tools.set_severity.execute({ severity: level }, OPTIONS);
    expect(record.read().severity).toBe(after);
    expect(judge).not.toHaveBeenCalled();
  });
});
