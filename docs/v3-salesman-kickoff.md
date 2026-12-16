# Build v3: the salesman mode (champion vs challenger)

## Context
Branch `v3-salesman`, cut from `v2-agent-orchestrator` (v2 workflow + the tool-calling agent
orchestrator). Worktree `~/Documents/design-agent-v2`, port 3001. Read
[`v2-design.md`](v2-design.md) first: everything below builds on its stage contract, runtime,
Session, traces and the agent orchestrator's "guardrails live in the tools" pattern.

v2 assumes the person's need is known when they start: it plans three directions, renders them,
critiques them and presents cards. The hypothesis for v3: **most people do not know what they
want for a window until they see tradeoffs; their preferences form while choosing.** The agent
should behave like a good salesman: it always has a recommendation on the table, runs small
experiments by showing one alternative at a time, reads the pattern in the person's choices, and
closes with a recommendation it can justify and state a confidence for.

The data the sessions produce (what people pick, reject, hesitate on and reverse) is a
byproduct for later learning, not the goal. It is logged so that it can be modelled later.

This is a research build. It must ship as a **pilot study harness** comparing three arms on each
participant's own window photo: v3 salesman, v2 workflow, and v1 one-shot ranking.

## Hard rules (unchanged from v2)
- The catalog at `DESIGN_AGENT_CATALOG_DIR` is read-only. Record the sorted checksum at start and
  end: `find "$DESIGN_AGENT_CATALOG_DIR" -type f -exec shasum {} + | LC_ALL=C sort | shasum`.
- `.env` sets `DESIGN_AGENT_LIVE=1`. **Run everything with `--mock`** and make no paid call
  without the owner's go-ahead. Tests block network and must stay offline.
- Deterministic work (eligibility, axis values, the taste model, predictions, convergence,
  guardrails) is code. The model chooses experiments and writes words.
- Never fall back silently: every fallback is a visible warning in the session, trace and UI.
- Additive only: the v2 workflow, the agent orchestrator, v1 routes and every existing test keep
  working. `npm test` passes at the end of every step.

## The design (decided; do not reopen without asking)

### Brief = requirements + taste
- **Requirements** are filters, never experiments. They come from today's Brief: room type
  (allowed categories via `src/v2/guidelines.js`), `needs.*` (blackout, privacy, moisture,
  safety). A need at `high` removes variants that cannot meet it (e.g. blackout high → only
  `room-darkening`/`blackout` opacity in the layer that must darken). The person confirms
  requirements once (existing assumption chips) and can edit them; an edit re-filters.
- **Taste** is a set of axes. Each axis has a deterministic value in [-1, 1] for every eligible
  variant, computed in code from catalog attributes:

  | Axis | − end | + end | From |
  |---|---|---|---|
  | `light` | lets light in | privacy / darkness | `opacity` class, ordinal |
  | `form` | soft (fabric folds) | crisp (clean lines) | category → form map in `data/` |
  | `warmth` | cool | warm | Lab hue angle / b* |
  | `depth` | light | deep | Lab L* |
  | `presence` | blends in | stands out | CIEDE2000 to the Brief palette (weighted) |

  Price is **not** an axis unless the person raises it (lexicon match on price words); then a
  `price` axis switches on if the catalog has prices, else a warning. Put the category → form
  map and any thresholds in `data/taste-axes.json` with a comment for each choice.

### Taste model (code, `src/v2/taste.js`)
- Utility `u(v) = w · x(v)` over axis values. Bayesian logistic (Bradley-Terry) over pairwise
  choices: `P(A ≻ B) = σ(w · (x_A − x_B))`. Diagonal Gaussian prior on `w` (mean 0, σ² = 1,
  seeded from stated preferences: e.g. "warmer" → warmth mean +0.8, σ² 0.3). Update each
  comparison with a diagonal Laplace / assumed-density-filtering step. Pure functions, no
  randomness, unit tested.
- "Neither" is a valid answer: it updates both items down against the remaining pool (treat as
  two comparisons against the eligible-set centroid, half weight). Record which rule was used.
- Outputs per turn: posterior mean and sd per axis (the UI band), the full ranking of eligible
  variants by expected utility, `P(A ≻ B)` for any pair.
- The **champion** is the top expected-utility variant (≤ 1 per product in any shown set).

### Moves
Every turn the agent makes exactly one move:

| Move | Shows | When |
|---|---|---|
| `duel` | champion vs one challenger that differs mainly on **one** axis | default |
| `reflect` | one sentence naming a pattern + agree / not really | after ≥ 2 consistent choices on an axis that the person has not stated |
| `close` | the recommendation: champion (+ runner-up), evidence, confidence | convergence fired, or the person asked |

Optional if time allows: `ask` (one question tied to something visible in the photo that maps to
a low-confidence requirement).

Every `duel` is an **experiment** and is logged with: `axis`, `hypothesis` (text), the agent's
`prediction` (`A`/`B` + probability), and the code model's own `P(A ≻ B)`. After the answer, code
scores both predictions (hit, Brier).

### Who chooses the move: the model proposes, code keeps it honest
New orchestrator `salesman` (`src/v2/orchestrators/salesman.js`), same shape as `agent.js`,
registered in `ORCHESTRATORS`. Tools in `src/v2/salesman/tools.js`:

- `get_state` → requirements, axis bands, champion, top 12 eligible variants with axis values,
  move history with outcomes, prediction hit rate.
- `propose_duel(challengerVariantId, axis, hypothesis, predict, p)`
- `propose_reflect(axis, text)`
- `propose_close(reason)`
- `render_variant(variantId)` (also used for render-on-demand and speculation; see below)

Guardrails in the tool, returned as `{ ok: false, error }`:
- challenger violates a requirement or is not eligible;
- challenger differs from the champion by more than `0.35` on any axis other than the named one
  (threshold in config), or by less than `0.25` on the named axis;
- **no decoys**: reject a challenger the code model rates dominated (worse than the champion on
  every active axis given the posterior mean) or with `P(challenger) < 0.1`;
- same pair already shown; more than 7 duels (hard cap); `close` before 3 duels unless the person
  asked to finish.

Each accepted move records `policyWouldDecide`: the code policy's choice on the same state
(`src/v2/policies/next-move.js`: the axis with the largest posterior sd × relevance, the
challenger that maximises expected information gain about `w` among eligible variants). That
policy also **is** the scripted brain in mock/baseline mode, so the whole flow runs offline and
deterministically; Gemini is the live brain (reuse `src/v2/agent/gemini.js`).

### Convergence and close
- Code fires `ready` when the last 3 duels were predicted correctly by the code model with
  `P ≥ 0.7`, **or** the top-1 of the ranking has not changed for 3 duels, **or** the 7-duel cap
  is reached. The agent may close earlier only if the person asked.
- `close` is an offer, not a switch: "I think I've got it: want to see my pick?" Declining is
  logged and the duels continue (cap still applies).
- The close card: champion (rendered), runner-up (rendered if budget), 2-4 evidence lines that
  cite actual choices ("you chose the lighter option 3 of 3 times"), and a confidence word
  mapped from the code model's `P(champion ≻ runner-up)` (≥ 0.8 "confident", ≥ 0.65 "fairly sure",
  else "leaning"). Never a confidence the code did not compute.

### Fast path
- A "Just pick for me" button is visible from turn 1. It closes on the current champion
  immediately (same close card, confidence from the current posterior).
- The champion is shown from turn 1 (config `salesman.revealChampionAt`, default 1; the pilot
  may randomise 1 vs 3 and log the assignment).

### Renders: on demand + speculation
- Duels show swatch + product image by default (instant, free).
- "Show in my room" on any shown item renders it through the existing RENDER stage + faithfulness
  check (`runStage`, so cache, budget, trace apply).
- **Speculation**: after each move, render in the background (not awaited by the response) the
  champion and the challenger the code policy predicts for the most likely answer. Cap
  `salesman.speculativeRenders` (default 8 per session), separate from the round's render budget.
  Speculative renders reuse the content-hash cache, so showing one later is free. Log every
  speculative render with whether it was ever shown.

### Session and log
- `session.salesman`: `{ requirements, axes, posterior, champion, moves[], predictions[],
  status: exploring|ready|closed|fast-path, speculative[] }`. Add its schema in
  `src/v2/schemas/salesman.js`; existing Session fields untouched.
- **Event log**, append-only JSONL per session at `traces/events/<sessionId>.jsonl`, schema
  `v3.event`, every event `{ sessionId, participantId?, arm, turn, t, briefVersion, type, ... }`:

  | type | fields |
  |---|---|
  | `move_shown` | move, axis, items `[{variantId, position, isChampion, display: swatch|render, axisValues}]`, hypothesis, agent prediction + p, code p, policyWouldDecide, waitMs |
  | `response` | choice `A|B|neither|agree|disagree|accept|decline`, `msFromVisible`, `selectionChanges` |
  | `pointer` (client) | per-item hover/dwell ms, batched per move |
  | `brief_update` | field/axis, from, to, cause `choice|drag|reflect|chip` |
  | `render_requested` | variantId, speculativeHit, waitMs |
  | `speculative_render` | variantId, shown, costUsd |
  | `exit` | `close-accepted|fast-path|abandon`, final variantId |

  Log observations only; reversals and hesitation are derived offline. Screen position (left /
  right) is randomised server-side and logged. Client events arrive through
  `POST /api/v2/sessions/:id/events` (validated, size-limited).

### UI: `public/v2/discover.html`
Duel view (two items, champion marked "my pick so far"), the taste panel (one band per active axis,
drag to set = stated, pinned), requirement chips, buttons: pick, neither, show in my room, just
pick for me. Reflect and close as cards in the same column. Mobile width first (participants use
phones). Reuse `public/v2/styles.css`.

## Study harness (pilot)
Route `/v2/study` (behind the existing passcode gate in `src/access.js`):
1. Consent + one-line explanation (what is stored: photo, choices, timings; no names).
2. Upload window photo (reuse the upload path); participant id issued.
3. **Arm 1**, **survey**, **arm 2**, **survey**. Arms are v3 salesman and v2 workflow (existing
   UI with reactions); order counterbalanced by participant index, logged.
4. v1 runs silently on the same photo (reuse v1's recommend path in `src/server.js`; extract it
   into an importable function additively if needed) and contributes only its top pick.
5. **Blind comparison**: the final picks of v3, v2 and v1, swatch + product image (and the render
   if one exists for each; otherwise none for all, so display is equal), shuffled, "which would
   you put on this window?".
6. Follow-up link (3 days later): the same comparison again.

Survey after each arm: decision confidence (1-7), "why this one?" (free text), satisfaction (1-7).
Store in `traces/study/<participantId>.json`.

## Analysis: `npm run v3:pilot` (`src/eval/v3-pilot.js`), no model calls
Per participant and pooled:
- primary: blind preference v3 vs v2 (sign test), confidence (paired), explanation score;
- salesman learning: code and agent prediction hit rate by duel index (should rise), agent
  calibration (stated p buckets vs hit rate), close acceptance by confidence word;
- premise checks: brief drift (initial stated → final posterior), fast-path rate;
- cost side: time to decision, duels, speculative hit rate and cost, waitMs per arm;
- order effect: v2-after-v3 vs v2-first.
Explanation score: count of axes/tradeoffs named that match the final posterior sign. Ship a
deterministic keyword scorer now; an LLM rubric is a later, paid, opt-in step.

Write the pre-registered decision rules into `docs/v3-pilot-plan.md` before any participant:
- v3's pick wins blind vs v2 for ≥ 14 of 18 and confidence higher → build out;
- no outcome difference, higher confidence/explanation, ≤ 1.5× time → keep as an option, larger test;
- brief drift ≈ 0 or fast-path > 50% → premise fails for this population; fold duel/reflect into v2;
- > 2× time with no gain → drop.

## Build order (≈ one week), each step ends green
1. **Taste core** (`data/taste-axes.json`, `src/v2/taste.js`, requirement filter, `next-move`
   policy). Tests: axis values deterministic for every variant with a swatch; a simulated person
   with a hidden `w` is recovered (rank correlation ≥ 0.8 within 7 duels on every eval room);
   requirement filter never yields an ineligible variant; dominated challengers rejected.
2. **Salesman orchestrator + tools + scripted brain + session schema + event log.** Tests: mock
   session on every eval room reaches `ready` within the cap; replayed brains hit each guardrail;
   every event validates; v2 tests untouched.
3. **Close, fast path, render on demand, speculation** (mock render). Tests: speculation never
   exceeds its cap or blocks a response; a speculative render shown later is a cache hit; close
   confidence matches the computed P.
4. **Gemini brain**: prompt in `src/v2/salesman/prompt.js` ("a good salesman: always have a
   pick; one experiment at a time; say what you expect and why; never steer with decoys or
   price"). Offline tests with recorded fixtures only.
5. **UI** `discover.html` + client events.
6. **Study harness** + surveys + blind comparison + follow-up.
7. **Analysis script** with a synthetic participant set (simulated people from step 1) so the
   report is exercised before real data; then `docs/v3-pilot-plan.md`.

Then **stop and ask** for: one bounded live session (state the expected calls, renders and cost
first, as in v2's "First live run"), and 2-3 friendly dry-run participants before the pilot.

## Update `docs/v2-design.md`?
No. Write `docs/v3-design.md` as the living record of this mode, with an **Assumptions to
review** section listing every call made in place of asking (axis definitions, thresholds,
"neither" rule, confidence words, speculation cap).

## Out of scope
Physical constraints (still deferred), the v3 aesthetics rethink on `v3-aesthetics-rethink`
(lighting scenarios, comparative critique: independent, do not merge), critique of duel items,
learning across users, price optimisation.
