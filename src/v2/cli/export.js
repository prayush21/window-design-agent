import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ROOT_DIR, resolveConfig, resolvePath } from "../config.js";
import { readReviews } from "../reviews.js";
import { readTraceFiles, summarizeSession } from "../trace-index.js";

// npm run v2:export — flat tables for analysis (R, pandas, a spreadsheet), one row
// per session / stage attempt / proposal / reaction / rating. The traces stay the
// source of truth; this is a read-only view of them. No IP or user agent is written.

const USAGE = `Usage: npm run v2:export -- [options]

  --dir <traces>      traces folder to read (default: this worktree's traces/)
  --out <folder>      where to write (default: traces/export/<timestamp>/)
  --since <date>      only sessions started on or after this date (YYYY-MM-DD)
  --mode <mode>       only live, mock or baseline sessions
  --exclude-owner     leave out sessions run from this machine (your own tests)
  --jsonl             also write sessions.jsonl with every full trace
`;

export async function main(argv = process.argv.slice(2)) {
  const args = { dir: null, out: null, since: null, mode: null, excludeOwner: false, jsonl: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--dir") args.dir = argv[(i += 1)];
    else if (a === "--out") args.out = argv[(i += 1)];
    else if (a === "--since") args.since = argv[(i += 1)];
    else if (a === "--mode") args.mode = argv[(i += 1)];
    else if (a === "--exclude-owner") args.excludeOwner = true;
    else if (a === "--jsonl") args.jsonl = true;
    else if (a === "--help") return process.stdout.write(USAGE), 0;
    else return process.stderr.write(`Unknown option ${a}\n${USAGE}`), 1;
  }
  if (args.since && Number.isNaN(Date.parse(args.since))) return process.stderr.write(`--since: not a date: ${args.since}\n`), 1;

  const dir = args.dir ? path.resolve(ROOT_DIR, args.dir) : resolvePath(resolveConfig({ mode: "mock" }), "traces");
  const out = args.out ? path.resolve(ROOT_DIR, args.out) : path.join(dir, "export", new Date().toISOString().replace(/[:.]/g, "-"));
  const { counts } = exportTraces({ ...args, dir, out });
  process.stdout.write(`export  ${path.relative(ROOT_DIR, out) || out}\n${Object.entries(counts).map(([k, v]) => `  ${k.padEnd(14)} ${v} rows`).join("\n")}\n`);
  return 0;
}

export function exportTraces({ dir, out, since = null, mode = null, excludeOwner = false, jsonl = false }) {
  const reviews = readReviews(dir).reviews;
  const traces = readTraceFiles(dir)
    .filter((t) => !since || t.startedAt >= new Date(since).toISOString())
    .filter((t) => !mode || t.mode === mode)
    .filter((t) => !excludeOwner || !t.provenance?.tester?.owner)
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt));

  const tables = { sessions: [], stages: [], proposals: [], reactions: [], ratings: [] };
  for (const trace of traces) {
    const s = summarizeSession(trace, reviews[trace.sessionId]);
    const review = reviews[trace.sessionId];
    const tester = trace.provenance?.tester;
    const key = { sessionId: trace.sessionId, testerLabel: tester?.label ?? null, testerId: tester?.id ?? null };

    tables.sessions.push({
      ...key,
      owner: tester?.owner ?? null,
      roomId: s.roomId,
      roomPhotoSha: trace.roomPhoto?.sha256 ?? null,
      mode: s.mode,
      orchestrator: s.orchestrator,
      startedAt: s.startedAt,
      updatedAt: s.updatedAt,
      build: s.build,
      buildDirty: s.dirty,
      prompts: s.prompts,
      catalog: s.catalog,
      rounds: s.rounds,
      costUsd: s.costUsd,
      estimatedCostUsd: trace.totals?.estimatedCostUsd ?? null,
      modelTimeMs: s.latencyMs,
      llmCalls: s.llmCalls,
      renders: s.renders,
      presented: s.presented,
      reactions: s.reactions,
      picked: s.picked,
      pickedProposalId: s.pickedProposalId,
      satisfaction: s.satisfaction,
      confidence: s.confidence,
      warnings: s.warnings,
      errored: s.errored,
      reviewRating: review?.rating ?? null,
      reviewTags: (review?.tags || []).join("|"),
      reviewNote: review?.note || null
    });

    for (const stage of trace.stages || []) {
      for (const a of stage.attempts?.length ? stage.attempts : [{}]) {
        tables.stages.push({
          sessionId: trace.sessionId,
          round: stage.round ?? 1,
          seq: stage.seq,
          stage: stage.stage,
          kind: stage.kind,
          outcome: stage.outcome ?? null,
          cached: stage.cached ?? false,
          startedAt: stage.startedAt,
          stageLatencyMs: stage.latencyMs,
          attempt: a.attempt ?? null,
          provider: a.provider ?? null,
          model: a.model ?? null,
          inputTokens: a.usage?.inputTokens ?? a.usage?.promptTokenCount ?? null,
          outputTokens: a.usage?.outputTokens ?? a.usage?.candidatesTokenCount ?? null,
          totalTokens: a.usage?.totalTokens ?? a.usage?.totalTokenCount ?? null,
          costUsd: a.costUsd ?? null,
          attemptLatencyMs: a.latencyMs ?? null,
          valid: a.valid ?? null,
          errors: (a.errors || []).join(" | ") || null,
          requestHash: a.requestHash ?? null
        });
      }
    }

    const presented = new Set((trace.presentation?.items || []).map((i) => i.proposalId));
    const picked = new Set((trace.reactions || []).filter((r) => r.kind === "pick").map((r) => r.proposalId));
    for (const p of trace.proposals || []) {
      const render = (trace.renders || []).filter((r) => r.proposalId === p.proposalId).at(-1);
      const critique = (trace.critiques || []).filter((c) => c.proposalId === p.proposalId).at(-1);
      const faith = render && (trace.faithfulness || []).find((f) => f.renderId === render.renderId);
      tables.proposals.push({
        sessionId: trace.sessionId,
        round: p.round ?? 1,
        proposalId: p.proposalId,
        directionId: p.directionId,
        attempt: p.attempt ?? 1,
        status: p.status ?? null,
        source: p.source ?? null,
        visualVariantId: p.visual?.variantId ?? null,
        functionalVariantId: p.functional?.variantId ?? null,
        rendered: Boolean(render),
        deltaE: faith?.deltaE ?? null,
        faithful: faith?.pass ?? null,
        verdict: critique?.verdict ?? null,
        ...Object.fromEntries(Object.entries(critique?.scores || {}).map(([k, v]) => [`score_${k}`, v])),
        presented: presented.has(p.proposalId),
        picked: picked.has(p.proposalId)
      });
    }

    for (const r of trace.reactions || []) {
      tables.reactions.push({
        ...key,
        round: r.round ?? null,
        kind: r.kind,
        proposalId: r.proposalId ?? null,
        text: r.text ?? null,
        edits: r.edits ? JSON.stringify(r.edits) : null,
        at: r.at ?? null
      });
    }
    for (const r of trace.ratings || []) {
      tables.ratings.push({ ...key, proposalId: r.proposalId, round: r.round, satisfaction: r.satisfaction, confidence: r.confidence, comment: r.comment, at: r.at });
    }
  }

  fs.mkdirSync(out, { recursive: true });
  for (const [name, rows] of Object.entries(tables)) fs.writeFileSync(path.join(out, `${name}.csv`), toCsv(rows));
  if (jsonl) fs.writeFileSync(path.join(out, "sessions.jsonl"), traces.map((t) => JSON.stringify(t)).join("\n") + (traces.length ? "\n" : ""));
  fs.writeFileSync(
    path.join(out, "README.txt"),
    `Exported ${new Date().toISOString()} from ${dir}\nFilters: ${JSON.stringify({ since, mode, excludeOwner })}\n` +
      `sessions.csv   one row per session (tester ratings, your review)\nstages.csv     one row per stage attempt (model, tokens, cost, validity)\n` +
      `proposals.csv  one row per proposal (critique verdict and scores, shown/picked)\nreactions.csv  every tester pick, feedback and correction\nratings.csv    tester satisfaction/confidence after a pick (1-5)\n`
  );
  return { out, counts: Object.fromEntries(Object.entries(tables).map(([k, v]) => [k, v.length])) };
}

/** RFC 4180 CSV; the header is the union of every row's keys, in first-seen order. */
export function toCsv(rows) {
  const columns = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const cell = (v) => {
    if (v === null || v === undefined) return "";
    let s = typeof v === "object" ? JSON.stringify(v) : String(v);
    // Free text from participants: a cell starting with = + - @ would run as a
    // formula in Excel or Sheets. A leading quote keeps it text.
    if (typeof v === "string" && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [columns.join(","), ...rows.map((r) => columns.map((c) => cell(r[c])).join(","))].join("\n") + "\n";
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code || 0),
    (error) => {
      process.stderr.write(`${error.stack || error.message}\n`);
      process.exit(1);
    }
  );
}
