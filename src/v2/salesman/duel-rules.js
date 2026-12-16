import { ineligibleReasons } from "./requirements.js";
import { axisOf, championWinProbability, duels } from "./state.js";

// The rules every duel must pass, whoever proposes it (the code policy or a model).
// The tools return a failure as { ok: false, error }; the policy only ever picks
// from challengers that pass. Thresholds come from config.salesman.duel.

/**
 * Checks a proposed duel: the champion vs `challengerId`, testing `axis`.
 * Returns { ok: true, deltas, pChallenger } or { ok: false, error, code }.
 */
export function checkDuel(state, { challengerId, axis }, settings) {
  const { duel: rules, maxDuels } = settings;
  const fail = (code, error) => ({ ok: false, code, error });
  const active = state.posterior.axes;

  if (!state.champion) return fail("no-champion", "There is no champion: nothing is eligible.");
  if (duels(state).length >= maxDuels) return fail("duel-cap", `The ${maxDuels}-duel cap is reached; close instead.`);
  if (!active.includes(axis)) return fail("axis-inactive", `Axis "${axis}" is not active here (active: ${active.join(", ") || "none"}).`);

  const challenger = state.eligibleById.get(challengerId);
  if (!challenger) {
    const variant = state.allVariants?.get(challengerId);
    const why = variant ? ineligibleReasons(variant, state.requirements).join("; ") : "not in the eligible set";
    return fail("ineligible", `${challengerId} is not eligible: ${why || "not in the eligible set"}.`);
  }
  if (challengerId === state.champion) return fail("same-item", "The challenger is the champion.");
  const champion = state.eligibleById.get(state.champion);
  if (challenger.productId === champion.productId) {
    return fail("same-product", `${challengerId} is another colour of the champion's product; show at most one variant per product.`);
  }
  const shown = duels(state).some((m) => pairKey(m.championId, m.challengerId) === pairKey(state.champion, challengerId));
  if (shown) return fail("pair-shown", `${state.champion} vs ${challengerId} was already shown.`);

  const xc = axisOf(state, state.champion);
  const xh = axisOf(state, challengerId);
  const deltas = Object.fromEntries(active.map((a) => [a, round(xh[a] - xc[a])]));
  if (Math.abs(deltas[axis]) < rules.minAxisDiff) {
    return fail("axis-too-close", `On ${axis} the two differ by ${Math.abs(deltas[axis]).toFixed(2)}; at least ${rules.minAxisDiff} is needed for an experiment.`);
  }
  const off = active.filter((a) => a !== axis && Math.abs(deltas[a]) > rules.maxOtherAxisDiff);
  if (off.length > 0) {
    return fail(
      "confounded",
      `The two also differ on ${off.map((a) => `${a} (${Math.abs(deltas[a]).toFixed(2)})`).join(", ")}; other axes must stay within ${rules.maxOtherAxisDiff}.`
    );
  }

  // No decoys: a challenger the code model already rates worse everywhere, or one it
  // gives almost no chance, only flatters the champion.
  const contributions = active.map((a, i) => state.posterior.mean[i] * deltas[a]);
  if (contributions.every((c) => c <= 1e-9) && contributions.some((c) => c < -1e-9)) {
    return fail("dominated", `${challengerId} is worse than the champion on every active axis under the current model: a decoy.`);
  }
  const pChallenger = 1 - championWinProbability(state, challengerId);
  if (pChallenger < rules.minChallengerP) {
    return fail("decoy", `The model gives ${challengerId} only ${(pChallenger * 100).toFixed(0)}% against the champion (minimum ${rules.minChallengerP * 100}%): a decoy.`);
  }
  return { ok: true, deltas, pChallenger: round(pChallenger) };
}

/** Closing early is allowed only if the person asked, or no valid experiment is left. */
export function checkClose(state, settings, { exhausted = false } = {}) {
  const count = duels(state).length;
  if (count >= settings.minDuelsBeforeClose || state.askedToFinish || exhausted) return { ok: true };
  return { ok: false, code: "close-too-early", error: `Only ${count} duel(s) so far; at least ${settings.minDuelsBeforeClose} before closing unless the person asks to finish.` };
}

export function pairKey(a, b) {
  return [a, b].sort().join("|");
}

function round(value) {
  return Math.round(value * 1e4) / 1e4;
}
