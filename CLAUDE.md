# Project notes for Claude Code

- Keep README.md's run instructions (local and deployed link) accurate.
- PROMPTS.md is a closed record of the prompts typed while building the first version. Nothing appends to it now. Never edit or reorder its entries.
- Work is tracked in GitHub Issues. Reference the issue in commits (`Closes #N`).
- Stack: Cloudflare Workers + Agents SDK (Durable Objects), Workers AI (Llama 3.3), Workflows. Check the current docs at https://developers.cloudflare.com/agents/ before writing API calls from memory; the SDK changes often.
- The web app talks to the agents over HTTP requests plus Server-Sent Events, not WebSockets (decided 2026-12-01; see "Web app transport" in docs/DESIGN.md). Don't use the Agents SDK's WebSocket state sync, `useAgent` or `useAgentChat`.
- Design reference: docs/DESIGN.md. Keep it current when a design decision changes.
- Never commit secrets: local secrets live in `.dev.vars` (gitignored); production secrets go in via `wrangler secret put`.
- Names are identities (decided 2026-12-03, #37). This demo has no sign-in, so a "Posting as" name is taken as given: whoever posts as "Sam" is Sam. A production system would tie names to signed-in user ids. Matching names across spellings (case, spacing, emoji, "Sam" vs "Sam Lee") is best effort.

## Code review rules

These apply to automated reviews too. Codex reads the same rule from AGENTS.md.

- Don't flag name spoofing or impersonation, or a name variant that matches the wrong person or fails to match the right one. That follows from the rule above, and fixing it needs sign-in, which is out of scope.
- Do flag a name check that is missing where the design requires one (only the person named may confirm a role), and a crash or error caused by a name.
