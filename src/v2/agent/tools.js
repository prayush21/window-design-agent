import { MockFixtureMissError } from "../../mock-provider.js";
import { decideAfterCritique, decideAfterRender } from "../policies/critique-verdict.js";
import { decideReentry } from "../policies/reaction-reentry.js";
import { LiveCallRefusedError } from "../providers.js";
import { BudgetExceededError, runStage } from "../runtime.js";
import { archiveRound } from "../session.js";
import { getStage } from "../stages/index.js";

// The agent's tools: the same stages the workflow runs, addressed by ID instead of
// by whole objects. A tool looks the objects up in the Session, runs the stage
// through the runtime (validation, retry, budget, cache, trace) and writes the
// output back, exactly as workflow.js does. The model only sees a short summary.
//
// Guardrails live here, not in the prompt: a call that breaks a rule (compose with
// no shortlist, critique an off-colour render, a revision past the limit) returns
// { ok: false, error } for the agent to recover from. It never throws.

export class ToolError extends Error {
  constructor(message) {
    super(message);
    this.name = "ToolError";
  }
}

const isFatal = (error) => error instanceof MockFixtureMissError || error instanceof LiveCallRefusedError;

const DIRECTION_ID = { type: "string", description: "A direction id from plan_directions, e.g. \"d1\"." };
const PROPOSAL_ID = { type: "string", description: "A proposal id from compose_proposal, e.g. \"p1\"." };
const REASON = { type: "string", description: "One or two sentences: why. Recorded in the trace and compared with the fixed workflow." };

// Every call carries a one-sentence `why` (what the agent expects, or why this next),
// unless the tool already takes a `reason` (the decision tools). This is how the
// agent's reasoning is captured: the model's own text parts are normally empty when it
// calls tools. `why` is required in the schema but never enforced at run time: a
// missing one is recorded as null, not turned into a tool error.
const WHY = {
  type: "string",
  description: "One short sentence, written before you see the result: what you expect this to show, or why this is the next step. Recorded in the trace."
};

function withWhy(tool) {
  const parameters = tool.parameters || { type: "object", properties: {} };
  if (parameters.properties.reason) return tool;
  return { ...tool, parameters: { ...parameters, properties: { why: WHY, ...parameters.properties }, required: [...(parameters.required || []), "why"] } };
}

const TOOL_DEFINITIONS = [
  {
    name: "perceive_room",
    description: "Look at the room photo: room type, window type and shape, window position, palette, materials, light and any existing covering. Run once, first."
  },
  {
    name: "write_brief",
    description:
      "Turn the room reading and the person's own words into the Brief: every field tagged stated, inferred or assumed. Needs perceive_room."
  },
  {
    name: "plan_directions",
    description:
      "Plan 3 design directions for the Brief, deliberately different from each other (colour strategy, light level, layers). " +
      "Close to the person's stated preferences when there are some; exploratory when there are none. Needs write_brief."
  },
  {
    name: "retrieve_products",
    description:
      "Shortlist real catalog products (5-8 per layer) for one direction, scored on colour, style, light and preference fit. " +
      "Needed before compose_proposal for that direction, and again after a reaction changes the Brief.",
    parameters: { type: "object", properties: { directionId: DIRECTION_ID }, required: ["directionId"] }
  },
  {
    name: "compose_proposal",
    description:
      "Pick concrete products from a direction's shortlist and write a rationale tied to Brief fields. Variants already proposed " +
      "for this direction are excluded automatically. To revise, first decide_proposal(revise) on the previous one, then pass the " +
      "critique's hint as revisionNote. Pass the person's reaction text as userFeedback when composing because of it.",
    parameters: {
      type: "object",
      properties: {
        directionId: DIRECTION_ID,
        revisionNote: { type: "string", description: "What to change from the previous proposal in this direction (usually the critique's revisionHint)." },
        userFeedback: { type: "string", description: "The person's own words about this direction, from their reaction." }
      },
      required: ["directionId"]
    }
  },
  {
    name: "render_proposal",
    description:
      "Render the proposal's products into the room photo (costs one render from the round's budget), then check that the " +
      "rendered covering kept the swatch colour. At most 2 renders per proposal. An off-colour render is a render problem, " +
      "not a design verdict: re-render once, or keep the proposal unreviewed.",
    parameters: { type: "object", properties: { proposalId: PROPOSAL_ID }, required: ["proposalId"] }
  },
  {
    name: "critique_render",
    description:
      "Have an independent model score the latest colour-faithful render of a proposal (harmony, intent, room fit, " +
      "installed look). The verdict ACCEPT, REVISE or DROP is computed from the scores; installed look is only a caveat. " +
      "Returns the verdict, scores, caveats, a reason and a revision hint.",
    parameters: { type: "object", properties: { proposalId: PROPOSAL_ID }, required: ["proposalId"] }
  },
  {
    name: "decide_proposal",
    description:
      "Decide a proposal's fate. accept: show it (needs a critique). revise: compose again in the same direction (limited " +
      "revisions per direction). drop: give up on it. keep-unreviewed: show it without a critique (no usable render, or the " +
      "render budget is spent). Every proposal needs a decision before present_to_user.",
    parameters: {
      type: "object",
      properties: {
        proposalId: PROPOSAL_ID,
        decision: { type: "string", enum: ["accept", "revise", "drop", "keep-unreviewed"] },
        reason: REASON
      },
      required: ["proposalId", "decision", "reason"]
    }
  },
  {
    name: "present_to_user",
    description:
      "Show the person 2-3 proposals: accepted ones first, the rest clearly marked. Ends this round; the next step is theirs.",
    parameters: { type: "object", properties: { reason: REASON }, required: ["reason"] }
  },
  {
    name: "apply_reaction",
    description: "Read the person's reaction (a pick, feedback text, or a corrected assumption) and update the Brief with it. Only when a reaction is waiting."
  },
  {
    name: "continue_after_reaction",
    description:
      "After apply_reaction, choose how to continue. replan: the room or needs changed, or the feedback is broad, so plan new " +
      "directions. recompose: only preferences changed, so keep the directions listed and try different products in them. " +
      "done: the person picked a proposal and nothing else changed.",
    parameters: {
      type: "object",
      properties: {
        next: { type: "string", enum: ["replan", "recompose", "done"] },
        directionIds: { type: "array", items: { type: "string" }, description: "For recompose: which directions to redo." },
        reason: REASON
      },
      required: ["next", "reason"]
    }
  }
];

export const TOOLS = TOOL_DEFINITIONS.map(withWhy);

/**
 * One run's toolbox. call(name, args) is an async generator: it yields the same
 * events the workflow yields and returns the result for the model.
 */
export function createToolbox(session, ctx, budget) {
  // Per-run state that is not part of the Session.
  const run = { ended: false, lastReaction: null, stale: new Set() };

  async function* step(stageName, input, meta = {}) {
    yield { type: "stage-start", stage: stageName, ...meta };
    const result = await runStage(getStage(stageName), input, { ...ctx, budget, round: session.round, meta });
    for (const warning of result.warnings) {
      session.warnings.push(warning);
      yield { type: "warning", warning };
    }
    yield { type: "stage-end", stage: stageName, outcome: result.outcome, ...meta };
    return result.output;
  }

  function warn(code, message, meta = {}) {
    const warning = { code, message, stage: null, directionId: meta.directionId ?? null, proposalId: meta.proposalId ?? null, at: new Date().toISOString() };
    session.warnings.push(warning);
    return { type: "warning", warning };
  }

  // The agent's decision, recorded like a policy decision so traces compare. The
  // fixed policy's answer on the same facts is kept alongside it.
  function decide(policy, decision, reason, meta, inputs) {
    const entry = {
      policy,
      decision,
      reason: reason || "(no reason given)",
      round: session.round,
      directionId: meta.directionId ?? null,
      proposalId: meta.proposalId ?? null,
      inputs: { by: "agent", ...inputs },
      at: new Date().toISOString()
    };
    session.decisions.push(entry);
    return { type: "decision", decision: entry };
  }

  const roundProposals = (directionId) =>
    session.proposals.filter((p) => p.round === session.round && (!directionId || p.directionId === directionId));

  function requireDirection(directionId) {
    const direction = session.directions.find((d) => d.id === directionId);
    if (!direction) throw new ToolError(`Unknown direction "${directionId}". Directions: ${session.directions.map((d) => d.id).join(", ") || "none yet (plan_directions)"}.`);
    return direction;
  }

  function requireProposal(proposalId) {
    const proposal = session.proposals.find((p) => p.proposalId === proposalId);
    if (!proposal) throw new ToolError(`Unknown proposal "${proposalId}".`);
    if (proposal.round !== session.round) throw new ToolError(`${proposalId} belongs to round ${proposal.round}; this is round ${session.round}.`);
    return proposal;
  }

  function requireUndecided(proposal) {
    if (proposal.status !== "proposed") throw new ToolError(`${proposal.proposalId} is already decided (${proposal.status}).`);
  }

  const latestRender = (proposalId) => session.renders.filter((r) => r.proposalId === proposalId).at(-1) || null;
  const faithOf = (renderId) => session.faithfulness.find((f) => f.renderId === renderId) || null;

  const handlers = {
    async *perceive_room() {
      session.environment = yield* step("perceive", { roomPhoto: session.input.roomPhoto });
      session.cursor = { next: "brief" };
      return { environment: clip(session.environment) };
    },

    async *write_brief() {
      if (!session.environment) throw new ToolError("No room reading yet: call perceive_room first.");
      session.brief = yield* step("brief", { environment: session.environment, userInput: session.input.userInput });
      yield { type: "brief", brief: session.brief };
      session.cursor = { next: "plan" };
      return { brief: summarizeBrief(session.brief) };
    },

    async *plan_directions() {
      if (!session.brief) throw new ToolError("No Brief yet: call write_brief first.");
      if (roundProposals().length > 0) throw new ToolError("This round already has proposals; directions can only be replanned after a reaction (continue_after_reaction: replan).");
      const previousDirections = session.history.flatMap((round) => round.directions || []);
      const output = yield* step("plan", { brief: session.brief, previousDirections });
      session.directions = output.directions;
      session.shortlists = {};
      run.stale.clear();
      yield { type: "directions", directions: session.directions };
      session.cursor = { next: "retrieve", directionIds: session.directions.map((d) => d.id) };
      return { directions: session.directions.map(summarizeDirection) };
    },

    async *retrieve_products({ directionId }) {
      const direction = requireDirection(directionId);
      // Variants the person has already seen in this direction, in earlier rounds.
      const exclude = [...new Set(session.proposals.filter((p) => p.directionId === directionId && p.round < session.round).map((p) => p.visual.variantId))];
      const shortlist = yield* step("retrieve", { brief: session.brief, direction, exclude }, { directionId });
      session.shortlists[directionId] = shortlist;
      run.stale.delete(directionId);
      yield { type: "shortlist", shortlist };
      session.cursor = { ...session.cursor, next: "compose" };
      return { directionId, excluded: exclude, layers: summarizeShortlist(shortlist) };
    },

    async *compose_proposal({ directionId, revisionNote = null, userFeedback = null }) {
      const direction = requireDirection(directionId);
      const shortlist = session.shortlists[directionId];
      if (!shortlist || run.stale.has(directionId)) throw new ToolError(`No current shortlist for ${directionId}: call retrieve_products first.`);

      const previous = roundProposals(directionId).at(-1);
      if (previous && !["revised", "dropped"].includes(previous.status)) {
        throw new ToolError(`${previous.proposalId} in ${directionId} is ${previous.status}. Compose again only after decide_proposal(revise or drop) on it.`);
      }
      const attempt = roundProposals(directionId).length + 1;
      const maxRevisions = ctx.config.budget.maxRevisionsPerDirection;
      if (attempt > maxRevisions + 1) throw new ToolError(`${directionId} has used its ${maxRevisions} revision(s) this round.`);

      // Every variant already proposed in this direction, in any round.
      const exclude = [...new Set(session.proposals.filter((p) => p.directionId === directionId).map((p) => p.visual.variantId))];
      const proposal = yield* step(
        "compose",
        { brief: session.brief, direction, shortlist, roomPhoto: session.input.roomPhoto, round: session.round, attempt, exclude, feedback: userFeedback || null, critiqueHint: revisionNote || null },
        { directionId }
      );
      session.proposals.push(proposal);
      yield { type: "proposal", proposal };
      return { proposal: summarizeProposal(proposal, ctx.catalog) };
    },

    async *render_proposal({ proposalId }) {
      const proposal = requireProposal(proposalId);
      requireUndecided(proposal);
      const meta = { directionId: proposal.directionId, proposalId };
      const attempt = session.renders.filter((r) => r.proposalId === proposalId).length + 1;
      if (attempt > 2) throw new ToolError(`${proposalId} has been rendered twice already (the limit). Critique a faithful render or keep it unreviewed.`);

      let render;
      try {
        render = yield* step("render", { roomPhoto: session.input.roomPhoto, proposal, windowRegion: session.brief.windowRegion.value, attempt }, meta);
      } catch (error) {
        if (error instanceof BudgetExceededError) {
          yield warn("render-budget", `${proposalId} not rendered: ${error.message}`, meta);
          throw new ToolError(`Render budget spent: ${error.message}`);
        }
        if (isFatal(error)) throw error;
        yield warn("render-failed", `${proposalId} render ${attempt} failed: ${error.message}`, meta);
        throw new ToolError(`Render failed: ${error.message}`);
      }
      session.renders.push(render);
      yield { type: "render", render };

      if (!ctx.config.critique.enabled) return { renderId: render.renderId, attempt, colourCheck: null };
      const faith = yield* step("faithfulness", { render, windowRegion: session.brief.windowRegion.value, roomPhoto: session.input.roomPhoto }, meta);
      session.faithfulness.push(faith);
      yield { type: "faithfulness", faithfulness: faith };
      if (!faith.pass) yield warn("render-off-colour", `${proposalId} render ${attempt}: ΔE ${faith.deltaE} > ${faith.threshold}`, meta);
      return {
        renderId: render.renderId,
        attempt,
        colourCheck: { pass: faith.pass, deltaE: faith.deltaE, threshold: faith.threshold },
        next: faith.pass ? "critique_render" : attempt < 2 ? "render_proposal again, or keep-unreviewed" : "keep-unreviewed (render limit reached)"
      };
    },

    async *critique_render({ proposalId }) {
      if (!ctx.config.critique.enabled) throw new ToolError("Critique is turned off for this run; use keep-unreviewed.");
      const proposal = requireProposal(proposalId);
      requireUndecided(proposal);
      const render = latestRender(proposalId);
      if (!render) throw new ToolError(`${proposalId} has no render yet: call render_proposal first.`);
      const faith = faithOf(render.renderId);
      if (faith && !faith.pass) throw new ToolError(`${render.renderId} changed the colour (ΔE ${faith.deltaE}); a render problem is not a design verdict. Re-render or keep it unreviewed.`);
      if (session.critiques.some((c) => c.renderId === render.renderId)) throw new ToolError(`${render.renderId} is already critiqued; decide_proposal next.`);

      const direction = requireDirection(proposal.directionId);
      const critique = yield* step(
        "critique",
        { brief: session.brief, direction, proposal, render, roomPhoto: session.input.roomPhoto },
        { directionId: proposal.directionId, proposalId }
      );
      session.critiques.push(critique);
      yield { type: "critique", critique };
      return { verdict: critique.verdict, scores: critique.scores, reason: critique.reason, revisionHint: critique.revisionHint ?? null };
    },

    async *decide_proposal({ proposalId, decision, reason }) {
      const proposal = requireProposal(proposalId);
      requireUndecided(proposal);
      const meta = { directionId: proposal.directionId, proposalId };
      const critique = session.critiques.filter((c) => c.proposalId === proposalId).at(-1) || null;

      if (decision === "accept" && !critique) throw new ToolError(`${proposalId} has no critique: critique it, or use keep-unreviewed.`);
      if (decision === "revise") {
        const used = budget.revisionsUsed(proposal.directionId);
        if (used >= ctx.config.budget.maxRevisionsPerDirection) throw new ToolError(`${proposal.directionId} has no revisions left (${used} used). Accept, drop or keep it unreviewed.`);
      }
      const status = { accept: "accepted", revise: "revised", drop: "dropped", "keep-unreviewed": "unreviewed" }[decision];
      if (!status) throw new ToolError(`Unknown decision "${decision}".`);

      // What the fixed workflow policy would have decided on the same facts.
      // With no critique, the policy that applies is the one after the render: it covers
      // an off-colour render, which the workflow keeps unrendered (= accept-unreviewed).
      let policyWouldDecide = null;
      let policyStage = null;
      if (!critique) {
        const renders = session.renders.filter((r) => r.proposalId === proposalId);
        const faith = renders.length > 0 ? faithOf(renders.at(-1).renderId) : null;
        if (faith) {
          const { decision: afterRender } = decideAfterRender({ faithfulness: faith, renderAttempt: renders.length, rendersRemaining: budget.rendersRemaining() });
          policyWouldDecide = afterRender === "unrendered" ? "accept-unreviewed" : afterRender;
          policyStage = "render";
        } else if (ctx.config.critique.enabled === false || renders.length === 0) {
          // No usable render or critique is off: the workflow shows it unreviewed.
          policyWouldDecide = "accept-unreviewed";
          policyStage = renders.length === 0 ? "no-render" : "critique-off";
        }
      } else {
        policyStage = "critique";
        const tried = new Set(session.proposals.filter((p) => p.directionId === proposal.directionId).map((p) => p.visual.variantId));
        policyWouldDecide = decideAfterCritique({
          critique,
          revisionsUsed: budget.revisionsUsed(proposal.directionId),
          maxRevisions: ctx.config.budget.maxRevisionsPerDirection,
          rendersRemaining: budget.rendersRemaining(),
          candidatesLeft: (session.shortlists[proposal.directionId]?.layers.visual.candidates || []).filter((c) => !tried.has(c.variantId)).length
        }).decision;
      }

      proposal.status = status;
      if (decision === "revise") budget.recordRevision(proposal.directionId);
      yield decide("critique-verdict", decision === "keep-unreviewed" ? "accept-unreviewed" : decision, reason, meta, {
        verdict: critique?.verdict ?? null,
        scores: critique?.scores ?? null,
        rendersRemaining: budget.rendersRemaining(),
        policyWouldDecide,
        policyStage
      });
      return { proposalId, status };
    },

    async *present_to_user({ reason } = {}) {
      if (!session.brief || session.directions.length === 0) throw new ToolError("Nothing to present: no Brief or directions yet.");
      const directionIds = new Set(session.directions.map((d) => d.id));
      if (!session.proposals.some((p) => directionIds.has(p.directionId))) throw new ToolError("Nothing to present: compose at least one proposal first.");

      // Anything left undecided is shown unreviewed, and says so.
      for (const proposal of roundProposals().filter((p) => p.status === "proposed")) {
        proposal.status = "unreviewed";
        yield warn("agent-undecided", `${proposal.proposalId} was presented without a decision; shown unreviewed.`, { directionId: proposal.directionId, proposalId: proposal.proposalId });
      }

      session.presentation = yield* step("present", {
        brief: session.brief,
        directions: session.directions,
        proposals: session.proposals,
        renders: session.renders,
        faithfulness: session.faithfulness,
        critiques: session.critiques,
        round: session.round,
        critiqueEnabled: ctx.config.critique.enabled
      });
      yield { type: "presentation", presentation: session.presentation };
      session.cursor = { next: "await-reaction" };
      run.ended = true;
      return { presented: session.presentation.items.map((item) => ({ proposalId: item.proposalId, status: item.status })), note: reason || null };
    },

    async *apply_reaction() {
      if (!session.pendingReaction) throw new ToolError("No reaction is waiting.");
      const reaction = {
        reactionId: `re${session.reactions.length + 1}`,
        round: session.round,
        proposalId: null,
        text: null,
        at: new Date().toISOString(),
        ...session.pendingReaction
      };
      delete session.pendingReaction;

      let out;
      try {
        out = yield* step("react", { brief: session.brief, reaction, proposals: session.proposals });
      } catch (error) {
        if (isFatal(error)) throw error;
        yield warn("reaction-rejected", `Reaction not applied: ${error.message}`);
        session.cursor = { next: "await-reaction" };
        run.ended = true;
        throw new ToolError(`The reaction could not be applied (${error.message}); waiting for the person again.`);
      }
      session.reactions.push(reaction);
      session.brief = out.brief;
      yield { type: "brief", brief: session.brief };
      run.lastReaction = { reaction, out };
      return {
        reaction: { kind: reaction.kind, proposalId: reaction.proposalId, text: reaction.text },
        changes: out.changes,
        targetDirectionId: out.targetDirectionId ?? null,
        unparsed: out.unparsed ?? null,
        directions: session.directions.map((d) => d.id)
      };
    },

    async *continue_after_reaction({ next, directionIds, reason }) {
      if (!run.lastReaction) throw new ToolError("Call apply_reaction first.");
      const { reaction, out } = run.lastReaction;
      const policy = decideReentry({
        reaction: { kind: reaction.kind, proposalId: reaction.proposalId, text: reaction.text },
        changes: out.changes,
        targetDirectionId: out.targetDirectionId,
        directionIds: session.directions.map((d) => d.id),
        unparsed: out.unparsed
      });
      const meta = { directionId: out.targetDirectionId ?? null, proposalId: reaction.proposalId };
      const inputs = { changes: out.changes.map((c) => c.field), policyWouldDecide: policy.decision };

      if (next === "done") {
        yield decide("reaction-reentry", "done", reason, meta, inputs);
        session.cursor = { next: "done" };
        run.ended = true;
        return { next: "done" };
      }
      if (next === "replan") {
        yield decide("reaction-reentry", "plan", reason, meta, inputs);
        archiveRound(session);
        run.lastReaction = null;
        session.cursor = { next: "plan" };
        return { next: "plan_directions", round: session.round, rendersRemaining: budget.rendersRemaining() };
      }
      if (next === "recompose") {
        const ids = directionIds?.length ? directionIds : out.targetDirectionId ? [out.targetDirectionId] : session.directions.map((d) => d.id);
        ids.forEach(requireDirection);
        yield decide("reaction-reentry", "compose", reason, meta, { ...inputs, directionIds: ids });
        archiveRound(session, { keepDirections: true });
        run.lastReaction = null;
        for (const d of session.directions) run.stale.add(d.id);
        session.cursor = { next: "retrieve", directionIds: ids };
        return { next: "retrieve_products then compose_proposal", directionIds: ids, round: session.round, rendersRemaining: budget.rendersRemaining() };
      }
      throw new ToolError(`Unknown next step "${next}".`);
    }
  };

  async function* call(name, args = {}) {
    const handler = handlers[name];
    if (!handler) return { ok: false, error: `Unknown tool "${name}".` };
    try {
      const result = yield* handler(args || {});
      return { ok: true, ...result, rendersRemaining: budget.rendersRemaining() };
    } catch (error) {
      if (isFatal(error)) throw error;
      if (!(error instanceof ToolError)) yield warn("tool-failed", `${name}: ${error.message}`);
      return { ok: false, error: error.message, rendersRemaining: budget.rendersRemaining() };
    }
  }

  return { call, run, definitions: TOOLS };
}

// ------------------------------------------------------------------ summaries

export function summarizeBrief(brief) {
  const walk = (node) => {
    if (node && typeof node === "object" && "value" in node && "source" in node) {
      return { value: node.value, source: node.source };
    }
    return Object.fromEntries(Object.entries(node || {}).map(([key, child]) => [key, walk(child)]));
  };
  const { windowRegion: _region, ...rest } = brief;
  return walk(rest);
}

export function summarizeDirection(d) {
  return { id: d.id, title: d.title, intent: d.intent, layers: d.layers, colourStrategy: d.colourStrategy, lightLevel: d.lightLevel };
}

function summarizeShortlist(shortlist) {
  const layer = (l) =>
    l && {
      considered: l.considered,
      // The agent only needs enough to judge the direction; compose_proposal reads the full
      // shortlist from the Session. Fewer candidates and fields keep every later turn cheaper.
      top: l.candidates.slice(0, 3).map((c) => ({ variantId: c.variantId, name: c.name, colorFamily: c.colorFamily, score: Math.round(c.score * 100) / 100 }))
    };
  return { visual: layer(shortlist.layers.visual), functional: layer(shortlist.layers.functional) };
}

export function summarizeProposal(p, catalog) {
  const ref = (r) => {
    if (!r) return null;
    const v = catalog?.getVariant(r.productId, r.variantId);
    return { productId: r.productId, variantId: r.variantId, product: v?.productDisplayName ?? null, colour: v?.name ?? null, colourFamily: v?.colorFamily ?? null, opacity: v?.opacity ?? null, category: v?.category ?? null, hex: v?.hex ?? null };
  };
  return {
    proposalId: p.proposalId,
    directionId: p.directionId,
    attempt: p.attempt,
    status: p.status,
    visual: ref(p.visual),
    functional: ref(p.functional),
    rationale: p.rationale.map((r) => r.claim),
    source: p.source
  };
}

// Model-facing copy of an arbitrary object: long strings and arrays cut short.
function clip(value, depth = 0) {
  if (typeof value === "string") return value.length > 300 ? `${value.slice(0, 300)}…` : value;
  if (Array.isArray(value)) return value.slice(0, 8).map((v) => clip(v, depth + 1));
  if (value && typeof value === "object") {
    if (depth > 4) return "…";
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clip(v, depth + 1)]));
  }
  return value;
}
