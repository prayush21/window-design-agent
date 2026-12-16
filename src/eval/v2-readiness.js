import { mean } from "./v2-metrics.js";

// Readiness bars from docs/comparison-study-plan.md, per orchestrator, from traces alone.
//   workflow: >= 90% of live sessions finish with no fallback on PERCEIVE, COMPOSE or CRITIQUE
//   agent:    >= 90% finish under maxTurns; guardrail errors per session; agreement with
//             the fixed policy (inputs.policyWouldDecide) on the same facts
// Plus what every comparison needs next to it: cost, time, renders, and the person's picks.

const BAR = 0.9;
// A rate over a handful of sessions is not evidence; below this the verdict is "too few".
const MIN_SESSIONS = 10;
const FALLBACK_STAGES = ["perceive", "compose", "critique"];
const AGENT_STOPS = ["agent-turn-limit", "agent-stalled"];

export function readiness(traces) {
  const groups = new Map();
  for (const t of traces) {
    const key = t.orchestrator || "workflow";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }
  return [...groups].map(([orchestrator, group]) => summarizeGroup(orchestrator, group));
}

function summarizeGroup(orchestrator, traces) {
  const sessions = traces.map((t) => {
    const warnings = t.warnings || [];
    const crashed = warnings.some((w) => w.code === "run-error");
    const finished = !crashed && Boolean(t.presentation?.items?.length);
    const fallbacks = warnings.filter((w) => w.code === "fallback" && FALLBACK_STAGES.includes(w.stage)).map((w) => w.stage);
    const agentTurns = (t.stages || []).filter((s) => s.stage === "agent");
    const guardrailErrors = agentTurns.flatMap((s) => s.output?.results || []).filter((r) => r.ok === false).length;
    const agentDecisions = (t.decisions || []).filter((d) => d.inputs?.by === "agent");
    const compared = agentDecisions.filter((d) => d.inputs.policyWouldDecide != null);
    const picks = (t.reactions || []).filter((r) => r.kind === "pick").length;
    return {
      sessionId: t.sessionId,
      room: t.roomPhoto?.roomId ?? null,
      crashed,
      finished,
      clean: finished && fallbacks.length === 0,
      fallbacks,
      stoppedEarly: warnings.some((w) => AGENT_STOPS.includes(w.code)),
      renderFailures: warnings.filter((w) => w.code === "render-failed").length,
      guardrailErrors,
      agentTurns: agentTurns.length,
      agreements: compared.filter((d) => d.inputs.policyWouldDecide === d.decision).length,
      compared: compared.length,
      disagreements: compared
        .filter((d) => d.inputs.policyWouldDecide !== d.decision)
        .map((d) => ({ sessionId: t.sessionId, agent: d.decision, policy: d.inputs.policyWouldDecide, reason: d.inputs.reason ?? d.reason ?? null })),
      costUsd: t.totals?.costUsd ?? null,
      latencyMs: t.totals?.latencyMs ?? null,
      renders: t.totals?.renders ?? null,
      picks,
      feedback: (t.reactions || []).filter((r) => r.kind === "feedback").length
    };
  });

  const n = sessions.length;
  const share = (f) => (n ? sessions.filter(f).length / n : null);
  const sum = (f) => sessions.reduce((a, s) => a + f(s), 0);
  const nums = (f) => sessions.map(f).filter((v) => typeof v === "number");
  const compared = sum((s) => s.compared);

  const out = {
    orchestrator,
    sessions: n,
    crashed: sessions.filter((s) => s.crashed).length,
    finishedRate: share((s) => s.finished),
    cleanRate: share((s) => s.clean),
    fallbacks: countBy(sessions.flatMap((s) => s.fallbacks)),
    renderFailures: sum((s) => s.renderFailures),
    meanCostUsd: mean(nums((s) => s.costUsd)),
    meanLatencyMs: mean(nums((s) => s.latencyMs)),
    meanRenders: mean(nums((s) => s.renders)),
    picks: sum((s) => s.picks),
    feedback: sum((s) => s.feedback),
    rows: sessions
  };
  if (orchestrator === "agent") {
    out.withinTurnsRate = share((s) => s.finished && !s.stoppedEarly);
    out.guardrailErrorsPerSession = n ? sum((s) => s.guardrailErrors) / n : null;
    out.meanAgentTurns = mean(nums((s) => s.agentTurns));
    out.policyAgreement = compared ? sum((s) => s.agreements) / compared : null;
    out.decisionsCompared = compared;
    out.disagreements = sessions.flatMap((s) => s.disagreements);
  }
  out.bar = barCheck(out);
  return out;
}

function barCheck(g) {
  if (g.sessions === 0) return { ready: false, why: "no sessions" };
  const few = g.sessions < MIN_SESSIONS ? `; too few sessions to judge (need ${MIN_SESSIONS})` : "";
  if (g.orchestrator === "agent") {
    const ok = !few && g.withinTurnsRate >= BAR && g.policyAgreement != null;
    return {
      ready: ok,
      why: `${pct(g.withinTurnsRate)} finished within turns (bar ${pct(BAR)}); agreement ${g.policyAgreement == null ? "not measured" : `${pct(g.policyAgreement)} of ${g.decisionsCompared}`}${few}`
    };
  }
  return { ready: !few && g.cleanRate >= BAR, why: `${pct(g.cleanRate)} finished with no PERCEIVE/COMPOSE/CRITIQUE fallback (bar ${pct(BAR)})${few}` };
}

export function readinessLines(groups) {
  const lines = ["", "  readiness (docs/comparison-study-plan.md)"];
  for (const g of groups) {
    lines.push(
      `    ${g.orchestrator.padEnd(9)} ${g.bar.ready ? "READY    " : "NOT READY"} ${g.sessions} sessions · ${g.bar.why}`,
      `              finished ${pct(g.finishedRate)} · crashed ${g.crashed} · fallbacks ${fmtCounts(g.fallbacks)} · render failures ${g.renderFailures}`,
      `              per session: $${num(g.meanCostUsd)} · ${g.meanLatencyMs == null ? "—" : `${Math.round(g.meanLatencyMs / 1000)}s`} · ${num(g.meanRenders, 1)} renders · picks ${g.picks} · feedback ${g.feedback}`
    );
    if (g.orchestrator === "agent") {
      lines.push(`              ${num(g.meanAgentTurns, 1)} turns · guardrail errors ${num(g.guardrailErrorsPerSession)}/session`);
      for (const d of g.disagreements) lines.push(`              ≠ ${d.sessionId}: agent ${d.agent}, policy ${d.policy}${d.reason ? ` — "${d.reason.slice(0, 90)}"` : ""}`);
    }
  }
  return lines;
}

function countBy(values) {
  return values.reduce((acc, v) => ({ ...acc, [v]: (acc[v] || 0) + 1 }), {});
}
const pct = (v) => (typeof v === "number" ? `${Math.round(v * 100)}%` : "—");
const num = (v, d = 2) => (typeof v === "number" ? v.toFixed(d) : "—");
const fmtCounts = (o) => (Object.keys(o).length ? Object.entries(o).map(([k, v]) => `${k} ${v}`).join(", ") : "none");
