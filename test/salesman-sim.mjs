import { decideNextMove } from "../src/v2/policies/next-move.js";
import { applyDuel, applyReflect, axisOf, duels } from "../src/v2/salesman/state.js";
import { expectedUtility } from "../src/v2/taste.js";
import { spearman } from "./salesman-helpers.mjs";

// A simulated person with a hidden taste vector, answering the code policy's moves.
// Deterministic by default (always picks the higher true utility); with `noise` and
// a seeded `random`, picks by the Bradley-Terry probability instead.

export const PERSONAS = {
  "warm-soft": { warmth: 1.5, form: -1.2, light: 0, depth: 0, presence: 0 },
  "cool-crisp-light": { warmth: -1, form: 1.2, depth: -1, light: 0, presence: 0 },
  "dark-dramatic": { depth: 1.5, presence: 1, light: 0.5, warmth: 0, form: 0 },
  "airy-blend": { light: -1.5, presence: -1, depth: -0.5, warmth: 0, form: 0 },
  "private-warm": { light: 1.2, warmth: 0.8, form: 0.4, depth: 0, presence: 0 },
  "mixed": { light: -0.6, form: 0.8, warmth: 0.5, depth: -0.7, presence: 0.4 }
};

export function trueUtility(w, x) {
  return Object.keys(w).reduce((sum, axis) => sum + (w[axis] || 0) * (x[axis] ?? 0), 0);
}

export function simulate(state, w, settings, { random = null, maxMoves = 20 } = {}) {
  let s = state;
  const log = [];
  for (let i = 0; i < maxMoves; i += 1) {
    const move = decideNextMove(s, settings);
    log.push(move);
    if (move.decision === "close") break;
    if (move.decision === "reflect") {
      s = applyReflect(s, { axis: move.axis, direction: move.direction, answer: "agree" });
      continue;
    }
    const uc = trueUtility(w, axisOf(s, s.champion));
    const uh = trueUtility(w, axisOf(s, move.challengerId));
    let choice;
    if (random) choice = random() < 1 / (1 + Math.exp(-(uh - uc))) ? "challenger" : "champion";
    else choice = uh > uc ? "challenger" : "champion";
    s = applyDuel(s, { challengerId: move.challengerId, axis: move.axis, choice }, settings);
  }
  return { state: s, log, duels: duels(s).length };
}

/** Rank correlation between the hidden utilities and the posterior's expected utilities over the eligible set. */
export function recovery(state, w) {
  const rows = state.eligible.map((v) => axisOf(state, v.variantId));
  return spearman(rows.map((x) => trueUtility(w, x)), rows.map((x) => expectedUtility(state.posterior, x)));
}
