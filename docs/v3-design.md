# v3 design record: the salesman mode

Living record of the v3 salesman (champion vs challenger) mode. The plan is
[`v3-salesman-kickoff.md`](v3-salesman-kickoff.md); v2 itself is in [`v2-design.md`](v2-design.md),
which this mode builds on and does not change. **Assumptions to review** lists every call
made in place of asking.

## Status

| Step | State |
|---|---|
| 1. Taste core | built; green, except the recovery bar is open (see **Open: recovery**) |
| 2–7 | not started |

Catalog checksum (sorted), start of step 1 and end of step 1: `f706912b2a22bb113fd9e74ac9a20b0699511197`.

## Layout (step 1)

```
data/taste-axes.json            axis definitions, opacity classes, form map, need rules, priors; each with a `why`
src/v2/salesman/axes.js         axis values per variant (code), active axes, price-word check
src/v2/salesman/requirements.js Brief → requirements; the eligibility filter (never relaxes; warns)
src/v2/taste.js                 Bayesian Bradley-Terry model: prior, Laplace update, P(A ≻ B), EIG, ranking
src/v2/salesman/state.js        the working state: eligible set, axis table, posterior, ranking, champion, moves
src/v2/salesman/duel-rules.js   duel and close guardrails (shared by the tools and the policy)
src/v2/salesman/convergence.js  ready rules, code predictions, pending reflect
src/v2/policies/next-move.js    the code policy (scripted brain + policyWouldDecide); registered as "next-move"
config.salesman                 thresholds (duel rules, cap, ready rules, speculation cap)
test/taste.test.mjs             step 1 tests; test/salesman-sim.mjs simulated people
```

## How it works

**Requirements.** `requirementsFromBrief` takes the room type (the union of its visual and
functional categories), the needs and the colours to avoid. One covering is chosen per window,
so every `high` need must be met by that covering alone:

- blackout high → opacity class `room-darkening` or `blackout`;
- privacy high → not `sheer`;
- moisture high → metal, vinyl or coated flat fabric categories only;
- safety high → **cannot be checked** (no lift or cord data): warning `safety-unverifiable`;
- avoid colours → colour family removed.

The filter never relaxes a requirement. A pool with fewer than two products is a warning
(`requirements-too-strict`); a price word with no catalog prices is `price-unavailable`.

**Axes.** Values in [-1, 1], from `data/taste-axes.json`:

| Axis | Computation |
|---|---|
| `light` | opacity class, ordinal: sheer −1, screen −0.5, light-filtering 0, room-darkening 0.5, blackout 1 |
| `form` | hand-set per category (draped −1 … slats/shutters +1) |
| `warmth` | cos(hue − 60°) × min(1, chroma / 20) |
| `depth` | (55 − L\*) / 35, clipped |
| `presence` | (weighted CIEDE2000 to the Brief palette − 20) / 15, clipped |

An axis is active only if the eligible set's spread (sd) on it is ≥ 0.15.

**Model.** `u(v) = w · x(v)`, `P(A ≻ B) = σ(w · (x_A − x_B))`, diagonal Gaussian on `w`. Update:
MAP by Newton (Sherman-Morrison inverse) under the old Gaussian, then precision += p(1−p)·d²
per axis (Chapelle & Li 2011). `P(A ≻ B)` uses the probit approximation over the posterior.
Expected information gain is H(p̄) − E[H(σ(z))], z = w·d, by fixed-grid quadrature. "Neither":
both items lose to the eligible-set centroid at half weight (`neither-vs-centroid-half-weight`).

**Ranking and champion.** All eligible variants by posterior expected utility; ties break to
the variant closest to the eligible centroid, then by ID. So under a flat prior the opening
champion is a middle-of-the-road pick.

**Duel guardrails** (`checkDuel`, codes in brackets): no champion; cap of 7 [`duel-cap`]; axis
inactive; challenger ineligible (with the reason); same item; same product as the champion
[`same-product`]; pair already shown; named axis differs < 0.25 [`axis-too-close`]; another
active axis differs > 0.35 [`confounded`]; dominated [`dominated`]; P(challenger) < 0.1 [`decoy`].
`checkClose`: < 3 duels unless the person asked or no valid experiment is left.

**Policy** (`next-move`): close if ready (unless a close was declined fewer than 2 duels ago,
except at the cap) or the person asked; else a reflect if one is pending; else the duel on the
first axis, by posterior sd × spread, that has a valid challenger, with the challenger of
largest EIG; if none is left anywhere, close (`exhausted`).

**Ready**: last 3 duels predicted by the code model with P ≥ 0.7 and correct; or the champion
unchanged across the last 3 duels; or the cap.

## Open: recovery

The kickoff's step-1 bar, "a simulated person with a hidden `w` is recovered (rank correlation
≥ 0.8 within 7 duels on every eval room)", **does not hold under the decided guardrails**. The
test is in the suite as `todo`, so it reports without failing. Six simulated people
(`test/salesman-sim.mjs`) answer deterministically. Below is the mean Spearman between true and
posterior utility over the eligible set, with convergence turned off so everyone gets up to 7 duels:

| Variant of the rules | IMG_4297 | IMG_4298 | indy | living-room | uploaded | pooled | worst person |
|---|---|---|---|---|---|---|---|
| as decided | 0.57 | 0.74 | 0.76 | 0.75 | 0.67 | 0.70 | 0.05 |
| + champion hysteresis 0.7 | 0.79 | 0.80 | 0.76 | 0.84 | 0.72 | 0.78 | 0.29 |
| + hysteresis, same-product duels allowed | 0.81 | 0.81 | 0.77 | 0.83 | 0.72 | 0.79 | 0.31 |
| other-axis tolerance 0.5 + same-product (no hysteresis) | 0.70 | 0.58 | 0.87 | 0.84 | 0.83 | 0.76 | 0.16 |

Why it falls short:

1. **The champion jumps to corners.** A linear utility's argmax is always an extreme variant.
   After one duel, tiny posterior means on the untested axes are enough to make, for example, a
   black blackout roller (light, depth and presence all +1) the champion.
2. **Corners have no neighbours.** One-axis duels need a challenger within 0.35 on every other
   axis. A corner champion usually has none, so the session ends with "no valid experiment
   left" after 1–2 duels. That is most of the 0.05–0.3 scores.
3. **`depth` and `presence` are nearly the same axis** in light rooms: correlation 0.83–0.90
   in 3 of the 5 rooms. A dark covering stands out against a pale palette, so neither can be
   tested alone.

Options, for the owner to choose (not applied). `config.salesman.championSwitchP` exists and
defaults to `null`, which is the decided behaviour:

- A. Champion hysteresis: keep the sitting champion until the new top beats it with P ≥ 0.7.
  A salesman does not switch picks on weak evidence. This is the largest single gain.
- B. Decorrelate presence: measure it on hue and chroma only (CIEDE2000 with a large kL), so
  it stops repeating depth.
- C. Allow two colours of the same product in a duel (the "≤ 1 per product" rule would then
  apply to rankings and the close card only).
- D. Restate the bar: pooled ≥ 0.8, or measured on the top-k ranking that the close uses.

## Assumptions to review

- **One covering per window.** The pool is the union of the room's layers, and every high need
  must be met by that one covering. Layering (sheer + blackout) is out of scope for duels.
- **Opacity class for `unknown`:** each category's usual class (table in `data/taste-axes.json`).
  Slatted blinds and shutters count as room-darkening; solar and outdoor shades count as screens.
- **Privacy high excludes only sheer**; screens are kept, since they give daytime privacy.
- **Moisture-safe categories:** aluminium, vinyl, roller, blackout roller, solar, outdoor.
- **Glare is not a filter.** Glare high seeds the light prior (mean +0.3, variance 0.6).
- **Prior seeds:** stated warmer/cooler → warmth ±0.8 (variance 0.3); stated lighter/darker →
  depth ∓/±0.8. A "neutral" warmth preference is not seeded, because a linear axis cannot
  express "middle".
- **Form map** values per category (hand-set).
- **Warmth pole 60°, full chroma 20; depth mid L\* 55 ± 35; presence mid ΔE 20 ± 15.**
- **Axis activation:** spread ≥ 0.15.
- **"Neither"** = two half-weight losses against the eligible centroid.
- **Dominated** = no better on any active axis and worse on at least one, under the posterior
  mean (weak dominance, the usual decoy definition).
- **Opening champion** = the most central eligible variant under a flat prior.
- **Policy relevance** = the eligible set's sd on the axis.
- **Reflect** fires after ≥ 2 same-direction picks on an unstated axis, once per axis.
- **A declined close** is not offered again for 2 duels (except at the cap).
