import { decideAfterCritique, decideAfterRender } from "../policies/critique-verdict.js";
import { decideReentry } from "../policies/reaction-reentry.js";
import { functionResponses } from "./gemini.js";

// A brain decides the agent's next tool calls. The orchestrator drives it:
//   start({ system, prompt, tools, session, config })
//   next()            → { text, calls: [{ name, args }], provider, model, usage, finishReason }
//   respond(results)  ← [{ name, args, result }] for the calls of the last turn
//
// gemini   the live brain: a Gemini tool-calling conversation (paid; live mode only).
// workflow a scripted brain that makes the fixed workflow's choices through the
//          tools. It is how mock mode and tests run the agent orchestrator offline,
//          and it checks the tools can reproduce the workflow exactly.
// replay   a fixed list of turns, for tests of the guardrails.

export function geminiBrain(providers) {
  let system;
  let tools;
  const contents = [];
  return {
    name: "gemini",
    start(opts) {
      system = opts.system;
      tools = opts.tools;
      contents.push({ role: "user", parts: [{ text: opts.prompt }] });
    },
    async next() {
      const turn = await providers.agentTurn({ system, contents, tools });
      // The model's content goes back verbatim (thought signatures included).
      contents.push(turn.content);
      if (turn.calls.length === 0) {
        // A turn with no call gets a nudge, so the conversation stays user/model.
        contents.push({ role: "user", parts: [{ text: "Continue by calling a tool. To end the round, call present_to_user." }] });
      }
      return turn;
    },
    respond(results) {
      contents.push(functionResponses(results.map(({ name, result }) => ({ name, result }))));
    }
  };
}

export function replayBrain(turns) {
  let i = 0;
  return {
    name: "replay",
    start() {},
    async next() {
      const turn = turns[i++];
      if (!turn) return { text: "(script ended)", calls: [], provider: "mock", model: "replay", usage: null };
      return { text: turn.text ?? null, calls: turn.calls, provider: "mock", model: "replay", usage: null };
    },
    respond() {}
  };
}

/**
 * Makes the fixed workflow's choices, one tool call per turn, by reading the
 * Session and the last tool result. Same order, same policies, same stage inputs,
 * so on the mock fixtures it produces the same session as workflow.js.
 */
export function workflowBrain() {
  let session;
  let config;
  let last = null;
  // Per-run memory, as the workflow keeps in its cursor.
  let targets = null;
  let feedback = {};
  const retrieved = new Set();
  const gaveUp = new Set();

  const call = (name, args = {}, text = null) => ({ text, calls: [{ name, args }], provider: "mock", model: "scripted-workflow", usage: null });

  function nextFor(directionId) {
    if (gaveUp.has(directionId)) return null;

    const proposals = session.proposals.filter((p) => p.round === session.round && p.directionId === directionId);
    const proposal = proposals.at(-1);
    if (!proposal || proposal.status === "revised") {
      if (last?.name === "compose_proposal" && last.args.directionId === directionId && !last.result.ok) {
        gaveUp.add(directionId);
        return null;
      }
      const critique = proposal && session.critiques.filter((c) => c.proposalId === proposal.proposalId).at(-1);
      const args = { directionId };
      if (critique) args.revisionNote = critique.revisionHint || critique.reason;
      if (feedback[directionId]) args.userFeedback = feedback[directionId];
      return call("compose_proposal", args);
    }
    if (proposal.status !== "proposed") return null;

    const id = proposal.proposalId;
    const renders = session.renders.filter((r) => r.proposalId === id);
    const render = renders.at(-1);
    // A render that failed or ran out of budget: shown unreviewed.
    if (last?.name === "render_proposal" && last.args.proposalId === id && !last.result.ok) {
      return call("decide_proposal", { proposalId: id, decision: "keep-unreviewed", reason: last.result.error });
    }
    if (!render) return call("render_proposal", { proposalId: id });
    if (!config.critique.enabled) return call("decide_proposal", { proposalId: id, decision: "keep-unreviewed", reason: "critique is off" });

    const critique = session.critiques.find((c) => c.renderId === render.renderId);
    if (!critique) {
      const faith = session.faithfulness.find((f) => f.renderId === render.renderId);
      if (faith && !faith.pass) {
        const rendersRemaining = config.budget.maxRenders - session.budget.rendersUsed;
        const { decision, reason } = decideAfterRender({ faithfulness: faith, renderAttempt: renders.length, rendersRemaining });
        if (decision === "rerender") return call("render_proposal", { proposalId: id });
        return call("decide_proposal", { proposalId: id, decision: "keep-unreviewed", reason });
      }
      if (last?.name === "critique_render" && last.args.proposalId === id && !last.result.ok) {
        return call("decide_proposal", { proposalId: id, decision: "keep-unreviewed", reason: last.result.error });
      }
      return call("critique_render", { proposalId: id });
    }

    const tried = new Set(session.proposals.filter((p) => p.directionId === directionId).map((p) => p.visual.variantId));
    const { decision, reason } = decideAfterCritique({
      critique,
      revisionsUsed: session.budget.revisions[directionId] || 0,
      maxRevisions: config.budget.maxRevisionsPerDirection,
      rendersRemaining: config.budget.maxRenders - session.budget.rendersUsed,
      candidatesLeft: session.shortlists[directionId].layers.visual.candidates.filter((c) => !tried.has(c.variantId)).length
    });
    const mapped = { accept: "accept", revise: "revise", drop: "drop", "stop-unapproved": "keep-unreviewed", "accept-unreviewed": "keep-unreviewed" }[decision];
    // stop-unapproved keeps the proposal as "revised" in the workflow; the agent has no
    // such status, so it is shown unreviewed. A known, visible difference.
    return call("decide_proposal", { proposalId: id, decision: mapped, reason });
  }

  return {
    name: "scripted-workflow",
    start(opts) {
      session = opts.session;
      config = opts.config;
    },
    async next() {
      if (session.pendingReaction) return call("apply_reaction");
      if (last?.name === "apply_reaction" && last.result.ok) {
        const r = last.result;
        const { decision, reason, directionIds } = decideReentry({
          reaction: r.reaction,
          changes: r.changes,
          targetDirectionId: r.targetDirectionId,
          directionIds: r.directions,
          unparsed: r.unparsed
        });
        const next = { done: "done", plan: "replan", compose: "recompose" }[decision];
        if (next === "recompose") {
          targets = directionIds;
          feedback = r.reaction.text && r.targetDirectionId ? { [r.targetDirectionId]: r.reaction.text } : {};
        }
        return call("continue_after_reaction", { next, reason, ...(next === "recompose" ? { directionIds } : {}) });
      }
      if (!session.environment) return call("perceive_room");
      if (!session.brief) return call("write_brief");
      if (session.directions.length === 0) return call("plan_directions");

      // As the workflow does: shortlist every target direction, then design each.
      const ids = targets || session.directions.map((d) => d.id);
      const unretrieved = ids.find((id) => !retrieved.has(id));
      if (unretrieved) return call("retrieve_products", { directionId: unretrieved });
      for (const directionId of ids) {
        const turn = nextFor(directionId);
        if (turn) return turn;
      }
      return call("present_to_user", { reason: "every direction has a decided proposal" });
    },
    respond(results) {
      last = results.at(-1);
      if (last?.name === "retrieve_products" && last.result.ok) retrieved.add(last.args.directionId);
      if (last?.name === "plan_directions" && last.result.ok) {
        retrieved.clear();
        targets = null;
      }
      if (last?.name === "continue_after_reaction" && last.result.ok) retrieved.clear();
    }
  };
}
