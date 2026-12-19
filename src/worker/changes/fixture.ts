/**
 * Simulated GitHub (#17): a recorded change history for the checkout service, so the public demo
 * and the tests show the whole flow without a token or a repository. Times are offsets from the
 * incident's start, so the seeded change always lands just before it. Every change is labelled
 * simulated wherever it appears, and its link points at its entry in this file. #20 re-records it
 * from the real demo repository.
 */
import { groupCandidates } from "./score";
import type { ChangeCandidate, ChangeSource, RawChanges } from "./types";

export const SIMULATED_SERVICE = "checkout";
export const SIMULATED_REPOSITORY = "acme/checkout";

const FIXTURE_URL = "https://github.com/jasondiaz-dev/incident-guide/blob/main/src/worker/changes/fixture.ts";

/** One recorded change, `minutes` after the start (negative: before it). */
type Recorded =
  | { type: "pull"; id: string; minutes: number; number: number; title: string; description: string; mergeCommitSha: string; files: string[] }
  | { type: "commit"; id: string; minutes: number; sha: string; title: string; description: string; files: string[] }
  | { type: "release"; id: string; minutes: number; tag: string; name: string; description: string }
  | { type: "deployment"; id: string; minutes: number; sha: string; environment: string };

// #pr-48 is the seeded change: a 2 s timeout against a provider whose p99 is about 2.4 s.
const HISTORY: Recorded[] = [
  {
    type: "pull",
    id: "pr-48",
    minutes: -6,
    number: 48,
    title: "checkout: lower payment provider timeout to 2s",
    description:
      "Requests to the payment provider hold a connection for up to 10 s when it's slow. This drops the client timeout from 10 s to 2 s so checkout fails fast. The provider's p99 latency is about 2.4 s.",
    mergeCommitSha: "9c4e7b2a1d3f5e6c7b8a9d0e1f2a3b4c5d6e7f80",
    files: ["src/checkout/payment-client.ts", "wrangler.jsonc"],
  },
  {
    type: "commit",
    id: "commit-9c4e7b2",
    minutes: -6,
    sha: "9c4e7b2a1d3f5e6c7b8a9d0e1f2a3b4c5d6e7f80",
    title: "checkout: lower payment provider timeout to 2s (#48)",
    description: "",
    files: ["src/checkout/payment-client.ts", "wrangler.jsonc"],
  },
  { type: "deployment", id: "deploy-9c4e7b2", minutes: -2, sha: "9c4e7b2a1d3f5e6c7b8a9d0e1f2a3b4c5d6e7f80", environment: "production" },
  {
    type: "pull",
    id: "pr-47",
    minutes: -25,
    number: 47,
    title: "Update README with local setup steps",
    description: "Documents running checkout locally with the payment provider's sandbox.",
    mergeCommitSha: "5b8d2e4f6a1c3e5b7d9f1a3c5e7b9d1f3a5c7e9b",
    files: ["README.md"],
  },
  {
    type: "commit",
    id: "commit-5b8d2e4",
    minutes: -25,
    sha: "5b8d2e4f6a1c3e5b7d9f1a3c5e7b9d1f3a5c7e9b",
    title: "Update README with local setup steps (#47)",
    description: "",
    files: ["README.md"],
  },
  {
    type: "commit",
    id: "commit-3f9a2c1",
    minutes: -50,
    sha: "3f9a2c1d4e5f60718293a4b5c6d7e8f901234567",
    title: "Add cart item count to /health",
    description: "The health check now reports how many carts hold items, for the dashboard.",
    files: ["src/health.ts"],
  },
  {
    type: "release",
    id: "release-v1-8-0",
    minutes: -180,
    tag: "v1.8.0",
    name: "Cart and pricing updates",
    description: "Cart pricing refactor and smaller cart page fixes.",
  },
  {
    type: "pull",
    id: "pr-45",
    minutes: -20 * 60,
    number: 45,
    title: "Refactor cart pricing",
    description: "Moves discount rules into one module. No change in prices.",
    mergeCommitSha: "e2a4c6e8a0b2d4f6a8c0e2b4d6f8a0c2e4b6d8f0",
    files: ["src/cart/pricing.ts", "src/cart/discounts.ts"],
  },
  {
    type: "commit",
    id: "commit-7d1e0f4",
    minutes: 20,
    sha: "7d1e0f4b3a5c7e9d1b3f5a7c9e1d3b5f7a9c1e3d",
    title: "checkout: log payment retries",
    description: "Logs each retry against the payment provider, to see how often they time out.",
    files: ["src/checkout/payment-client.ts"],
  },
];

/**
 * The recorded history as a change source, anchored at `anchorMs` (the incident's start). Entries
 * go through the same window filter and grouping as real GitHub's; files come from the record,
 * with no fetch.
 */
export function simulatedGitHub(anchorMs: number): ChangeSource {
  const time = (minutes: number) => new Date(anchorMs + minutes * 60_000).toISOString();
  const link = (id: string) => `${FIXTURE_URL}#${id}`;
  const files = new Map<string, string[]>();
  for (const entry of HISTORY) if ("files" in entry) files.set(link(entry.id), entry.files);

  return {
    kind: "simulated",
    label: "GitHub (simulated)",
    async list(repo, since, until) {
      if (repo.toLowerCase() !== SIMULATED_REPOSITORY || !Number.isFinite(anchorMs)) return { candidates: [], partial: false };
      const raw: RawChanges = { pulls: [], commits: [], releases: [], deployments: [] };
      for (const entry of HISTORY) {
        const at = anchorMs + entry.minutes * 60_000;
        if (at < since || at > until) continue;
        const url = link(entry.id);
        if (entry.type === "pull") {
          const { number, title, description, mergeCommitSha } = entry;
          raw.pulls.push({ number, title, description, mergedAt: time(entry.minutes), mergeCommitSha, url });
        } else if (entry.type === "commit") {
          const { sha, title, description } = entry;
          raw.commits.push({ sha, title, description, at: time(entry.minutes), parents: 1, url });
        } else if (entry.type === "release") {
          const { tag, name, description } = entry;
          raw.releases.push({ tag, name, description, publishedAt: time(entry.minutes), url });
        } else {
          raw.deployments.push({ sha: entry.sha, environment: entry.environment, succeededAt: time(entry.minutes), url });
        }
      }
      const candidates = groupCandidates(raw, SIMULATED_REPOSITORY).map((change): ChangeCandidate => ({ ...change, simulated: true }));
      return { candidates, partial: false };
    },
    async files(_repo, change) {
      const names = change.kind === "release" ? undefined : files.get(change.url);
      return names ? { names, complete: true } : null;
    },
  };
}
