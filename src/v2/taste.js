import { TASTE_AXES, vector } from "./salesman/axes.js";

// The taste model for the salesman mode. Pure functions, no randomness.
//
// Utility u(v) = w · x(v) over the active axes. Pairwise choices follow
// Bradley-Terry: P(A ≻ B) = σ(w · (x_A − x_B)). The posterior over w is a diagonal
// Gaussian, updated one comparison at a time with a diagonal Laplace step
// (Chapelle & Li 2011, "An empirical evaluation of Thompson sampling", alg. 3):
// the new mean is the MAP under the old Gaussian as prior, the new precision adds
// p(1 − p)·d_i² on each axis.

const NEWTON_STEPS = 25;
const NEWTON_TOL = 1e-10;

/** The prior, seeded from what the Brief states. `axes` are the active axes, in order. */
export function createPosterior(axes, brief) {
  const { default: base, stated, glareHigh } = TASTE_AXES.priors;
  const mean = axes.map(() => base.mean);
  const variance = axes.map(() => base.variance);
  const seeds = [];
  const seed = (axis, m, v, cause) => {
    const i = axes.indexOf(axis);
    if (i < 0) return;
    mean[i] = m;
    variance[i] = v;
    seeds.push({ axis, mean: m, variance: v, cause });
  };

  const warmth = brief.preferences.warmth;
  if (warmth.source === "stated" && warmth.value === "warm") seed("warmth", stated.mean, stated.variance, "stated: warmer");
  if (warmth.source === "stated" && warmth.value === "cool") seed("warmth", -stated.mean, stated.variance, "stated: cooler");
  const lightness = brief.preferences.lightness;
  if (lightness.source === "stated" && lightness.value === "lighter") seed("depth", -stated.mean, stated.variance, "stated: lighter");
  if (lightness.source === "stated" && lightness.value === "darker") seed("depth", stated.mean, stated.variance, "stated: darker");
  if (brief.needs.glare.value === "high") seed("light", glareHigh.mean, glareHigh.variance, `${brief.needs.glare.source}: glare high`);

  return { axes: [...axes], mean, variance, stated: seeds.map((s) => s.axis), seeds, comparisons: 0 };
}

/** The person set an axis directly (dragged its band): it becomes stated and pinned. */
export function setStated(posterior, axis, value) {
  const i = posterior.axes.indexOf(axis);
  if (i < 0) return posterior;
  const next = clone(posterior);
  next.mean[i] = Math.max(-1, Math.min(1, value));
  next.variance[i] = TASTE_AXES.priors.stated.variance;
  if (!next.stated.includes(axis)) next.stated.push(axis);
  next.seeds.push({ axis, mean: next.mean[i], variance: next.variance[i], cause: "drag" });
  return next;
}

/**
 * One comparison: the winner's axis vector minus the loser's (d), with a weight
 * (1 for a pick, 0.5 for each half of a "neither").
 */
export function updateComparison(posterior, d, weight = 1) {
  const m = posterior.mean;
  const q = posterior.variance.map((v) => 1 / v);
  let w = [...m];

  // Newton on f(w) = ½ Σ q_i (w_i − m_i)² − weight·log σ(w·d).
  // Hessian H = diag(q) + weight·p(1−p)·d dᵀ, inverted with Sherman-Morrison.
  for (let step = 0; step < NEWTON_STEPS; step += 1) {
    const p = sigmoid(dot(w, d));
    const grad = w.map((wi, i) => q[i] * (wi - m[i]) - weight * (1 - p) * d[i]);
    const c = weight * p * (1 - p);
    const Dinv = q.map((qi) => 1 / qi);
    const Dg = grad.map((g, i) => Dinv[i] * g);
    const Dd = d.map((di, i) => Dinv[i] * di);
    const denom = 1 + c * dot(d, Dd);
    const coef = (c * dot(d, Dg)) / denom;
    const delta = Dg.map((v, i) => v - coef * Dd[i]);
    w = w.map((wi, i) => wi - delta[i]);
    if (Math.max(...delta.map(Math.abs)) < NEWTON_TOL) break;
  }

  const p = sigmoid(dot(w, d));
  const next = clone(posterior);
  next.mean = w.map(round);
  next.variance = q.map((qi, i) => round(1 / (qi + weight * p * (1 - p) * d[i] ** 2)));
  next.comparisons += 1;
  return next;
}

/**
 * Applies a duel answer. choice is "A" or "B" (the picked side) or "neither".
 * "neither": both shown items lose against the eligible set's centroid, each at half
 * weight. Returns the new posterior and the rule used (recorded in the move).
 */
export function observeDuel(posterior, { xA, xB, choice, centroid }) {
  const a = vector(xA, posterior.axes);
  const b = vector(xB, posterior.axes);
  if (choice === "A") return { posterior: updateComparison(posterior, sub(a, b)), rule: "bt-pick" };
  if (choice === "B") return { posterior: updateComparison(posterior, sub(b, a)), rule: "bt-pick" };
  if (choice === "neither") {
    const c = vector(centroid, posterior.axes);
    let next = updateComparison(posterior, sub(c, a), 0.5);
    next = updateComparison(next, sub(c, b), 0.5);
    return { posterior: next, rule: "neither-vs-centroid-half-weight" };
  }
  throw new Error(`Unknown duel choice "${choice}".`);
}

export function expectedUtility(posterior, x) {
  return dot(posterior.mean, vector(x, posterior.axes));
}

/** P(A ≻ B) under the posterior (probit approximation of the logistic-Gaussian integral). */
export function pairProbability(posterior, xA, xB) {
  const d = sub(vector(xA, posterior.axes), vector(xB, posterior.axes));
  const { mu, s2 } = projection(posterior, d);
  return sigmoid(mu / Math.sqrt(1 + (Math.PI * s2) / 8));
}

/**
 * Expected information gain about w from asking A vs B (mutual information between
 * the answer and w), by quadrature over z = w·d ~ N(μ, s²).
 */
export function expectedInformationGain(posterior, xA, xB) {
  const d = sub(vector(xA, posterior.axes), vector(xB, posterior.axes));
  const { mu, s2 } = projection(posterior, d);
  const s = Math.sqrt(s2);
  let pBar = 0;
  let condH = 0;
  let total = 0;
  for (let t = -6; t <= 6 + 1e-9; t += 0.1) {
    const weight = Math.exp(-(t * t) / 2);
    const p = sigmoid(mu + s * t);
    pBar += weight * p;
    condH += weight * entropy(p);
    total += weight;
  }
  return Math.max(0, entropy(pBar / total) - condH / total);
}

/** The mean axis vector of a set of axis rows. */
export function centroidOf(rows, axes) {
  const c = Object.fromEntries(axes.map((axis) => [axis, 0]));
  for (const x of rows) for (const axis of axes) c[axis] += x[axis] / rows.length;
  return c;
}

/**
 * All eligible variants ranked by expected utility. Ties (e.g. a flat prior) break
 * towards the centre of the eligible set, then by variant ID, so the opening
 * champion is a middle-of-the-road pick with room to move in every direction.
 */
export function rankVariants(posterior, table, variants) {
  const rows = variants.filter((v) => table.values.has(v.variantId));
  const centroid = centroidOf(rows.map((v) => table.values.get(v.variantId)), posterior.axes);
  return rows
    .map((v) => {
      const x = table.values.get(v.variantId);
      return {
        variantId: v.variantId,
        productId: v.productId,
        utility: round(expectedUtility(posterior, x)),
        centrality: round(Math.hypot(...posterior.axes.map((axis) => x[axis] - centroid[axis])))
      };
    })
    .sort((a, b) => b.utility - a.utility || a.centrality - b.centrality || a.variantId.localeCompare(b.variantId));
}

/** One band per axis for the UI: posterior mean and sd, and whether it was stated. */
export function axisBands(posterior) {
  return posterior.axes.map((axis, i) => ({
    axis,
    mean: round(posterior.mean[i]),
    sd: round(Math.sqrt(posterior.variance[i])),
    stated: posterior.stated.includes(axis)
  }));
}

export function axisSd(posterior, axis) {
  const i = posterior.axes.indexOf(axis);
  return i < 0 ? 0 : Math.sqrt(posterior.variance[i]);
}

function projection(posterior, d) {
  return {
    mu: dot(posterior.mean, d),
    s2: posterior.variance.reduce((sum, v, i) => sum + v * d[i] ** 2, 0)
  };
}

function clone(posterior) {
  return { ...posterior, axes: [...posterior.axes], mean: [...posterior.mean], variance: [...posterior.variance], stated: [...posterior.stated], seeds: [...posterior.seeds] };
}

function entropy(p) {
  if (p <= 0 || p >= 1) return 0;
  return -(p * Math.log2(p) + (1 - p) * Math.log2(1 - p));
}

export function sigmoid(z) {
  return 1 / (1 + Math.exp(-z));
}

function dot(a, b) {
  return a.reduce((sum, v, i) => sum + v * b[i], 0);
}

function sub(a, b) {
  return a.map((v, i) => v - b[i]);
}

function round(value) {
  return Math.round(value * 1e6) / 1e6;
}
