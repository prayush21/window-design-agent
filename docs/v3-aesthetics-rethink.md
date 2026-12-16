# v3 aesthetics rethink: the covering's medium is light

Status: proposal, nothing built. Written 2026-10-01 on branch `v3-aesthetics-rethink`.
It builds on [`v2-design.md`](v2-design.md) and assumes its stage contract, runtime and traces.

## The claim

Every version so far treats a window covering as **a coloured patch on a rectangle**:

| Where | What it does today |
|---|---|
| RETRIEVE | 55% of the score is colour (CIEDE2000 against the room palette); light is one scalar opacity fit |
| RENDER | `buildPreviewPrompt` (`src/image-preview.js`) asks for "the product installed", with no open or closed state, no time of day, and nothing about backlight or front light |
| FAITHFULNESS | dominant colour in the window region within ΔE 15 of the swatch |
| Mock render | paints the swatch colour over `windowRegion` |

A curtain is the one object in a room whose job is to change light, and people rarely see it
the way the swatch shows it. An ivory linen sheer at 3pm with the sun behind it glows warm and
nearly white, and the weave shows. At 9pm, lit by a lamp, it reads as a flat beige surface.
People judge a covering's beauty mostly in the first state: the light it lets into the room and
the shadows it casts.

**Thesis:** aesthetic judgment of window coverings has to be made over *lighting scenarios*
(state × time of day), with the product modelled as an optical material (reflected appearance,
transmitted appearance, texture). Judging one static, front-lit image is not enough.

## A blindspot already in the code

The faithfulness check penalises correct physics. A correct render of a backlit sheer is
lighter and warmer than its front-lit swatch, so it fails ΔE ≤ 15 and is shown as "the render
changed the product's colour". The renders that pass are the ones that painted the fabric on
like an opaque surface. The filter therefore selects for *less* believable images, and it hits
the products where beauty matters most: sheers and light-filtering fabrics.

## Other blindspots

1. **Proportion is aesthetics, not only a physical constraint.** We deferred measurements as a
   feasibility question. But the most common reason curtains look wrong is that they hang too
   low and too narrow. Mounting high and wide, length (break or puddle) and fullness are
   probably the biggest beauty levers after light. The render prompt's "scaled and aligned to
   the window dimensions" bakes in the inside-the-frame look. Proportion can be a design choice
   in directions and renders without any measurement data. Real size checks stay deferred.
2. **The critic may be judging the renderer, not the product.** Image models beautify: they
   even out lighting, tidy the room, and in the 2026-09-24 live run turned a triple window into
   a single pane. A VLM critic rewards that. Aesthetic predictors (AVA/LAION-style, VILA,
   Q-Align) are known to mostly measure photographic quality, not design quality.
3. **Absolute 1–5 scores are the weakest form of VLM judgment.** VLMs are more reliable at
   pairwise comparison ("which of these is better for this brief, and why").
4. **Whose taste is the target?** Critique labels come from one annotator. Designer consensus,
   homeowner preference and the VLM critic are three different targets. κ against one person
   measures agreement with one person's taste.
5. **Time is a context variable.** Time of day and season are textbook contextual-recsys
   features that nobody has applied to this problem. Combined with zero interaction data and a
   tiny catalog, that's a distinct research angle.

## Proposed design

Each item is a stage change under the existing stage contract, so it reaches both
orchestrators automatically (see "Workflow vs agent" below).

### 1. Products as optical materials (offline, `data/`)

For each variant, a derived record:

```
{ variantId,
  reflected:   { lab, source: "swatch" },
  transmitted: { lab, glow: none|soft|strong, seeThrough: 0..1, source: "backlit-photo"|"vlm-estimate"|"opacity-rule" },
  texture:     { weave: flat|slub|open|ribbed, sheen: matte|soft|satin, source },
  confidence }
```

Built once per catalog by a script. Use backlit product photos where they exist, otherwise one
VLM estimate per variant (cached), otherwise a rule from `opacity`. The catalog is never written
to. Every field records its source, the same way the Brief does.

### 2. Scenario rendering (RENDER)

A scenario is `{ state: closed|open|half, light: day-backlit|evening-lamp }`. The brief picks
which scenarios matter:

| Room / need | Scenarios |
|---|---|
| bedroom, nursery, blackout high | closed × evening, closed × day (light leak) |
| living, dining | closed × day-backlit, open × day |
| glare or privacy high | closed × day-backlit |

The default is 2 scenarios per proposal, capped by the existing render budget. The render
prompt gets explicit scenario text (state, light direction, "the fabric is backlit; show
transmitted light and weave") and a proportion directive taken from the direction
(`mount: inside | outside-standard | high-and-wide`, `length: sill | apron | floor | break`).

### 3. Faithfulness in the right space (FAITHFULNESS)

- Front-lit scenarios: unchanged (ΔE vs `reflected`).
- Backlit scenarios: compare against `transmitted` with a looser, separately calibrated
  threshold. Optionally separate the fabric's own colour from the lighting on it (intrinsic
  decomposition) first, then compare that colour against `reflected`.
- Never ΔE a backlit fabric against a front-lit swatch.
- Structure check (new, VLM yes/no): is the window count and mullion layout the same as before?
  This catches the triple-to-single-pane redraw.

### 4. Comparative critique (CRITIQUE)

Replace or augment absolute scores with pairwise comparison:

- Same scenario, two directions, same room → "which better serves this brief, and why", with
  both orders presented to cancel position bias.
- Fit a Bradley-Terry model over pairs to get a per-proposal score with uncertainty.
- Keep the 1–5 rubric only for the gate (accept/revise), so policies stay unchanged.
- Renderer control: the critic always sees before and after, and only compares renders from the
  same image model and settings.

### 5. Directions gain two axes (PLAN)

`lightIntent` (what the room should feel like in daylight: glowing | dappled | dim | crisp) and
`proportion` (mount + length). The diversity rule ("differ on ≥ 2 axes") counts them.

## Experiments, in order

**E0: confirm the blindspot (cheap, do first).** One live room. Take 3 sheer or light-filtering
variants and 3 opaque ones, rendered `closed × day-backlit` with the current prompt plus one
scenario sentence. Log faithfulness ΔE by opacity, and label each render "physically
believable? y/n" by eye.
*Confirmed if* sheers fail ΔE at a clearly higher rate than opaque variants, while being
labelled believable. About 6 renders.

**E1: do scenarios change the choice?** For N rooms, rank directions from (a) one default
render and (b) 2 scenario renders. Measure how often the top pick changes, and which ranking
blind human raters prefer.

**E2: pairwise vs absolute critique.** On the same renders, compare the 1–5 critic with the
pairwise Bradley-Terry critic. Measure agreement with human pairwise labels and test-retest
stability (`--repeat`).

**E3: proportion.** Render the same product inside-mount vs high-and-wide. Blind pairwise
preference from raters.

**E4: renderer confound.** Score before-vs-after with a generic aesthetic predictor and with
the design critic. If the predictor's delta tracks the critic's verdicts, the critic is partly
judging photo quality.

Annotators: at least two populations (designers, non-designers), with inter-rater agreement
reported before agreement with the model.

## Workflow vs agent for this work

Use the **workflow as the experimental instrument** and the **agent as a treatment arm**.

- These claims are ablations: change one stage (render scenarios, faithfulness space, critic
  form) and hold everything else fixed. The workflow gives fixed control flow, so a difference
  in outcome is attributable to the stage. With the agent, tool order, number of renders and
  revision choices vary run to run, which adds variance and confounds.
- Every proposal above is a stage or stage-input change, so it reaches both orchestrators. The
  `scripted-workflow` brain already reproduces workflow sessions exactly, which is the check
  that a stage change didn't break agent parity.
- The agent becomes the research subject when the question is about *choosing*: "can an agent
  pick which scenarios to render for this room better than the brief's table?", or "does
  adaptive spending of the render budget beat a fixed policy?". Compare it against the workflow
  on the same rooms and budget, using the `policyWouldDecide` field already in the traces.

## Open questions

- Do vendor catalogs include backlit or in-situ photos? If not, `transmitted` will mostly be
  estimated, and E0 should also check how good those estimates are.
- Can today's image-edit models render transmitted light convincingly, or do they default to
  opaque paint regardless of the prompt? E0 answers this as a side effect.
- Cost: 2 scenarios double renders per proposal. Is that within the per-round budget of 6, or
  should scenarios be rendered only for the finalists?
