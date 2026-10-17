import assert from "node:assert/strict";
import { test } from "node:test";
import { isBorderline, medianScores, verdictFromScores } from "../src/v2/stages/critique.js";

// The verdict is computed from the scores, so every provider and model is held to one rule.
// Cases are live Gemini 3.1 Pro critiques of fixed renders (uploaded_room, 16 Oct 2026).

test("installed is advisory: the flip-prone renders get one verdict", () => {
  // d2 White Roman: the model said ACCEPT 5 times and REVISE twice on the same image.
  assert.equal(verdictFromScores({ harmony: 4, intent: 4, roomFit: 4, installed: 2 }), "ACCEPT");
  assert.equal(verdictFromScores({ harmony: 5, intent: 5, roomFit: 4, installed: 4 }), "ACCEPT");
  // d1 Light Greige: the model said REVISE on scores that all met the threshold.
  assert.equal(verdictFromScores({ harmony: 4, intent: 4, roomFit: 3, installed: 3 }), "ACCEPT");
});

test("a gating score below the threshold revises; a 1 drops", () => {
  assert.equal(verdictFromScores({ harmony: 3, intent: 2, roomFit: 2, installed: 3 }), "REVISE");
  assert.equal(verdictFromScores({ harmony: 3, intent: 1, roomFit: 3, installed: 4 }), "DROP");
});

test("advisory scores and thresholds are configurable", () => {
  const scores = { harmony: 4, intent: 4, roomFit: 4, installed: 2 };
  assert.equal(verdictFromScores(scores, { advisory: [] }), "REVISE");
  assert.equal(verdictFromScores(scores, { threshold: 5 }), "REVISE");
});

test("borderline means one gating score could cross the threshold", () => {
  assert.equal(isBorderline({ harmony: 4, intent: 4, roomFit: 3, installed: 1 }), true);
  assert.equal(isBorderline({ harmony: 4, intent: 2, roomFit: 4, installed: 5 }), true);
  assert.equal(isBorderline({ harmony: 4, intent: 4, roomFit: 4, installed: 1 }), false);
  assert.equal(isBorderline({ harmony: 3, intent: 1, roomFit: 2, installed: 3 }), false);
});

test("median of samples is per criterion", () => {
  const m = medianScores([
    { harmony: 4, intent: 4, roomFit: 3, installed: 2 },
    { harmony: 4, intent: 5, roomFit: 4, installed: 4 },
    { harmony: 3, intent: 4, roomFit: 4, installed: 3 }
  ]);
  assert.deepEqual(m, { harmony: 4, intent: 4, roomFit: 4, installed: 3 });
});

test("noise summary: flip rate is the chance two runs disagree", async () => {
  const { summarize } = await import("../src/eval/critique-noise.js");
  const s = { harmony: 4, intent: 4, roomFit: 4, installed: 2 };
  const low = { harmony: 4, intent: 2, roomFit: 4, installed: 4 };
  const report = summarize(
    [{ label: "r", runs: [{ scores: s, modelVerdict: "ACCEPT" }, { scores: s, modelVerdict: "REVISE" }, { scores: low, modelVerdict: "REVISE" }, { scores: s, modelVerdict: "ACCEPT" }] }],
    { threshold: 3, dropAt: 1, advisory: ["installed"] }
  );
  assert.equal(report.rows[0].flipModel, 0.5);
  assert.equal(report.rows[0].flipCode, 1 - (0.75 ** 2 + 0.25 ** 2));
});
