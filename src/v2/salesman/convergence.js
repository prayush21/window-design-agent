import { duels } from "./state.js";

// When the salesman has enough to close. Code decides; the agent may close earlier
// only when the person asked. See docs/v3-design.md, "Convergence and close".

/** The code model's call on a duel before it was answered, and whether it came true. */
export function codePrediction(duel, minP) {
  const predicted = duel.pChampion >= 0.5 ? "champion" : "challenger";
  const p = Math.max(duel.pChampion, 1 - duel.pChampion);
  return { predicted, p, hit: duel.choice === predicted, confident: p >= minP };
}

/**
 * { ready, reason }: ready when the last `streak` duels were predicted correctly
 * with P ≥ minP, or the champion has not changed for `stableTop` duels, or the duel
 * cap is reached.
 */
export function readiness(state, settings) {
  const all = duels(state);
  const { streak, minP, stableTop } = settings.ready;
  if (all.length >= settings.maxDuels) return { ready: true, reason: "duel-cap" };

  const lastStreak = all.slice(-streak);
  if (lastStreak.length === streak && lastStreak.every((d) => {
    const c = codePrediction(d, minP);
    return c.hit && c.confident;
  })) {
    return { ready: true, reason: "predicted" };
  }

  const lastStable = all.slice(-stableTop);
  if (lastStable.length === stableTop) {
    const champion = lastStable[0].championId;
    if (lastStable.every((d) => d.championId === champion && d.championAfter === champion)) return { ready: true, reason: "stable-top" };
  }
  return { ready: false, reason: null };
}

/**
 * An axis ready for a reflect: at least `reflectAfter` picks on it, all in the same
 * direction, the person never stated it, and it was not reflected on before.
 */
export function pendingReflect(state, settings) {
  const reflected = new Set(state.moves.filter((m) => m.move === "reflect").map((m) => m.axis));
  for (const axis of state.posterior.axes) {
    if (state.posterior.stated.includes(axis) || reflected.has(axis)) continue;
    const picks = duels(state).filter((d) => d.axis === axis && d.choice !== "neither");
    if (picks.length < settings.reflectAfter) continue;
    const directions = picks.map((d) => Math.sign(d.choice === "challenger" ? d.axisDelta : -d.axisDelta));
    if (directions.every((s) => s === directions[0]) && directions[0] !== 0) {
      return { axis, direction: directions[0] > 0 ? "plus" : "minus", count: picks.length };
    }
  }
  return null;
}
