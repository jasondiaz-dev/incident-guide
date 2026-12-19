import assert from "node:assert/strict";
import { test } from "node:test";
import { bulkArgs, urlWorkerProblem, workerNameFrom } from "./setup-channels.mjs";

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
  assert.match(bad, /Pull main/);
  assert.equal(urlWorkerProblem("https://incidents.example.com", "incident-guide"), "");
  assert.equal(urlWorkerProblem("https://abc.trycloudflare.com", "incident-guide"), "");
});

test("aims wrangler secret bulk at the named Worker", () => {
  assert.deepEqual(bulkArgs("incident-guide"), ["secret", "bulk", "--name", "incident-guide"]);
});
