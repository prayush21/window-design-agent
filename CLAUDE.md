# Window design agent

A research project: a design agent that looks at a photo of someone's room and proposes window
coverings from a real catalog. Frame direction and evaluation questions with the recommender and
IR literature (content-only recommendation, LLM-as-ranker, LLM-as-judge, evaluation validity),
not only as product work.

**This repository is public.** Never commit secrets, participant photos, traces or study exports.

## What is here

| Version | What | Where | State |
|---|---|---|---|
| v1 | one-shot ranking prototype | `src/` top level, `public/index.html` | frozen; keep its routes working |
| v2 | propose → render → critique loop, `workflow` and `agent` orchestrators | `src/v2/`, `public/v2/` | built |
| v3 salesman | learns taste from champion-vs-challenger choices | `src/v2/salesman/`, `src/v2/taste.js` | step 1 of 7 built |

Read the document for the area before changing it:

- `docs/v2-design.md`: stage contract, runtime, Session, traces, policies
- `docs/v3-salesman-kickoff.md`: the v3 plan. Its design is decided; do not reopen it without asking
- `docs/v3-design.md`: v3 progress, assumptions, the open decision
- `docs/comparison-study-plan.md`: study arms, judges, readiness bars
- `docs/v3-aesthetics-rethink.md`: a proposal only; nothing is built or agreed
- `docs/windows-server.md`: hosting for testers on the Windows laptop

## Setup

Node 20+, then `npm ci`.

The product catalog (`Product Catalog V2-clean`, about 1.5 GB) is not in git. Set
`DESIGN_AGENT_CATALOG_DIR` to its folder. In a Claude Code project it is an uploaded folder under
`/mnt/project-files`; find the exact path there. **Without it the app falls back to the small
`window-products-v1` catalog and many tests fail. That is a setup problem, not a bug:** say the
catalog is missing and stop; do not change tests or code to get round it.

Commands:

- `npm test`: the full suite, offline. One `todo` test (taste recovery) is expected to report a
  failed assertion; `fail` must be 0
- `npm run v2:run -- --all --mock`: run v2 on every eval room with no paid calls
- `npm run dev`: the server (port 3000, or `PORT`). v2 is at `/v2/`, the session browser at
  `/v2/sessions.html`
- `npm run v2:eval`: evaluate from saved traces
- `npm run v2:export`, `v2:bundle`, `v2:import`: study data as CSV, and moving it between machines

## Rules

- **No paid model calls without the owner's go-ahead.** Pass `--mock`. `DESIGN_AGENT_LIVE=1`
  makes live the default for the CLI and server, so check it before running either.
- **The catalog is read-only.** Derived data goes in `data/`. To check it is unchanged:
  `find "$DESIGN_AGENT_CATALOG_DIR" -type f -exec shasum {} + | LC_ALL=C sort | shasum`.
  The sort matters. The sum includes file paths, so compare before and after on one machine only.
- **Fixes must work for every provider.** The study compares models, so no Gemini-only settings as
  a fix. Prefer rules in code, anchored rubrics and config flags.
- **Deterministic work is code**: eligibility, taste model, verdicts, guardrails. Models propose
  and write words.
- **No silent fallbacks.** Every fallback is a visible warning in the session, trace and UI.
- **Additive changes.** v1 routes, both v2 orchestrators and existing tests keep working.
- **No LangGraph or LangChain.** The runtime, Session and traces already cover it, and a framework
  would break trace comparability.
- Size, mount and window measurements are out of scope until that data exists.

## Waiting on the owner

The v3 step-1 bar (taste recovered at rank correlation ≥ 0.8 within 7 duels on every eval room)
is not met: 0.70 pooled. Options A–D are in `docs/v3-design.md` under "Open: recovery". Do not
pick one, loosen the test or start v3 step 2 until the owner decides.
