import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bulkArgs, uploadSecrets, urlProblem, urlWorkerProblem, workerNameFrom } from "./setup-channels.mjs";

test("reads the Worker's name from JSONC with comments", () => {
  const text = `/** c */ {
    // "name": "wrong",
    "name": "incident-guide", /* "x": "//y" */
    "url": "https://a.b/c", "list": [1,],
  }`;
  assert.equal(workerNameFrom(text), "incident-guide");
  assert.equal(workerNameFrom("{}"), "");
  assert.equal(workerNameFrom("nope"), "");
});

test("checks a workers.dev address against the Worker's name", () => {
  assert.equal(urlWorkerProblem("https://incident-guide.jmdiaz.workers.dev", "incident-guide"), "");
  const bad = urlWorkerProblem("https://incident-guide.jmdiaz.workers.dev", "cf-ai-incident-guide");
  assert.match(bad, /names the Worker cf-ai-incident-guide/);
  assert.match(bad, /out of date/);
  assert.equal(urlWorkerProblem("https://incidents.example.com", "incident-guide"), "");
  assert.equal(urlWorkerProblem("https://abc.trycloudflare.com", "incident-guide"), "");
});

test("aims wrangler secret bulk at the named Worker", () => {
  assert.deepEqual(bulkArgs("incident-guide"), ["secret", "bulk", "--name", "incident-guide"]);
});

test("the repo's own wrangler.jsonc names incident-guide", () => {
  const text = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  assert.equal(workerNameFrom(text), "incident-guide");
});

test("checks the URL's host with a port, capitals and a trailing dot", () => {
  assert.equal(urlWorkerProblem("https://Incident-Guide.JMDiaz.Workers.dev:8443", "incident-guide"), "");
  assert.equal(urlWorkerProblem("https://incident-guide.jmdiaz.workers.dev.", "incident-guide"), "");
  assert.match(urlWorkerProblem("https://old.jmdiaz.workers.dev.", "incident-guide"), /is the Worker old/);
  assert.match(urlWorkerProblem("https://OLD.jmdiaz.workers.dev:443", "incident-guide"), /is the Worker old/);
});

test("refuses an address that isn't an http or https URL", () => {
  assert.equal(urlProblem("https://a.example.com"), "");
  assert.equal(urlProblem("http://localhost:8787"), "");
  assert.match(urlProblem("not a url"), /isn't a valid address/);
  assert.match(urlProblem("ftp://a.example.com"), /http or https/);
});

test("uploadSecrets runs wrangler with --name and pipes the secrets in", async () => {
  const dir = mkdtempSync(join(tmpdir(), "setup-channels-"));
  // If uploadSecrets ever ignored the fake and ran the real Wrangler, this dummy token stops it at
  // sign-in, and the made-up Worker and setting names keep it away from anything real.
  const token = process.env.CLOUDFLARE_API_TOKEN;
  process.env.CLOUDFLARE_API_TOKEN = "not-a-real-token";
  try {
    const record = join(dir, "record.json");
    const fake = join(dir, "fake-wrangler.mjs");
    writeFileSync(
      fake,
      `import { writeFileSync } from "node:fs";
let body = "";
process.stdin.on("data", (chunk) => (body += chunk));
process.stdin.on("end", () => writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), body })));
`,
    );
    const secrets = { TEST_ONLY_A: "a".repeat(32), TEST_ONLY_B: "https://x.example" };
    assert.equal(await uploadSecrets(secrets, "setup-channels-test-only", fake), true);
    const { argv, body } = JSON.parse(readFileSync(record, "utf8"));
    assert.deepEqual(argv, ["secret", "bulk", "--name", "setup-channels-test-only"]);
    assert.deepEqual(JSON.parse(body), secrets);
  } finally {
    if (token === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
    else process.env.CLOUDFLARE_API_TOKEN = token;
    rmSync(dir, { recursive: true, force: true });
  }
});
