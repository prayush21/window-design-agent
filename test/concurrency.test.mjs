import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeGenerators, runLimited } from "../src/v2/concurrent.js";
import { callProvider } from "../src/providers.js";
import { runSession } from "../src/v2/engine.js";
import { evalRooms, newSession, testConfig } from "./helpers.mjs";

const signature = (s) => ({
  proposals: s.proposals.map((p) => `${p.proposalId}:${p.visual.variantId}:${p.status}`),
  renders: s.renders.map((r) => r.proposalId),
  critiques: s.critiques.map((c) => c.proposalId),
  presented: s.presentation?.items.map((i) => `${i.proposalId}:${i.status}`) ?? null,
  rendersUsed: s.budget.rendersUsed
});

test("mergeGenerators interleaves events and returns values in input order", async () => {
  const slow = async function* () { await new Promise((r) => setTimeout(r, 30)); yield "a"; return 1; };
  const fast = async function* () { yield "b"; return 2; };
  const seen = [];
  const gen = mergeGenerators([slow(), fast()]);
  let step;
  while (!(step = await gen.next()).done) seen.push(step.value);
  assert.deepEqual(seen, ["b", "a"]);
  assert.deepEqual(step.value, [1, 2]);
});

test("mergeGenerators waits for the others before rethrowing", async () => {
  let finished = false;
  const bad = async function* () { throw new Error("boom"); };
  const ok = async function* () { await new Promise((r) => setTimeout(r, 20)); finished = true; return 1; };
  await assert.rejects(async () => { for await (const _ of mergeGenerators([bad(), ok()])); }, /boom/);
  assert.equal(finished, true);
});

test("runLimited with limit 1 is sequential", async () => {
  const order = [];
  const make = (n) => (async function* () { order.push(`s${n}`); await new Promise((r) => setTimeout(r, 5)); order.push(`e${n}`); return n; })();
  const g = runLimited([1, 2], 1, make);
  while (!(await g.next()).done);
  assert.deepEqual(order, ["s1", "e1", "s2", "e2"]);
});

for (const orchestrator of ["workflow", "agent"]) {
  test(`${orchestrator}: concurrency 3 gives the same session as sequential on every fixture room`, async () => {
    for (const room of evalRooms()) {
      const seq = newSession(room);
      const par = newSession(room);
      await runSession(seq, { config: testConfig(), orchestrator });
      await runSession(par, { config: testConfig({ concurrency: { directions: 3 } }), orchestrator });
      assert.deepEqual(signature(par), signature(seq), room.id);
    }
  });
}

test("thinkingBudget is sent to Gemini only when configured", async () => {
  const bodies = [];
  const realFetch = globalThis.fetch;
  process.env.GEMINI_API_KEY = "test-key";
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "{}" }] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, thoughtsTokenCount: 7, totalTokenCount: 19 } }));
  };
  try {
    const blocks = [{ type: "text", text: "hi" }];
    const a = await callProvider({ provider: "gemini", model: "gemini-2.5-flash", blocks });
    const b = await callProvider({ provider: "gemini", model: "gemini-2.5-flash", blocks, thinkingBudget: 0 });
    assert.equal(bodies[0].generationConfig.thinkingConfig, undefined);
    assert.deepEqual(bodies[1].generationConfig.thinkingConfig, { thinkingBudget: 0 });
    assert.equal(b.usage.thoughtsTokens, 7);
    assert.ok(a.usage);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("agent: one turn with compose/render/critique for every direction runs them together and completes", async () => {
  const { replayBrain } = await import("../src/v2/agent/brains.js");
  const config = testConfig({ concurrency: { directions: 3 } });
  const session = newSession(evalRooms().find((r) => r.id === "uploaded_room"));
  const ids = ["d1", "d2", "d3"];
  const per = (name, key, fn) => ({ calls: ids.map((d) => ({ name, args: { [key]: fn(d) } })) });
  const turns = [
    { calls: [{ name: "perceive_room" }, { name: "write_brief" }, { name: "plan_directions" }] },
    per("retrieve_products", "directionId", (d) => d),
    per("compose_proposal", "directionId", (d) => d),
    per("render_proposal", "proposalId", (d) => `r1-${d}-a1`),
    per("critique_render", "proposalId", (d) => `r1-${d}-a1`),
    { calls: ids.map((d) => ({ name: "decide_proposal", args: { proposalId: `r1-${d}-a1`, decision: "keep-unreviewed", reason: "test" } })) },
    { calls: [{ name: "present_to_user" }] }
  ];
  const { traceFile } = await runSession(session, { config, orchestrator: "agent", agentBrain: replayBrain(turns) });
  const results = JSON.parse((await import("node:fs")).readFileSync(traceFile, "utf8")).stages.filter((s) => s.stage === "agent").map((s) => s.output.results);
  assert.ok(results.slice(1, 5).every((r) => r.length === 3 && r.every((x) => x.ok)), JSON.stringify(results));
  assert.equal(session.proposals.length, 3);
  assert.equal(session.renders.length, 3);
  assert.equal(session.cursor.next, "await-reaction");
});
