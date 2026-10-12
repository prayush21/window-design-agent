# Comparison study plan: one-shot vs workflow vs agent vs taste elicitation

Plan for comparing the four ways this repo recommends a window covering, as one study that can
become a workshop paper, an arXiv preprint or a long blog post. It builds on the pilot in
[`v3-salesman-kickoff.md`](v3-salesman-kickoff.md) (the human phase below is that pilot,
widened) and on the evals in [`v2-design.md`](v2-design.md#evals). **Assumptions to review**
at the end lists every call made in place of asking.

## The question

Given one photo of a window, a catalog with no interaction data (84 products, 321 variants), and
a person who may not know what they want, **what should an AI design agent do to recommend a
product the person would choose and a designer would approve?**

1. **How much control should the model have?** One call over the whole catalog (A), fixed stages
   with decisions in code (B), or free choice of the next step behind guardrails (C)?
2. **Should the agent infer taste or elicit it?** Infer it from the photo and stated preferences
   (A–C), or learn it from the person's choices between pairs (D)?

Each answer is weighed against what it costs in model calls and the person's time.

| Arm | Code | What the model is free to do |
|---|---|---|
| A. One-shot | v1 (`src/server.js` recommend path) | everything, in one call over the whole catalog |
| B. Workflow | v2, `orchestrator=workflow` | fill fixed stages; code decides order and policies |
| C. Agent | v2, `orchestrator=agent` | choose the next stage and the policy decisions; tools enforce guardrails |
| D. Elicitation | v3 salesman | choose experiments and words; the person's choices drive a Bradley-Terry model |

A–C assume the need is known up front. D assumes preferences form while choosing. That premise is
question 2. H1–H2 answer question 1, H3 answers question 2, and H4 tests where the two judges,
the person and the designer, disagree.

### Hypotheses

- **H1 (control: one call vs stages).** B beats A on expert-rated design quality and guideline compliance, at
  lower cost per session as the catalog grows.
- **H2 (control: fixed stages vs free agent).** C makes the same decisions as B most of the time (measured as agreement with
  `policyWouldDecide`). Where it differs, the outcome is not better by enough to pay for its
  extra calls.
- **H3 (infer vs elicit).** D's final pick is preferred blind by the person over B's, and the person
  is more confident and explains the choice better, at a time cost of at most 1.5×.
- **H4 (aggregate vs personal taste).** Models tuned on aggregate taste data score higher with
  experts but no higher, or lower, on personal fit, because they pull picks toward one house
  style.

## Who judges what

Nobody on the project is a design expert, and the person whose window it is should be the final
judge of fit. So "good" is split into questions with different judges, and the study reports
each one separately:

| Question | Judge | Measure |
|---|---|---|
| Right for **this person's** window? | the participant | blind choice among the arms' final picks; confidence (1–7); same choice at the 3-day follow-up |
| Good design for this room? | 2–3 paid professionals (interior designers, window-treatment salespeople) | blind rubric ratings (harmony, fits the room, would install); Krippendorff's α between raters |
| Which fits this room better, at scale? | crowd raters | pairwise "which fits this room better"; Bradley-Terry strengths per arm |
| Breaks a hard rule? | code | guideline compliance, IDs not in the catalog, render faithfulness (ΔE) |
| Cheap proxy for the panel | LLM-as-judge | used only after its agreement with the expert panel is measured and reported |

The owner's own labels (`evals/cases.json`, `/v2/label-critique.html`) remain **dev labels**:
used for tuning, reported as one person's labels, and never used as the final judge.

Disagreement between judges is itself a result: for example, experts preferring B while people
choose D for themselves.

### Display parity

Every comparison shows each arm's pick the same way: swatch plus product photo, in random order,
with no arm label. A render is shown either for every pick or for none, so that one arm's
nicer picture cannot win. This matches `/v2/compare.html` and the pilot's blind comparison.

## When to compare: readiness, freeze, budget

The arms will never feel finished. Compare when each meets its readiness bar, then stop tuning.

### Readiness bars

| Arm | Ready when |
|---|---|
| A. One-shot | ready (frozen at tag `v1-prototype`) |
| B. Workflow | live CRITIQUE works (it currently gets 429 on OpenAI); ≥ 90% of live sessions finish with no fallback warning on PERCEIVE, COMPOSE or CRITIQUE |
| C. Agent | ≥ 90% of live sessions finish under `maxTurns`; guardrail errors per session reported; agreement with `policyWouldDecide` measured on the dev rooms |
| D. Elicitation | v3 build steps 2–7 green; recovery bar met (see [`v3-design.md` › Open: recovery](v3-design.md)) or restated with the reason written down; scripted sessions reach `ready` on every dev room |

### Freeze

- Tag each arm's version (`study-v1`, `study-v2-workflow`, `study-v2-agent`, `study-v3`). After the
  tag, only bug fixes, each listed in **Changes after freeze** below with its date.
- Record the sorted catalog checksum at freeze and at the end of each milestone.
- **Dev and test rooms.** The 5 rooms in `evals/rooms/` are the dev set: every arm was tuned on
  them. Results count only on held-out rooms: a new set of 30–50 photos (M1), plus each
  participant's own photo (M3), which no arm has seen.
- **Stopping rule for tuning.** Before freeze, stop iterating on an arm when a change moves its
  dev metrics by less than the run-to-run noise from `npm run v2:run -- --repeat`.

### Matched budget

Arms C and D spend more calls and more of the person's time. Every result is reported next to
its cost: model calls, renders, USD, wall-clock time and the person's active time. Where an arm
has a budget setting (renders, turns, duels), the main comparison uses each arm's default, and
one sensitivity run gives every arm the same render budget.

## Metrics

| Group | Metric | Arms |
|---|---|---|
| Outcome (person) | blind preference; confidence; satisfaction; same pick at the 3-day follow-up | all (A and C enter the blind comparison only) |
| Outcome (experts, crowd) | rubric score; pairwise Bradley-Terry strength | all |
| Rules | guideline compliance; out-of-catalog IDs; faithfulness ΔE | all |
| Diversity | ΔE and axis spread between the picks one arm makes across rooms; within-session spread | all |
| Process | agreement with fixed policies; guardrail errors; turns | C |
| Process | prediction hit rate by duel index; calibration of stated confidence; brief drift; fast-path rate | D |
| Explanation | axes and tradeoffs the person names that match the final posterior (keyword scorer) | B, D |
| Cost | calls, renders, USD, wall-clock, person's active time | all |

## Sample size

The primary human test is a sign test on blind preference, D vs B, two-sided α = 0.05.

| Participants | Wins needed | Power if D wins 70% | Power if D wins 80% |
|---|---|---|---|
| 8 | 8 of 8 | 0.06 | 0.17 |
| 18 | 14 of 18 | 0.33 | 0.72 |
| 24 | 18 of 24 | 0.39 | 0.81 |
| 30 | 21 of 30 | 0.59 | 0.94 |
| 40 | 27 of 40 | 0.70 | 0.98 |

So 6–8 people is a dry run: it finds problems and gives a first effect size, not a conclusion.
18–24 people detects only a large effect (around 80% wins). The write-up states this and
reports the effect size with its confidence interval whichever way the test comes out.

Ways to get more evidence per person without recruiting more people:

- Only D and B are interactive. A and C run silently on the same photo and enter the blind
  comparison only, so each participant spends two sessions, not four. A live v2 session took
  4–5.5 minutes in the September traces, which is part of the participant's time.
- C differs from B only in orchestration, so C vs B is measured offline on identical inputs (M1),
  not with people.
- Participants who have more than one window can repeat the blind comparison on a second photo.
- Crowd and expert raters judge every participant's picks too (M3), adding judgments without
  adding sessions.

## Model comparisons

A grid of **architecture × model**, run offline on the held-out rooms:

- Keep the architecture fixed and swap the model in **one stage at a time** (PERCEIVE, PLAN,
  COMPOSE, CRITIQUE, RENDER, the agent brain, the salesman brain). Swapping one stage keeps the
  cause of a difference clear.
- Candidate models: the current defaults (Gemini Flash), a frontier tier from each of Google,
  OpenAI and Anthropic, and any taste-tuned model that can be accessed (below). Final list at M1.
- Cached renders are reused when only CRITIQUE changes, so critic comparisons don't pay for new
  images.
- D's brain is compared on simulated people (`test/salesman-sim.mjs`) first: prediction hit rate,
  calibration and recovery, at no human cost.

### Taste-tuned models

Treat any model tuned on curated taste data as one more row in the grid, testing H4. Before
planning around one, confirm that access exists (API, terms, price). The checks are:

- **Expert vs personal gap.** Expert rubric score vs blind choice by the person, compared with the
  general model in the same stage.
- **Homogenisation.** Spread of its picks across rooms and people; how often it picks the same
  product for different rooms.
- **Failures by stage**, using the trace's stage records:

| Failure | Where it shows |
|---|---|
| Perception: misread room type, light or palette | Brief vs `evals/briefs/<room>.json` |
| Grounding: IDs not in the shortlist or catalog | COMPOSE validation warnings |
| Render: wrong colour, window redrawn (a live Gemini render once turned a triple window into one pane) | faithfulness ΔE, critique `installed` score |
| Taste: valid and on-colour but generic, the same for everyone | diversity metrics, expert vs personal gap |

## Milestones

Each milestone ends with a short write-up in this file (results, deviations, changes after
freeze) before the next one starts.

### M0: Ready and frozen

- Live CRITIQUE working; a bounded set of live sessions for B and C on the dev rooms; readiness
  bars checked and recorded.
- v3 build steps 2–7 (orchestrator, close, Gemini brain, UI, study harness, analysis script) and
  the recovery decision.
- Held-out room set collected (30–50 photos, with consent or a clear licence), each with a gold
  brief in `evals/briefs/` format.
- Pre-registration written (`docs/v3-pilot-plan.md`, extended to all four arms): hypotheses,
  primary metric, decision rules, exclusions, analysis code. Committed **before** any held-out
  result is looked at.
- Arms tagged; catalog checksum recorded.

**Done when** every arm meets its bar, the tags exist and the pre-registration is committed.

### M1: Offline comparison (no participants)

- Every arm on every held-out room, default models: code metrics, cost, latency.
- C vs B on identical inputs: agreement, guardrail errors, outcome where they differ.
- D on simulated people across brains.
- Model grid, one stage at a time; taste-tuned model if accessible.
- Expert panel rates a stratified subset blind; crowd raters do pairwise judgments on all rooms;
  LLM-as-judge calibrated against the panel.

**Done when** every arm × room has a trace, the panel's α is reported, and the M1 write-up is
in this file. M1 on its own is a publishable result (question 1, model choice, H4) and
the first blog post.

### M2: Dry run (3 people)

- 2–3 friendly participants through the full study flow on their own windows: consent, two arms
  in counterbalanced order, surveys, blind comparison, follow-up.
- Fix flow and UI problems only. The arms stay frozen; anything that changes an arm is logged as
  a change after freeze, and the M3 analysis notes it.
- Time each step; confirm the session length is acceptable on a phone.

**Done when** three people finish the whole flow, including the follow-up, without help.

### M3: Within-subject study (18–24 people)

- D vs B interactive, counterbalanced; A and C silent; blind four-way comparison; 3-day
  follow-up.
- Expert panel and crowd rate every participant's picks.
- `npm run v3:pilot` analysis exactly as pre-registered; anything extra is labelled
  exploratory.

**Done when** the pre-registered analysis has run and the decision rule has been applied.

### M4: Write-up

- Workshop paper or arXiv preprint: the M1 offline grid, M3 human results, and the cost and
  latency of each arm.
- Long blog post: the same story for a general audience, with traces and renders.
- Release what can be released: code, the eval harness, held-out rooms where the licence
  allows, anonymised session logs where consent allows.

## Changes after freeze

None yet.

## Assumptions to review

- Four arms, with C evaluated offline only and A and C entering the human study silently.
- Held-out set of 30–50 rooms, the 5 current rooms kept as dev.
- 2–3 paid expert raters; crowd raters for pairwise judgments; LLM-as-judge only once calibrated.
- Display parity: swatch plus product photo, renders for all picks or none.
- Main comparison at each arm's default budget, plus one matched-render sensitivity run.
- Primary human test: sign test on blind preference, D vs B, α = 0.05; 18–24 participants.
- Model grid swaps one stage at a time; final model list chosen at M1.
- A taste-tuned model enters the grid only if access is confirmed.
