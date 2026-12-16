import { geminiBrain, workflowBrain } from "../agent/brains.js";
import { openingMessage, systemPrompt } from "../agent/prompt.js";
import { TOOLS, createToolbox } from "../agent/tools.js";
import { createBudget, priceOf } from "../runtime.js";
import { mergeGenerators } from "../concurrent.js";

// Tools whose calls for different directions / proposals do not touch each other.
const PARALLEL_SAFE = { retrieve_products: "directionId", compose_proposal: "directionId", render_proposal: "proposalId", critique_render: "proposalId" };

// The agent orchestrator: a model decides which stage runs next, through the tools
// in agent/tools.js. It reads and extends the same Session as workflow.js, emits the
// same events, and every stage still runs through the runtime, so the two are
// compared on equal terms. Only the choices differ, and the agent's choices are
// recorded as decisions (with what the fixed policy would have chosen).
//
// Brain: Gemini in live mode; in mock and baseline mode a scripted brain that makes
// the workflow's choices, so the orchestrator runs offline. ctx.agentBrain overrides.

export const name = "agent";

export async function* run(session, ctx) {
  session.orchestrator = name;
  const budget = createBudget(ctx.config.budget, session.budget);

  // Nothing to do: presented and no reaction waiting, or finished.
  if (!session.pendingReaction && ["await-reaction", "done"].includes(session.cursor.next)) {
    yield { type: "done", cursor: session.cursor, round: session.round };
    return;
  }

  const toolbox = createToolbox(session, ctx, budget);
  const brain = ctx.agentBrain || (ctx.config.mode === "live" ? geminiBrain(ctx.providers) : workflowBrain());
  brain.start({ system: systemPrompt(ctx.config), prompt: openingMessage(session, ctx.catalog), tools: TOOLS, session, config: ctx.config });

  const maxTurns = ctx.config.agent.maxTurns;
  let idle = 0;
  for (let turnNo = 1; turnNo <= maxTurns && !toolbox.run.ended; turnNo += 1) {
    const started = Date.now();
    const startedAt = new Date().toISOString();
    const turn = await brain.next();
    const record = recordTurn(ctx, session, { turnNo, turn, started, startedAt, brain: brain.name });
    yield { type: "agent", turn: turnNo, text: turn.text, reasons: turnReasons(turn), calls: turn.calls };

    if (turn.calls.length === 0) {
      idle += 1;
      if (idle >= 3) {
        yield warnEvent(session, "agent-stalled", `The agent made ${idle} turns without calling a tool${turn.finishReason ? ` (${turn.finishReason})` : ""}; stopped.`);
        break;
      }
      continue;
    }
    idle = 0;

    const results = [];
    const overlap = ctx.config.concurrency?.directions ?? 1;
    if (overlap > 1 && canOverlap(turn.calls)) {
      // One turn asked for the same independent tool on several directions: run them together.
      const calls = turn.calls;
      const values = yield* mergeGenerators(calls.map((call) => toolbox.call(call.name, call.args)));
      calls.forEach((call, i) => results.push({ name: call.name, args: call.args, result: values[i] }));
      for (const { name: tool, result } of results) yield { type: "tool-result", turn: turnNo, name: tool, ok: result.ok, error: result.error ?? null };
    } else for (const call of turn.calls) {
      // A round ends at present_to_user or done; later calls in the same turn are refused.
      const result = toolbox.run.ended ? { ok: false, error: "The round has ended; no further calls." } : yield* toolbox.call(call.name, call.args);
      results.push({ name: call.name, args: call.args, result });
      yield { type: "tool-result", turn: turnNo, name: call.name, ok: result.ok, error: result.error ?? null };
    }
    if (record) record.output.results = results.map(({ name: tool, result }) => ({ tool, ok: result.ok, error: result.error ?? null }));
    brain.respond(results);
    await ctx.checkpoint?.(session);
  }

  // Out of turns (or stalled) before the round ended: show what there is.
  if (!toolbox.run.ended) {
    yield warnEvent(session, "agent-turn-limit", `The agent did not finish the round within ${maxTurns} turns; presenting what it has.`);
    const result = yield* toolbox.call("present_to_user", { reason: "turn limit" });
    if (!result.ok) yield warnEvent(session, "agent-nothing-to-present", `Nothing could be presented: ${result.error}`);
  }

  await ctx.checkpoint?.(session);
  yield { type: "done", cursor: session.cursor, round: session.round };
}

function warnEvent(session, code, message) {
  const warning = { code, message, stage: null, directionId: null, proposalId: null, at: new Date().toISOString() };
  session.warnings.push(warning);
  return { type: "warning", warning };
}

// The agent's stated reason for each call of a turn, in order: the `why` every tool
// takes, or the `reason` of the decision tools. null when the model gave none (always
// null for the scripted brain). Model text, if any, stays in output.text.
export function turnReasons(turn) {
  return turn.calls.map((c) => c.args?.why ?? c.args?.reason ?? null);
}

// Each model turn is a stage record named "agent", so its tokens and cost land in
// the trace totals (byStage.agent) next to the stages it called.
function recordTurn(ctx, session, { turnNo, turn, started, startedAt, brain }) {
  if (!ctx.trace) return null;
  const estimated = priceOf(turn.model, turn.usage, ctx.config.prices);
  const mock = turn.provider === "mock";
  return ctx.trace.recordStage({
    stage: "agent",
    kind: "llm",
    round: session.round,
    startedAt,
    latencyMs: Date.now() - started,
    attempts: [
      {
        attempt: 1,
        provider: turn.provider,
        model: turn.model,
        wouldBe: mock ? { provider: ctx.config.agent.provider, model: ctx.config.agent.model } : null,
        usage: turn.usage || null,
        costUsd: mock ? 0 : estimated,
        estimatedCostUsd: estimated,
        latencyMs: Date.now() - started,
        valid: true,
        errors: []
      }
    ],
    input: { turn: turnNo, brain },
    output: { text: turn.text ?? null, reasons: turnReasons(turn), calls: turn.calls, finishReason: turn.finishReason ?? null },
    outcome: "ok",
    warnings: []
  });
}

function canOverlap(calls) {
  if (calls.length < 2 || !calls.every((c) => PARALLEL_SAFE[c.name] && c.name === calls[0].name)) return false;
  const keys = calls.map((c) => c.args?.[PARALLEL_SAFE[c.name]]);
  return keys.every(Boolean) && new Set(keys).size === keys.length;
}
