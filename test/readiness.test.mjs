import assert from "node:assert/strict";
import { test } from "node:test";
import { readiness } from "../src/eval/v2-readiness.js";

const trace = (orchestrator, { warnings = [], presented = 2, decisions = [], results = [], reactions = [] } = {}) => ({
  sessionId: `${orchestrator}-${Math.random().toString(36).slice(2, 6)}`,
  orchestrator,
  warnings,
  presentation: { items: Array.from({ length: presented }, () => ({})) },
  stages: orchestrator === "agent" ? [{ stage: "agent", output: { results } }] : [],
  decisions,
  reactions,
  totals: { costUsd: 0.5, latencyMs: 180000, renders: 5 }
});

test("workflow bar: sessions with a PERCEIVE/COMPOSE/CRITIQUE fallback do not count as clean", () => {
  const [g] = readiness([
    trace("workflow"),
    trace("workflow", { warnings: [{ code: "fallback", stage: "critique" }] }),
    trace("workflow", { warnings: [{ code: "fallback", stage: "render" }], reactions: [{ kind: "pick" }] })
  ]);
  assert.equal(g.cleanRate, 2 / 3);
  assert.deepEqual(g.fallbacks, { critique: 1 });
  assert.equal(g.picks, 1);
  assert.equal(g.bar.ready, false);
});

test("agent bar: turn limit, crashes, guardrail errors and policy agreement", () => {
  const groups = readiness([
    trace("agent", {
      results: [{ ok: true }, { ok: false }],
      decisions: [
        { decision: "accept", inputs: { by: "agent", policyWouldDecide: "accept" } },
        { decision: "drop", inputs: { by: "agent", policyWouldDecide: "revise", reason: "not fixable" } }
      ]
    }),
    trace("agent", { warnings: [{ code: "agent-turn-limit" }] }),
    trace("agent", { warnings: [{ code: "run-error" }], presented: 0 })
  ]);
  const g = groups.find((x) => x.orchestrator === "agent");
  assert.equal(g.withinTurnsRate, 1 / 3);
  assert.equal(g.crashed, 1);
  assert.equal(g.guardrailErrorsPerSession, 1 / 3);
  assert.equal(g.policyAgreement, 0.5);
  assert.equal(g.disagreements[0].policy, "revise");
  assert.equal(g.bar.ready, false);
});
