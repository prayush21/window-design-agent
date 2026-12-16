import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { geminiBrain, replayBrain } from "../src/v2/agent/brains.js";
import { TOOLS } from "../src/v2/agent/tools.js";
import { resolvePath } from "../src/v2/config.js";
import { runSession } from "../src/v2/engine.js";
import { createProviders, LiveCallRefusedError } from "../src/v2/providers.js";
import { validate } from "../src/v2/schemas/index.js";
import { evalRooms, newSession, testConfig } from "./helpers.mjs";

// The agent orchestrator, offline. In mock mode its brain is scripted to make the
// workflow's choices through the tools, so the first check is that it reproduces the
// workflow exactly; the rest check the tools' guardrails with replayed turns.
const config = testConfig();
const room = (id) => evalRooms().find((r) => r.id === id);
const readTrace = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const signature = (session) => ({
  proposals: session.proposals.map((p) => `${p.proposalId}:${p.visual.variantId}:${p.functional?.variantId ?? "-"}:${p.status}`),
  presented: session.presentation?.items.map((i) => `${i.proposalId}:${i.status}`) ?? null,
  rendersUsed: session.budget.rendersUsed,
  round: session.round,
  cursor: session.cursor.next
});

async function both(id, reactions = []) {
  const workflow = newSession(room(id));
  const agent = newSession(room(id));
  await runSession(workflow, { config });
  let { traceFile, events } = await runSession(agent, { config, orchestrator: "agent" });
  for (const reaction of reactions) {
    workflow.pendingReaction = structuredClone(reaction);
    agent.pendingReaction = structuredClone(reaction);
    await runSession(workflow, { config });
    ({ traceFile, events } = await runSession(agent, { config, orchestrator: "agent" }));
  }
  return { workflow, agent, trace: readTrace(traceFile), events };
}

test("scripted agent reproduces the workflow on every fixture room", async () => {
  for (const r of evalRooms()) {
    const { workflow, agent, trace, events } = await both(r.id);
    assert.deepEqual(signature(agent), signature(workflow), r.id);
    assert.deepEqual(validate("v2.trace", trace), [], r.id);
    assert.equal(trace.orchestrator, "agent");
    assert.equal(agent.orchestrator, "agent");
    // Each model turn is a stage record, with the tool results attached.
    const turns = trace.stages.filter((s) => s.stage === "agent");
    assert.equal(turns.length, events.filter((e) => e.type === "agent").length);
    assert.ok(turns.every((t) => t.output.results.every((res) => res.ok)), `${r.id}: the scripted brain makes no invalid call`);
    assert.equal(trace.totals.byStage.agent.calls, turns.length);
  }
});

test("agent decisions record what the fixed policy would have chosen", async () => {
  const { agent } = await both("living-room-window");
  const verdicts = agent.decisions.filter((d) => d.policy === "critique-verdict");
  assert.ok(verdicts.length > 0);
  for (const d of verdicts) {
    assert.equal(d.inputs.by, "agent");
    assert.equal(d.inputs.policyWouldDecide, d.decision, d.proposalId);
  }
});

test("reactions: compose re-entry, plan re-entry, a pick and a rejected reaction match the workflow", async () => {
  const warmer = await both("uploaded_room", [{ kind: "feedback", proposalId: "r1-d1-a1", text: "warmer" }]);
  assert.deepEqual(signature(warmer.agent), signature(warmer.workflow));
  const reentry = warmer.agent.decisions.find((d) => d.policy === "reaction-reentry");
  assert.equal(reentry.decision, "compose");
  assert.equal(reentry.inputs.policyWouldDecide, "compose");

  const nursery = await both("IMG_4297", [{ kind: "feedback", text: "this is a nursery" }]);
  assert.deepEqual(signature(nursery.agent), signature(nursery.workflow));
  assert.deepEqual(nursery.agent.directions, nursery.workflow.directions);

  const picked = await both("IMG_4298", [{ kind: "pick", proposalId: "does-not-exist" }, { kind: "pick", proposalId: "r1-d1-a1" }]);
  assert.deepEqual(signature(picked.agent), signature(picked.workflow));
  assert.ok(picked.agent.warnings.some((w) => w.code === "reaction-rejected"));
  assert.equal(picked.agent.cursor.next, "done");
});

test("a presented session with no reaction waiting is left alone", async () => {
  const session = newSession(room("uploaded_room"));
  await runSession(session, { config, orchestrator: "agent" });
  const before = JSON.stringify(session);
  const { events } = await runSession(session, { config, orchestrator: "agent" });
  assert.deepEqual(events.map((e) => e.type), ["done"]);
  assert.equal(JSON.stringify(session), before);
});

test("guardrails: invalid calls come back as errors the agent can recover from", async () => {
  const session = newSession(room("uploaded_room"));
  const turns = [
    { calls: [{ name: "compose_proposal", args: { directionId: "d1" } }] },
    { calls: [{ name: "perceive_room" }, { name: "write_brief" }, { name: "plan_directions" }] },
    { calls: [{ name: "compose_proposal", args: { directionId: "d1" } }] },
    { calls: [{ name: "critique_render", args: { proposalId: "r1-d1-a1" } }] },
    { calls: [{ name: "retrieve_products", args: { directionId: "d1" } }] },
    { calls: [{ name: "compose_proposal", args: { directionId: "d1" } }] },
    { calls: [{ name: "critique_render", args: { proposalId: "r1-d1-a1" } }] },
    { calls: [{ name: "decide_proposal", args: { proposalId: "r1-d1-a1", decision: "accept", reason: "looks good" } }] },
    { calls: [{ name: "compose_proposal", args: { directionId: "d1" } }] },
    { calls: [{ name: "plan_directions" }] },
    { calls: [{ name: "summon_designer" }] },
    { calls: [{ name: "render_proposal", args: { proposalId: "r1-d1-a1" } }, { name: "critique_render", args: { proposalId: "r1-d1-a1" } }] },
    { calls: [{ name: "decide_proposal", args: { proposalId: "r1-d1-a1", decision: "accept", reason: "critique accepted it" } }] },
    { calls: [{ name: "present_to_user" }, { name: "retrieve_products", args: { directionId: "d2" } }] }
  ];
  const { traceFile } = await runSession(session, { config, orchestrator: "agent", agentBrain: replayBrain(turns) });
  const results = readTrace(traceFile).stages.filter((s) => s.stage === "agent").map((s) => s.output.results);
  const errorOf = (i, j = 0) => results[i][j].error;

  assert.match(errorOf(0), /Unknown direction/);
  assert.ok(results[1].every((r) => r.ok));
  assert.match(errorOf(2), /retrieve_products first/);
  assert.match(errorOf(3), /Unknown proposal/);
  assert.match(errorOf(6), /no render yet/);
  assert.match(errorOf(7), /no critique/);
  assert.match(errorOf(8), /Compose again only after decide_proposal/);
  assert.match(errorOf(9), /already has proposals/);
  assert.match(errorOf(10), /Unknown tool/);
  assert.ok(results[11].every((r) => r.ok));
  assert.match(errorOf(13, 1), /round has ended/);

  assert.equal(session.cursor.next, "await-reaction");
  assert.deepEqual(session.presentation.items.map((i) => `${i.proposalId}:${i.status}`), ["r1-d1-a1:accepted"]);
  assert.ok(!session.warnings.some((w) => w.code === "tool-failed"), "refusals are not failures");
});

test("revisions are limited per direction", async () => {
  const session = newSession(room("living-room-window"));
  const limited = testConfig({ budget: { maxRevisionsPerDirection: 0 } });
  const turns = [
    { calls: [{ name: "perceive_room" }, { name: "write_brief" }, { name: "plan_directions" }, { name: "retrieve_products", args: { directionId: "d1" } }] },
    { calls: [{ name: "compose_proposal", args: { directionId: "d1" } }] },
    { calls: [{ name: "decide_proposal", args: { proposalId: "r1-d1-a1", decision: "revise", reason: "try another" } }] }
  ];
  const { traceFile } = await runSession(session, { config: limited, orchestrator: "agent", agentBrain: replayBrain(turns) });
  const results = readTrace(traceFile).stages.filter((s) => s.stage === "agent").map((s) => s.output.results);
  assert.match(results[2][0].error, /no revisions left/);
});

test("out of turns: whatever exists is presented, undecided proposals marked unreviewed", async () => {
  const session = newSession(room("uploaded_room"));
  const short = testConfig({ agent: { maxTurns: 3 } });
  const turns = [
    { calls: [{ name: "perceive_room" }, { name: "write_brief" }, { name: "plan_directions" }] },
    { calls: [{ name: "retrieve_products", args: { directionId: "d1" } }] },
    { calls: [{ name: "compose_proposal", args: { directionId: "d1" } }] },
    { calls: [{ name: "render_proposal", args: { proposalId: "r1-d1-a1" } }] }
  ];
  await runSession(session, { config: short, orchestrator: "agent", agentBrain: replayBrain(turns) });
  const codes = session.warnings.map((w) => w.code);
  assert.ok(codes.includes("agent-turn-limit"));
  assert.ok(codes.includes("agent-undecided"));
  assert.equal(session.budget.rendersUsed, 0, "the 4th turn never ran");
  assert.deepEqual(session.presentation.items.map((i) => `${i.proposalId}:${i.status}`), ["r1-d1-a1:unreviewed"]);
});

test("a brain that stops calling tools is stopped, visibly", async () => {
  const session = newSession(room("uploaded_room"));
  await runSession(session, { config, orchestrator: "agent", agentBrain: replayBrain([]) });
  const codes = session.warnings.map((w) => w.code);
  assert.ok(codes.includes("agent-stalled"));
  assert.ok(codes.includes("agent-nothing-to-present"));
  assert.equal(session.presentation, null);
});

test("the agent's own model is never called outside live mode", async () => {
  const providers = createProviders(config, { fixturesDir: resolvePath(config, "fixtures") });
  await assert.rejects(providers.agentTurn({ system: "", contents: [], tools: TOOLS }), LiveCallRefusedError);
});

test("the Gemini brain sends the model's parts back verbatim and answers every call in order", async () => {
  const sent = [];
  const turns = [
    {
      content: { role: "model", parts: [{ functionCall: { name: "perceive_room", args: {} }, thoughtSignature: "sig-1" }, { functionCall: { name: "write_brief", args: {} } }] },
      calls: [{ name: "perceive_room", args: {} }, { name: "write_brief", args: {} }]
    },
    { content: { role: "model", parts: [{ text: "thinking out loud" }] }, calls: [] }
  ];
  const providers = {
    async agentTurn({ contents }) {
      sent.push(structuredClone(contents));
      return { provider: "gemini", model: "test", text: null, usage: null, ...turns[sent.length - 1] };
    }
  };
  const brain = geminiBrain(providers);
  brain.start({ system: "sys", prompt: "hello", tools: TOOLS });
  await brain.next();
  brain.respond([{ name: "perceive_room", result: { ok: true } }, { name: "write_brief", result: { ok: false, error: "x" } }]);
  await brain.next();
  await brain.next().catch(() => {});

  const [, second, third] = sent;
  assert.equal(second[1].parts[0].thoughtSignature, "sig-1");
  assert.deepEqual(second[2].parts.map((p) => p.functionResponse.name), ["perceive_room", "write_brief"]);
  assert.equal(second[2].role, "user");
  // A turn without calls is followed by a nudge, so roles keep alternating.
  assert.deepEqual(third.slice(-2).map((c) => c.role), ["model", "user"]);
});

test("every tool asks for a why (or already has a reason), and reasons land in the trace", async () => {
  for (const tool of TOOLS) {
    const required = tool.parameters?.required || [];
    assert.ok(required.includes("why") || required.includes("reason"), tool.name);
    if (!tool.parameters.properties.reason) assert.equal(tool.parameters.properties.why.type, "string", tool.name);
  }
  const session = newSession(room("uploaded_room"));
  const turns = [
    { calls: [{ name: "perceive_room", args: { why: "need the room before anything else" } }] },
    { calls: [{ name: "write_brief" }] },
    { calls: [{ name: "present_to_user", args: { reason: "too early, expect refusal" } }, { name: "plan_directions", args: { why: "x" } }] }
  ];
  const { traceFile } = await runSession(session, { config, orchestrator: "agent", agentBrain: replayBrain(turns) });
  const agentTurns = readTrace(traceFile).stages.filter((s) => s.stage === "agent");
  assert.deepEqual(agentTurns[0].output.reasons, ["need the room before anything else"]);
  assert.deepEqual(agentTurns[1].output.reasons, [null]); // a missing why is recorded, not an error
  assert.ok(agentTurns[1].output.results[0].ok);
  assert.deepEqual(agentTurns[2].output.reasons, ["too early, expect refusal", "x"]);
});

test("the scripted brain records null reasons, so traces stay comparable", async () => {
  const { trace } = await both("living-room-window");
  const turns = trace.stages.filter((s) => s.stage === "agent");
  assert.ok(turns.every((s) => s.output.reasons.every((r) => r === null) || s.output.calls.some((c) => c.args.reason)));
});

test("a decision after an off-colour render records what the render policy would do", async () => {
  const session = newSession(room("living-room-window"));
  const turns = [
    { calls: [{ name: "perceive_room" }] },
    { calls: [{ name: "write_brief" }] },
    { calls: [{ name: "plan_directions" }] },
    { calls: [{ name: "retrieve_products", args: { directionId: "d3" } }] },
    { calls: [{ name: "compose_proposal", args: { directionId: "d3" } }] },
    { calls: [{ name: "render_proposal", args: { proposalId: "r1-d3-a1" } }] }, // fixture: first d3 render is magenta
    { calls: [{ name: "decide_proposal", args: { proposalId: "r1-d3-a1", decision: "keep-unreviewed", reason: "gave up early" } }] }
  ];
  await runSession(session, { config, orchestrator: "agent", agentBrain: replayBrain(turns) });
  const d = session.decisions.find((x) => x.proposalId === "r1-d3-a1");
  assert.equal(d.decision, "accept-unreviewed");
  assert.equal(d.inputs.policyStage, "render");
  assert.equal(d.inputs.policyWouldDecide, "rerender");
});

test("tool declarations use only the schema subset Gemini accepts", () => {
  const allowed = new Set(["type", "properties", "required", "enum", "items", "description"]);
  const walk = (schema, at) => {
    for (const [key, value] of Object.entries(schema)) {
      assert.ok(allowed.has(key), `${at}.${key}`);
      if (key === "properties") for (const [name, child] of Object.entries(value)) walk(child, `${at}.${name}`);
      if (key === "items") walk(value, `${at}[]`);
    }
  };
  for (const tool of TOOLS) {
    assert.match(tool.name, /^[a-z_]+$/);
    assert.ok(tool.description.length > 40, tool.name);
    if (tool.parameters) walk(tool.parameters, tool.name);
  }
});
