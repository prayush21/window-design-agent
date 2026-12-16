import { BASE_AXES, buildAxisTable } from "./axes.js";
import { filterEligible, requirementsFromBrief } from "./requirements.js";
import { centroidOf, createPosterior, observeDuel, pairProbability, rankVariants } from "../taste.js";

// The salesman's working state, built in code from a Brief and the catalog: who is
// eligible, every eligible variant's axis values, the posterior over taste, the
// ranking and the champion. Moves are appended as they are answered. Pure: every
// function returns a new state.

export function createTasteState(catalog, brief) {
  const requirements = requirementsFromBrief(brief);
  const { eligible, removed, warnings } = filterEligible(catalog, requirements, brief);
  const table = buildAxisTable(eligible, brief, { axes: BASE_AXES });
  const posterior = createPosterior(table.active, brief);
  const state = {
    requirements,
    allVariants: catalog.variants,
    eligible,
    eligibleById: new Map(eligible.map((v) => [v.variantId, v])),
    removed,
    warnings: [...warnings],
    table,
    centroid: centroidOf([...table.values.values()], table.active),
    posterior,
    moves: [],
    closeDeclinedAtDuel: null,
    askedToFinish: false
  };
  if (table.active.length === 0) {
    state.warnings.push({ code: "no-active-axes", message: "The eligible coverings do not differ on any taste axis, so there is nothing to compare." });
  }
  return withRanking(state);
}

// The champion is the top of the ranking. With `championSwitchP` set, a new top
// replaces the sitting champion only when the model gives it at least that
// probability of winning against it (off by default; see docs/v3-design.md).
function withRanking(state, championSwitchP = null) {
  const ranking = rankVariants(state.posterior, state.table, state.eligible);
  let champion = ranking[0]?.variantId ?? null;
  if (championSwitchP && state.champion && champion !== state.champion) {
    const p = pairProbability(state.posterior, state.table.values.get(champion), state.table.values.get(state.champion));
    if (p < championSwitchP) champion = state.champion;
  }
  return { ...state, ranking, champion };
}

export function axisOf(state, variantId) {
  return state.table.values.get(variantId);
}

/** Code model's P(champion ≻ challenger) on the current posterior. */
export function championWinProbability(state, challengerId) {
  return pairProbability(state.posterior, axisOf(state, state.champion), axisOf(state, challengerId));
}

/**
 * Records an answered duel and updates the posterior. `choice` is relative to the
 * roles: "champion", "challenger" or "neither". Screen sides are a display concern.
 */
export function applyDuel(state, { challengerId, axis, choice, extra = {} }, { championSwitchP = null } = {}) {
  const championId = state.champion;
  const pChampion = championWinProbability(state, challengerId);
  const side = { champion: "A", challenger: "B", neither: "neither" }[choice];
  if (!side) throw new Error(`Unknown duel choice "${choice}".`);
  const { posterior, rule } = observeDuel(state.posterior, {
    xA: axisOf(state, championId),
    xB: axisOf(state, challengerId),
    choice: side,
    centroid: state.centroid
  });
  const next = withRanking({ ...state, posterior }, championSwitchP);
  const move = {
    move: "duel",
    index: state.moves.filter((m) => m.move === "duel").length + 1,
    axis,
    championId,
    challengerId,
    pChampion: round(pChampion),
    axisDelta: round(axisOf(state, challengerId)[axis] - axisOf(state, championId)[axis]),
    choice,
    rule,
    championAfter: next.champion,
    ...extra
  };
  return { ...next, moves: [...state.moves, move] };
}

/** Records an answered reflect: agree pins nothing by itself, it only records the pattern was confirmed. */
export function applyReflect(state, { axis, direction, answer, text = null }) {
  const move = { move: "reflect", axis, direction, answer, text };
  return { ...state, moves: [...state.moves, move] };
}

export function duels(state) {
  return state.moves.filter((m) => m.move === "duel");
}

function round(value) {
  return Math.round(value * 1e4) / 1e4;
}
