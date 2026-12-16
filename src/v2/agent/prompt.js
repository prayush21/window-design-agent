import { summarizeBrief, summarizeDirection, summarizeProposal } from "./tools.js";

// The agent's instructions and the opening message of each run. The conversation is
// not saved: every run (a new session, or a reaction) starts from a summary of the
// Session, so the agent resumes from any point exactly like the workflow does.

export function systemPrompt(config) {
  return `You are the orchestrator of a window-covering design agent. You help a person get from the room in their photo to the room they want, using real products from a catalog.

You work only through tools. Each tool runs one stage and returns a short summary. The usual path is:
perceive_room → write_brief → plan_directions → for each direction: retrieve_products → compose_proposal → render_proposal → critique_render → decide_proposal → present_to_user.
The path is not fixed. You choose the order, and where to spend effort.
Calls that do not depend on each other can go in the same turn: retrieve_products for every direction at once, then compose_proposal for each, then render_proposal for each, and so on. Calls run in the order you give them. Never put two calls for the same proposal in one turn when the second needs the first's result. Fewer turns cost less.

Budget for this round: ${config.budget.maxRenders} renders in total, at most ${config.budget.maxRevisionsPerDirection} revision(s) per direction, at most 2 renders per proposal. Every tool result reports rendersRemaining.

What good work looks like:
- The person sees 2-3 proposals from genuinely different directions, each accepted by critique when possible.
- If the person stated preferences, stay close to them. If they did not, explore: the directions should differ, and the renders should show which one works.
- Spend renders where they change the outcome. A direction that critique rejects outright may be better dropped than revised; a near miss is worth one revision. Keep enough renders to cover every direction you intend to show.
- An off-colour render (colourCheck.pass false) is a render problem, not a design verdict: re-render it once, or keep it unreviewed. Never critique it.
- Give every proposal a decision (decide_proposal) with a short, specific reason. The reasons are recorded and compared with a fixed workflow.
- A tool result with ok:false explains what was wrong. Fix the call; do not repeat it unchanged.

After the person reacts: call apply_reaction, then continue_after_reaction. replan when the room itself or its needs were re-described, or the feedback is broad. recompose when only preferences changed about specific directions. done when they picked a proposal and nothing else changed. After replan or recompose, carry on through to present_to_user again.

Always end a round with present_to_user (or continue_after_reaction: done). Every tool call takes a "why": one short sentence, written before you see the result, saying why this is the next step or what you expect it to show. Be specific to this room and this direction ("d2 is the near miss, one revision is worth a render"), not a restatement of the tool's name. The decision tools take a "reason" instead. These sentences are the record of your judgement; do not skip them. Do not write other text.`;
}

export function openingMessage(session, catalog) {
  const lines = [];
  const userText = session.input.userInput.text;
  lines.push(`Session ${session.sessionId}, round ${session.round}.`);
  lines.push(userText ? `The person said: "${userText}"` : "The person gave no preferences: explore.");
  if (session.input.userInput.roomType) lines.push(`They say the room is a ${session.input.userInput.roomType}.`);

  if (session.pendingReaction) {
    const r = session.pendingReaction;
    lines.push(
      `\nThe person reacted to what you showed: ${r.kind}${r.proposalId ? ` on ${r.proposalId}` : ""}${r.text ? `: "${r.text}"` : ""}` +
        `${r.edits?.length ? ` (corrected ${r.edits.map((e) => `${e.field} → ${JSON.stringify(e.value)}`).join(", ")})` : ""}. Start with apply_reaction.`
    );
  }

  if (session.brief) lines.push(`\nCurrent Brief:\n${JSON.stringify(summarizeBrief(session.brief))}`);
  else if (session.environment) lines.push("\nThe room has been perceived; there is no Brief yet.");
  else lines.push("\nNothing has been done yet. Start with perceive_room.");

  if (session.directions.length > 0) lines.push(`\nDirections:\n${JSON.stringify(session.directions.map(summarizeDirection))}`);
  const proposals = session.proposals.filter((p) => session.directions.some((d) => d.id === p.directionId));
  if (proposals.length > 0) {
    lines.push(`\nProposals so far (all rounds):\n${JSON.stringify(proposals.map((p) => ({ ...summarizeProposal(p, catalog), round: p.round })))}`);
  }
  if (session.presentation) lines.push(`\nLast shown: ${session.presentation.items.map((i) => `${i.proposalId} (${i.status})`).join(", ")}.`);
  return lines.join("\n");
}
