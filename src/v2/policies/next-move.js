import { checkClose, checkDuel } from "../salesman/duel-rules.js";
import { pendingReflect, readiness } from "../salesman/convergence.js";
import { axisOf, duels } from "../salesman/state.js";
import { axisSd, expectedInformationGain } from "../taste.js";

// The salesman's code policy: the next move on a given state. It is the scripted
// brain in mock and baseline mode, and its choice is recorded next to every move the
// live agent makes (policyWouldDecide). Pure and deterministic.
//
//   close    convergence fired (and a declined close is not too recent), or no
//            valid experiment is left
//   reflect  a pattern on an unstated axis is ready to name
//   duel     the axis with the largest posterior sd × relevance (the eligible set's
//            spread on it) that has a valid challenger; among those, the challenger
//            with the largest expected information gain about w

export function decideNextMove(state, settings) {
  const ready = readiness(state, settings);
  const count = duels(state).length;
  const declinedRecently = state.closeDeclinedAtDuel !== null && count - state.closeDeclinedAtDuel < settings.reofferCloseAfter;
  if (ready.ready && (!declinedRecently || ready.reason === "duel-cap")) {
    return { decision: "close", reason: `ready: ${ready.reason}`, ready: ready.reason };
  }
  if (state.askedToFinish) return { decision: "close", reason: "the person asked to finish", ready: "asked" };

  const reflect = pendingReflect(state, settings);
  if (reflect) {
    return { decision: "reflect", reason: `${reflect.count} consistent picks towards ${reflect.direction} on ${reflect.axis}`, ...reflect };
  }

  const duel = bestDuel(state, settings);
  if (duel) return { decision: "duel", ...duel };

  const close = checkClose(state, settings, { exhausted: true });
  return { decision: "close", reason: "no valid experiment left", ready: "exhausted", allowed: close.ok };
}

/** Axes in the order the policy would test them. */
export function axisPriority(state) {
  return state.posterior.axes
    .map((axis) => ({ axis, sd: axisSd(state.posterior, axis), relevance: state.table.spread[axis] }))
    .map((entry) => ({ ...entry, score: round(entry.sd * entry.relevance) }))
    .sort((a, b) => b.score - a.score || a.axis.localeCompare(b.axis));
}

/** The best valid duel, or null. Also reports how many challengers each axis had. */
export function bestDuel(state, settings) {
  const tried = [];
  for (const { axis, score } of axisPriority(state)) {
    let best = null;
    let valid = 0;
    for (const variant of state.eligible) {
      const check = checkDuel(state, { challengerId: variant.variantId, axis }, settings);
      if (!check.ok) continue;
      valid += 1;
      const eig = expectedInformationGain(state.posterior, axisOf(state, state.champion), axisOf(state, variant.variantId));
      if (!best || eig > best.eig + 1e-12 || (Math.abs(eig - best.eig) <= 1e-12 && variant.variantId < best.challengerId)) {
        best = { challengerId: variant.variantId, eig, pChallenger: check.pChallenger };
      }
    }
    tried.push({ axis, score, valid });
    if (best) {
      return {
        axis,
        challengerId: best.challengerId,
        eig: round(best.eig),
        pChallenger: best.pChallenger,
        reason: `test ${axis} (sd × relevance ${score}); challenger maximises information gain (${round(best.eig)} bits) among ${valid} valid`,
        tried
      };
    }
  }
  return null;
}

function round(value) {
  return Math.round(value * 1e4) / 1e4;
}
