import fs from "node:fs";
import path from "node:path";
import { readReviews } from "./reviews.js";

// Reading traces/ as a set: used by the session browser (/api/v2/traces) and by
// `npm run v2:export`, so the list on screen and the CSV say the same thing.

/** Every v2 trace in a folder. A broken or half-written file is skipped, not fatal. */
export function readTraceFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .flatMap((f) => {
      try {
        const trace = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
        return trace.traceVersion === 1 ? [trace] : [];
      } catch {
        return [];
      }
    });
}

export function roomPhotoUrl(photo) {
  if (!photo?.path) return null;
  if (photo.roomId) return `/eval-rooms/${encodeURIComponent(path.basename(photo.path))}`;
  return `/v2-uploads/${encodeURIComponent(path.basename(photo.path))}`;
}

/** One row per session: what to filter on, and what a study analysis starts from. */
export function summarizeSession(trace, review = null) {
  const runs = trace.provenance?.runs || [];
  const tester = trace.provenance?.tester;
  const reactions = trace.reactions || [];
  const ratings = trace.ratings || [];
  const top = trace.presentation?.items?.find((item) => item.renderUrl);
  const lastRating = ratings.at(-1);
  return {
    sessionId: trace.sessionId,
    roomId: trace.roomPhoto?.roomId ?? null,
    roomPhotoUrl: roomPhotoUrl(trace.roomPhoto),
    thumbUrl: top?.renderUrl ?? null,
    mode: trace.mode,
    orchestrator: trace.orchestrator,
    startedAt: trace.startedAt,
    updatedAt: trace.updatedAt,
    tester: tester ? { id: tester.id, label: tester.label, owner: tester.owner } : null,
    build: runs.at(-1)?.build?.gitSha?.slice(0, 7) ?? null,
    dirty: runs.at(-1)?.build?.dirty ?? null,
    prompts: runs.at(-1)?.prompts ?? null,
    catalog: runs.at(-1)?.catalog?.sha ?? null,
    rounds: Math.max(runs.length, trace.history?.length ?? 0, 1),
    costUsd: trace.totals?.costUsd ?? null,
    latencyMs: trace.totals?.latencyMs ?? null,
    llmCalls: trace.totals?.llmCalls ?? 0,
    renders: trace.totals?.renders ?? 0,
    reactions: reactions.length,
    picked: reactions.some((r) => r.kind === "pick"),
    pickedProposalId: reactions.filter((r) => r.kind === "pick").at(-1)?.proposalId ?? null,
    feedback: reactions.filter((r) => r.text).map((r) => r.text.slice(0, 200)),
    satisfaction: lastRating?.satisfaction ?? null,
    confidence: lastRating?.confidence ?? null,
    warnings: trace.warnings?.length ?? 0,
    errored: (trace.warnings || []).some((w) => w.code === "run-error"),
    presented: trace.presentation?.items?.length ?? 0,
    review: review ? { rating: review.rating, tags: review.tags, hasNote: Boolean(review.note) } : null
  };
}

export function listSessions(dir) {
  const reviews = readReviews(dir).reviews;
  return readTraceFiles(dir)
    .map((trace) => summarizeSession(trace, reviews[trace.sessionId]))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
