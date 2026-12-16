import fs from "node:fs";
import path from "node:path";
import { RANKING_IMAGE_SIZES, encodeCatalogImage, encodeRoomImage } from "../../image-cache.js";
import { withCorrection } from "../correction.js";
import { stableStringify } from "../../mock-provider.js";
import { image, text } from "../../providers.js";
import { ROOT_DIR } from "../config.js";
import { nonEmpty } from "../schemas/index.js";
import { briefValues } from "./plan.js";

// CRITIQUE: VLM, a separate prompt (and by default a different provider) from the
// COMPOSE step it judges. Fixed, anchored rubric, four 1-5 scores and a verdict:
// ACCEPT, REVISE (with a hint for the next variant) or DROP. It judges design,
// not colour fidelity: renders reach it only after the faithfulness check passed.
//
// The verdict is set in code from the scores (config.critique.verdict = "code"), so
// the same rule applies to every provider and model. The model's own verdict is kept
// as modelVerdict for comparison. Advisory scores (installed, by default) are reported
// as caveats but never decide the verdict: without window measurements, length, mount
// and layering are guesses, and COMPOSE cannot change them anyway. Measured on live
// Gemini 3.1 Pro critiques of fixed renders: borderline renders flipped verdict about
// 30% of the time when the model chose the verdict (docs/v2-design.md, "Critique").

const inputSchema = {
  type: "object",
  required: ["brief", "direction", "proposal", "render", "roomPhoto"],
  properties: {
    brief: { $ref: "v2.brief" },
    direction: { $ref: "v2.direction" },
    proposal: { $ref: "v2.proposal" },
    render: { $ref: "v2.render" },
    roomPhoto: {
      type: "object",
      required: ["path", "sha256"],
      properties: { path: nonEmpty, sha256: { type: "string" }, roomId: { type: ["string", "null"] } }
    }
  },
  additionalProperties: false
};

const score = { type: "integer", minimum: 1, maximum: 5 };
export const critiqueResponseSchema = {
  type: "object",
  required: ["verdict", "scores", "reason"],
  properties: {
    verdict: { enum: ["ACCEPT", "REVISE", "DROP"] },
    scores: {
      type: "object",
      required: ["harmony", "intent", "roomFit", "installed"],
      properties: { harmony: score, intent: score, roomFit: score, installed: score },
      additionalProperties: false
    },
    reason: nonEmpty,
    revisionHint: { type: ["string", "null"] }
  },
  additionalProperties: false
};

export const SCORE_KEYS = ["harmony", "intent", "roomFit", "installed"];

// Anchored rubric: every level means the same thing to every model. Scores 2 and 4
// sit between the anchors.
export const RUBRIC = `Score each criterion 1-5. Use the anchors; 2 and 4 sit between them.
- harmony (the covering's colour and texture against the room's palette and materials)
  5 = looks chosen for this room; 3 = acceptable, neither helps nor hurts; 1 = clashes.
- intent (does this product deliver the direction's stated intent and colour strategy)
  5 = exactly the direction; 3 = recognisably the direction with one clear miss; 1 = a different direction, or no visible change from what the room already has.
- roomFit (room type and the Brief's needs: privacy, blackout, glare, moisture, safety)
  5 = meets every stated need; 3 = meets the high needs, misses a lesser one; 1 = fails a high need.
- installed (does it look plausibly installed: scale, placement, perspective)
  5 = could be a photo; 3 = believable with small oddities; 1 = clearly impossible.
Judge harmony, intent and roomFit on the product itself. Exact drop length, mount height, rod style
and how many panels or shades span a multi-part window are decided at installation, not by the
product choice: put them under installed only, and do not lower the other scores for them.
The outcome is computed from your scores: ACCEPT when harmony, intent and roomFit are all 3 or more,
otherwise REVISE (DROP if any is 1). installed is shown to the person as a caveat and does not decide it.
Also give your own verdict (ACCEPT, REVISE or DROP); it is recorded for comparison only.
For anything below ACCEPT, give a one-sentence revisionHint naming a better product choice (variant, colour or category).`;

// The verdict rule, shared by the stage and the noise tool (src/eval/critique-noise.js).
export function verdictFromScores(scores, { threshold = 3, dropAt = 1, advisory = ["installed"] } = {}) {
  const gating = SCORE_KEYS.filter((k) => !advisory.includes(k)).map((k) => scores[k]);
  if (gating.every((v) => v >= threshold)) return "ACCEPT";
  return gating.some((v) => v <= dropAt) ? "DROP" : "REVISE";
}

// A decision is borderline when one gating score could move it across the threshold.
export function isBorderline(scores, { threshold = 3, advisory = ["installed"] } = {}) {
  const gating = SCORE_KEYS.filter((k) => !advisory.includes(k)).map((k) => scores[k]);
  const min = Math.min(...gating);
  return min === threshold || min === threshold - 1;
}

// Per-criterion median of several samples (odd counts give a real score).
export function medianScores(samples) {
  const out = {};
  for (const k of SCORE_KEYS) {
    const v = samples.map((s) => s[k]).sort((a, b) => a - b);
    const m = v.length / 2;
    out[k] = v.length % 2 ? v[Math.floor(m)] : Math.round((v[m - 1] + v[m]) / 2);
  }
  return out;
}

export default {
  name: "critique",
  // 2: anchored rubric and code-set verdict (cached v1 answers are not reused).
  version: 2,
  kind: "llm",
  description:
    "Judge one rendered proposal against a fixed rubric (harmony with the palette, delivers the direction's intent, fits " +
    "the room type and needs, looks plausibly installed) and return ACCEPT, REVISE (with a hint for a better variant) or " +
    "DROP, with four 1-5 scores and a reason. Only for renders that passed the faithfulness check.",
  inputSchema,
  outputSchema: { $ref: "v2.critique" },
  fixtureSchema: critiqueResponseSchema,
  fallbackDescription: "no verdict (the proposal is marked unreviewed)",

  fixtureKey: (input) => ({
    photo: input.roomPhoto.sha256.slice(0, 16),
    directionId: input.direction.id,
    variantId: input.proposal.visual.variantId,
    renderAttempt: input.render.attempt
  }),

  // The verdict settings change the output, so they are part of the cache key.
  cacheKey: (input, ctx) => stableStringify({ input, stage: ctx.config.stages.critique, critique: rules(ctx.config) }),

  async run(input, ctx) {
    const opts = rules(ctx.config);
    const blocks = withCorrection(await buildBlocks(input, ctx), ctx);
    const ask = async () => {
      const response = await ctx.providers.llm({ blocks, fixtureKey: this.fixtureKey(input) });
      // gemini-3.1-pro-preview sometimes wraps the object in a one-element array.
      const raw = Array.isArray(response.result) && response.result.length === 1 ? response.result[0] : response.result;
      return raw || {};
    };

    const answers = [];
    for (let i = 0; i < opts.samples; i += 1) answers.push(await ask());
    // Only scores that validate are combined; a broken sample fails the attempt below.
    const valid = (a) => a.scores && SCORE_KEYS.every((k) => Number.isInteger(a.scores[k]));
    if (opts.verdict === "code" && answers.every(valid) && opts.borderlineSamples > 0 && isBorderline(medianScores(answers.map((a) => a.scores)), opts)) {
      for (let i = 0; i < opts.borderlineSamples; i += 1) answers.push(await ask());
    }

    const first = answers[0];
    if (opts.verdict === "model" || !answers.every(valid)) {
      return { ...base(input), verdict: first.verdict, scores: first.scores, reason: first.reason, revisionHint: first.revisionHint ?? null, source: "model" };
    }

    const scores = answers.length === 1 ? first.scores : medianScores(answers.map((a) => a.scores));
    const verdict = verdictFromScores(scores, opts);
    // Reason and hint come from the sample whose own scores agree with the outcome.
    const voice = answers.find((a) => verdictFromScores(a.scores, opts) === verdict) || first;
    const caveats = opts.advisory
      .filter((k) => scores[k] < opts.threshold)
      .map((k) => `${k} ${scores[k]}/5: ${voice.reason}`);
    return {
      ...base(input),
      verdict,
      scores,
      reason: voice.reason,
      revisionHint: verdict === "ACCEPT" ? null : voice.revisionHint ?? null,
      source: "model",
      verdictBy: "code",
      modelVerdict: voice.verdict ?? null,
      caveats,
      samples: answers.map((a) => ({ scores: a.scores, verdict: a.verdict ?? null }))
    };
  },

  // When the model sets the verdict, one that contradicts the rubric's rule is not
  // trusted. When code sets it, the model's verdict is only a recorded opinion.
  check(output, input, ctx) {
    if (rules(ctx.config).verdict !== "model") return [];
    if (output.verdict === "ACCEPT" && Object.values(output.scores).some((s) => s < 3)) {
      return [`ACCEPT with a score below 3 (${JSON.stringify(output.scores)}) contradicts the rubric`];
    }
    return [];
  },

  // No-model critic: accepts everything. The floor critique agreement must beat.
  async baseline(input) {
    return {
      proposalId: input.proposal.proposalId,
      renderId: input.render.renderId,
      verdict: "ACCEPT",
      scores: { harmony: 3, intent: 3, roomFit: 3, installed: 3 },
      reason: "No-model baseline critic: accepts every faithful render.",
      revisionHint: null,
      source: "baseline"
    };
  },

  async fallback(input) {
    return {
      proposalId: input.proposal.proposalId,
      renderId: input.render.renderId,
      verdict: "UNREVIEWED",
      scores: { harmony: 3, intent: 3, roomFit: 3, installed: 3 },
      reason: "Critique did not return a usable verdict; this proposal was not reviewed.",
      revisionHint: null,
      source: "fallback"
    };
  }
};

function base(input) {
  return { proposalId: input.proposal.proposalId, renderId: input.render.renderId };
}

function rules(config) {
  const c = config.critique || {};
  return {
    verdict: c.verdict ?? "code",
    threshold: c.threshold ?? 3,
    dropAt: c.dropAt ?? 1,
    advisory: c.advisory ?? ["installed"],
    samples: Math.max(1, c.samples ?? 1),
    borderlineSamples: Math.max(0, c.borderlineSamples ?? 0)
  };
}

async function buildBlocks({ brief, direction, proposal, render, roomPhoto }, ctx) {
  const visual = ctx.catalog.variants.get(proposal.visual.variantId);
  const functional = proposal.functional ? ctx.catalog.variants.get(proposal.functional.variantId) : null;
  const roomBytes = fs.readFileSync(path.resolve(ROOT_DIR, roomPhoto.path));
  const renderBytes = fs.readFileSync(path.join(ctx.paths.renders, render.imagePath));
  const blocks = [
    text(`You are the design critic of an interior-design agent for window coverings. You did not choose this proposal; judge it.

THE BRIEF:
${JSON.stringify(briefValues(brief), null, 2)}

DIRECTION ${direction.id}: ${direction.title} — ${direction.intent}
Colour strategy ${direction.colourStrategy}, light ${direction.lightLevel}, texture: ${direction.textureNote}

PROPOSAL: visual layer ${visual?.name} (${visual?.category}); functional layer ${functional ? `${functional.name} (${functional.category}), described only, not in the render` : "none"}.
Rationale given: ${proposal.rationale.map((r) => r.claim).join(" ")}

${RUBRIC}

The first image is the room before; the second is the visual layer's swatch; the third is the render.`),
    image(await encodeRoomImage(`data:image/jpeg;base64,${roomBytes.toString("base64")}`, 1024))
  ];
  if (visual?.swatchImagePath) blocks.push(image(await encodeCatalogImage(visual.swatchImagePath, RANKING_IMAGE_SIZES.swatch)));
  blocks.push(
    image(await encodeRoomImage(`data:image/jpeg;base64,${renderBytes.toString("base64")}`, 1024)),
    text('Return only JSON: {"scores": {"harmony": n, "intent": n, "roomFit": n, "installed": n}, "verdict": "ACCEPT|REVISE|DROP", "reason": "one or two sentences", "revisionHint": "a better product choice when not ACCEPT, else null"}')
  );
  return blocks;
}
