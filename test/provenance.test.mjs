import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { runSession } from "../src/v2/engine.js";
import { catalogFingerprint, testerInfo } from "../src/v2/provenance.js";
import { evalRooms, newSession, testCatalog, testConfig } from "./helpers.mjs";

const readTrace = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

test("every run stamps build, prompt hash, catalog and tester into the trace", async () => {
  const config = testConfig();
  const [room] = evalRooms();
  const session = newSession(room);
  const tester = testerInfo({ headers: { "user-agent": "test-browser" } }, { tester: { id: "abc-123", label: "P07" } });
  const { traceFile } = await runSession(session, { config, tester });
  const trace = readTrace(traceFile);

  assert.equal(trace.traceSchemaErrors, undefined, JSON.stringify(trace.traceSchemaErrors));
  const [run] = trace.provenance.runs;
  assert.equal(trace.provenance.runs.length, 1);
  assert.deepEqual(trace.provenance.tester, { id: "abc-123", label: "P07", owner: false, userAgent: "test-browser" });
  assert.match(run.build.gitSha, /^[0-9a-f]{40}$/);
  assert.equal(typeof run.build.dirty, "boolean");
  assert.match(run.prompts, /^[0-9a-f]{12}$/);
  assert.ok(Object.keys(trace.provenance.promptFiles).some((f) => f.startsWith("src/v2/stages/")));
  assert.ok(run.catalog.variants > 0 && /^[0-9a-f]{12}$/.test(run.catalog.sha));

  // Every model call records which exact request it sent.
  const llmAttempts = trace.stages.filter((s) => s.kind === "llm" && !s.cached).flatMap((s) => s.attempts).filter((a) => a.provider);
  assert.ok(llmAttempts.length > 0);
  for (const attempt of llmAttempts) assert.match(attempt.requestHash, /^[0-9a-f]{16}$/);
});

test("a reaction is a second run in the same trace; a missing tester is recorded as null", async () => {
  const config = testConfig();
  const [room] = evalRooms();
  const session = newSession(room);
  await runSession(session, { config, tester: testerInfo(null, { tester: { id: "first" } }) });
  const proposalId = session.presentation.items[0].proposalId;
  session.pendingReaction = { kind: "pick", proposalId };
  const { traceFile } = await runSession(session, { config });
  const trace = readTrace(traceFile);

  assert.equal(trace.provenance.runs.length, 2);
  assert.equal(trace.provenance.tester.id, "first");
  assert.equal(trace.provenance.runs[1].tester, null);
  assert.equal(trace.traceSchemaErrors, undefined);
});

test("tester IDs are sanitised; nothing that is not a short token is kept", () => {
  const info = testerInfo({ headers: {} }, { tester: { id: "<script>", label: "x".repeat(65) } }, { owner: true });
  assert.deepEqual(info, { id: null, label: null, owner: true, userAgent: null });
});

test("the catalog fingerprint is stable across loads", async () => {
  const config = testConfig();
  const index = await testCatalog(config);
  const a = catalogFingerprint(index, "/x/My Catalog");
  const b = catalogFingerprint({ products: index.products, variants: new Map([...index.variants].reverse()) }, "/y/My Catalog");
  assert.equal(a.sha, b.sha);
  assert.equal(a.name, "My Catalog");
});
