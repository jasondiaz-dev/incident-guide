import { createHash } from "node:crypto";
import { SEVERITIES, type Incident, type Role, type Severity, type SuspectedChange } from "../../../shared/incident";
import { pendingSummary, type PendingInput, type PendingProposal } from "../../../shared/pending";
import { judgeContext, type JudgeRequest, type JudgedTool } from "../judge";
import type * as gates from "../stated";

type GateName = keyof typeof gates;
export type GateCall = {
  [F in GateName]: (typeof gates)[F] extends (...args: infer A) => infer R
    ? { test: string; fn: F; args: A; result: R }
    : never;
}[GateName];

type CaseLabels = Pick<JudgeRequest, "message" | "previousReply" | "author" | "context"> & {
  expected: boolean;
  issueComment?: true;
};

type RoleInput = { role: Role; person: string };
type CaseInput = PendingInput[PendingProposal["tool"]] | RoleInput;
export type HandCase = PendingProposal & CaseLabels;
export type EvalCase = JudgeRequest & {
  id: string;
  input: CaseInput;
  expected: boolean;
  origin: string;
  suspectList?: string;
  issueComment?: true;
  sample?: true;
};

const defaultIncident: Pick<Incident, "severity" | "status" | "roles" | "proposedRoles" | "actionItems" | "suspectedChanges"> = {
  severity: null,
  status: "investigating",
  roles: {},
  proposedRoles: {},
  actionItems: [],
  suspectedChanges: [],
};

/** Rule cases rebuild their context with the current code. Hand cases supply their own record lines. */
export function currentCase(row: EvalCase, listed: readonly SuspectedChange[] = []): EvalCase {
  if (row.origin === "hand") return row;
  const incident = { ...defaultIncident, suspectedChanges: [...listed] };
  return { ...row, context: judgeContext(incident, row.tool) };
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function makeCase(tool: JudgedTool, change: string, input: CaseInput, labels: CaseLabels, origin: string): EvalCase {
  const { message, previousReply, author, context } = labels;
  const id = hash(JSON.stringify([tool, change, message, previousReply, author ?? null, context])).slice(0, 16);
  return { id, tool, change, input, ...labels, origin };
}

export function mapHandCase(row: HandCase): EvalCase {
  const { tool, input, ...labels } = row;
  return makeCase(tool, pendingSummary(row), input, labels, "hand");
}

function proposedSeverities(message: string, reply: string, stated: Severity[]): Severity[] {
  // Capture mentions in questions and negations too, so the proposed change can be a negative example.
  const text = `${message}\n${reply}`;
  const mentions = [/\b(?:sev(?:erity)?[\s-]*(?:1|one)|p1)\b/i,
    /\b(?:sev(?:erity)?[\s-]*(?:2|two)|p2)\b/i,
    /\b(?:sev(?:erity)?[\s-]*(?:3|three)|p3)\b/i];
  const proposed = SEVERITIES.filter((severity, index) => stated.includes(severity) || mentions[index]!.test(text));
  return proposed.length ? proposed : ["SEV2"];
}

export function mapGateCall(call: GateCall, suspectLists?: Map<string, readonly SuspectedChange[]>): EvalCase[] {
  const pendingCase = (proposal: PendingProposal, labels: CaseLabels) =>
    makeCase(proposal.tool, pendingSummary(proposal), proposal.input, labels, call.test);

  switch (call.fn) {
    case "severitiesStated": {
      const [message, previousReply] = call.args;
      if (call.result.kind === "unclear") return [];
      const stated = call.result.kind === "level" ? [call.result.level] : [];
      const context = judgeContext(defaultIncident, "set_severity");
      return proposedSeverities(message, previousReply, stated).map((severity) => pendingCase(
        { tool: "set_severity", input: { severity } }, { message, previousReply, context, expected: stated.includes(severity) },
      ));
    }
    case "roleStated": {
      const [role, person, message, previousReply, author] = call.args;
      const change = `Give the ${role === "commander" ? "incident commander" : role} role to ${person}`;
      return [makeCase("assign_role", change, { role, person }, {
        message, previousReply, author, context: judgeContext(defaultIncident, "assign_role"), expected: call.result,
      }, call.test)];
    }
    case "suspectDecisionStated": {
      const [message, previousReply, change, listed] = call.args;
      const context = judgeContext({ ...defaultIncident, suspectedChanges: [...listed] }, "mark_suspect");
      const suspectList = hash(JSON.stringify(listed)).slice(0, 16);
      suspectLists?.set(suspectList, listed);
      const statuses = [call.result ?? "confirmed", call.result === "ruled_out" ? "confirmed" : "ruled_out"] as const;
      // The prompt needs to identify the target when two repositories have the same PR number.
      const repeatedRef = listed.some((item) => item.ref === change.ref && item.url !== change.url);
      const target = repeatedRef ? `${change.ref} in ${change.where}` : change.ref;
      return statuses.map((status) => {
        const input = { change: change.ref, url: change.url, status };
        const summary = pendingSummary({ tool: "mark_suspect", input: { ...input, change: target } });
        const row = makeCase("mark_suspect", summary, input, {
          message, previousReply, context, expected: status === call.result,
        }, call.test);
        return { suspectList, ...row };
      });
    }
    case "statusesStated": {
      const [message, previousReply] = call.args;
      const context = judgeContext(defaultIncident, "set_status");
      return (["identified", "monitoring"] as const).map((status) => pendingCase(
        { tool: "set_status", input: { status, at: null } }, { message, previousReply, context, expected: call.result.includes(status) },
      ));
    }
    case "actionItemStated": {
      const [message, previousReply] = call.args;
      const context = judgeContext(defaultIncident, "add_action_item");
      return [makeCase("add_action_item", "Add the follow-up work this message names as an action item",
        { text: message, owner: null }, { message, previousReply, context, expected: call.result }, call.test)];
    }
    case "statedButUnrecorded":
    case "severitiesNamed":
    case "impactStated":
    case "clockTimeStated":
      return [];
  }
}

export function selectSample(cases: EvalCase[], target = 300, minimum = 15): EvalCase[] {
  const ranked = cases.map((row) => ({ row, rank: hash(row.id) }))
    .sort((a, b) => a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0)
    .map(({ row }) => row);
  const sampled = new Set(ranked.filter((row) => row.origin === "hand").map((row) => row.id));
  const strata = new Map<string, EvalCase[]>();
  for (const row of ranked) {
    const key = `${row.tool}/${row.expected}`;
    const stratum = strata.get(key) ?? [];
    stratum.push(row);
    strata.set(key, stratum);
  }
  for (const stratum of strata.values()) {
    const handCount = stratum.filter((row) => sampled.has(row.id)).length;
    const needed = Math.max(0, minimum - handCount);
    for (const row of stratum.filter((row) => !sampled.has(row.id)).slice(0, needed)) sampled.add(row.id);
  }
  // Fill remaining seats in hash order across the remaining strata.
  for (const row of ranked) {
    if (sampled.size >= target) break;
    sampled.add(row.id);
  }
  return cases.map((row) => sampled.has(row.id) ? { ...row, sample: true } : row);
}
